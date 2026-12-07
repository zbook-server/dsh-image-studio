/**
 * image-studio Host service (`ctx.imageStudio`): registers the image tools
 * and serves the `imageStudio` Remote the browser editor calls. Both run the
 * same {@link Studio} operations through one {@link GpuLease} per harness,
 * built by {@link createStudioStack}: it takes dsh-sd's cross-harness GPU
 * lease, frees Ollama's VRAM and binds an `SdCppBackend` to the granted lease;
 * background removal runs `rembgScript` confined by upstream's process
 * sandbox ({@link ScriptRunner} over `ctx.sandbox` and `ctx.subprocess`), and
 * a description asks Ollama's `describeModel`. Workspace files go through
 * upstream's `ctx.fs`. The dsh-sd bearer token is read from `sdTokenFile` at
 * load and never logged.
 *
 * Ported from the fork's `@deepseek-ai/dsh-local-image-studio` to stock
 * upstream DeepSeek Harness 0.2.3-alpha.4: no fork-only package is imported.
 * @module dsh-image-studio
 */

import { existsSync, readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { GpuLeaseError, SdError } from './backend.ts'
import {
  ABSOLUTE_PATH, REMBG_MIN_MEMORY_BYTES, ATTACHMENT_MAX_BYTES, checkConfig, CONFIG_DEFAULTS, FILE_STEM, HTTP_ORIGIN, OLLAMA_MODEL, SD_LEASE_HEARTBEAT_MAX_MS,
  SD_LEASE_WAIT_MAX_MS, SD_LOAD_TIMEOUT_MS, transformLimits, WEBP_MAX_EDGE,
} from './config.ts'
import type { Config } from './config.ts'
import { ScriptRunner } from './converter.ts'
import { createImageIo } from './images.ts'
import { decodeInputImage } from './input.ts'
import type { InputImageLimits } from './input.ts'
import type { GpuLease } from './lease.ts'
import { ProgressHub } from './progress.ts'
import { encodeBase64 } from './raster.ts'
import { createStudioStack } from './stack.ts'
import type { Studio, StudioJob, StudioResult } from './studio.ts'
import { failureDetail, failureReason, StudioError } from './studio-error.ts'
import { registerImageTools, requireText } from './tools.ts'
import { byteSizeText } from './util.ts'
import type {
  StudioEditRequest, StudioImageRequest, StudioImagesValue, StudioInpaintRequest, StudioJobKey,
  StudioJobsFrame, StudioVariationsRequest,
} from './types.ts'

export type { Config, InpaintModel } from './config.ts'
export { IMAGE_TOOL_NAMES, StudioJobKey } from './names.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    imageStudio: ImageStudio
  }
}

/** Longest job key the Remote accepts; the editor mints 36-character UUIDs. */
const MAX_KEY_LENGTH = 200

/** Text of an unexpected failure; its raw message goes only to the log. */
const INTERNAL = 'The image job failed unexpectedly.'

/**
 * Read the dsh-sd bearer token.
 * @param path - Config `sdTokenFile`.
 * @returns the file's content without surrounding whitespace.
 * @throws Error naming the path, never the content, when the file cannot be read or holds only whitespace.
 */
function readToken(path: string): string {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`local-image-studio: sdTokenFile ${path} cannot be read; run sd/token.sh on the host and mount the secret`, { cause: error })
  }
  const token = text.trim()
  if (token === '') throw new Error(`local-image-studio: sdTokenFile ${path} is empty; run sd/token.sh on the host`)
  return token
}

/** Host service: the image tools and the `imageStudio` Remote over one studio and one GPU lease. */
export default class ImageStudio extends TypertRemoteService {
  static inject = ['tools', 'sandboxPolicy', 'sandbox', 'subprocess', 'fs']
  // Inline schema call: the config catalog walks `static Config` statically. `checkConfig` runs the cross-field check
  // at load.
  static Config: z<Partial<Config>, Config> = z.object({
    sdControlURL: z.string().pattern(HTTP_ORIGIN).default(CONFIG_DEFAULTS.sdControlURL),
    sdTokenFile: z.string().pattern(ABSOLUTE_PATH).default(CONFIG_DEFAULTS.sdTokenFile),
    sdLoadTimeoutMs: z.natural().min(SD_LOAD_TIMEOUT_MS + 1).default(CONFIG_DEFAULTS.sdLoadTimeoutMs),
    ollamaBaseURL: z.string().pattern(HTTP_ORIGIN).default(CONFIG_DEFAULTS.ollamaBaseURL),
    leaseWaitTimeoutMs: z.natural().min(1).max(SD_LEASE_WAIT_MAX_MS).default(CONFIG_DEFAULTS.leaseWaitTimeoutMs),
    leaseHeartbeatMs: z.natural().min(1).max(SD_LEASE_HEARTBEAT_MAX_MS).default(CONFIG_DEFAULTS.leaseHeartbeatMs),
    leaseTimeoutMs: z.natural().min(1).default(CONFIG_DEFAULTS.leaseTimeoutMs),
    ollamaUnloadRepeatMs: z.natural().min(1).default(CONFIG_DEFAULTS.ollamaUnloadRepeatMs),
    pollIntervalMs: z.natural().min(1).default(CONFIG_DEFAULTS.pollIntervalMs),
    requestTimeoutMs: z.natural().min(1).default(CONFIG_DEFAULTS.requestTimeoutMs),
    jobTimeoutMs: z.natural().min(1).default(CONFIG_DEFAULTS.jobTimeoutMs),
    defaultSize: z.natural().min(256).max(2048).default(CONFIG_DEFAULTS.defaultSize),
    retrySize: z.natural().min(256).max(2048).default(CONFIG_DEFAULTS.retrySize),
    turboSteps: z.natural().min(1).default(CONFIG_DEFAULTS.turboSteps),
    kleinSteps: z.natural().min(1).default(CONFIG_DEFAULTS.kleinSteps),
    inpaintModel: z.union(['turbo', 'klein'] as const).default(CONFIG_DEFAULTS.inpaintModel),
    inpaintStrength: z.number().min(0.05).max(1).default(CONFIG_DEFAULTS.inpaintStrength),
    maxVariations: z.natural().min(1).max(8).default(CONFIG_DEFAULTS.maxVariations),
    upscaler: z.string().pattern(FILE_STEM).default(CONFIG_DEFAULTS.upscaler),
    rembgScript: z.string().pattern(ABSOLUTE_PATH).default(CONFIG_DEFAULTS.rembgScript),
    rembgPython: z.string().pattern(ABSOLUTE_PATH).default(CONFIG_DEFAULTS.rembgPython),
    rembgModelDir: z.string().pattern(ABSOLUTE_PATH).default(CONFIG_DEFAULTS.rembgModelDir),
    rembgMaxMemoryBytes: z.natural().min(REMBG_MIN_MEMORY_BYTES).default(CONFIG_DEFAULTS.rembgMaxMemoryBytes),
    rembgMaxConcurrent: z.natural().min(1).default(CONFIG_DEFAULTS.rembgMaxConcurrent),
    rembgTimeoutMs: z.natural().min(1).default(CONFIG_DEFAULTS.rembgTimeoutMs),
    maxInputFileBytes: z.natural().min(1).default(CONFIG_DEFAULTS.maxInputFileBytes),
    maxInputPixels: z.natural().min(1).default(CONFIG_DEFAULTS.maxInputPixels),
    maxInputDimension: z.natural().min(1).default(CONFIG_DEFAULTS.maxInputDimension),
    maxResultFileBytes: z.natural().min(1).max(ATTACHMENT_MAX_BYTES).default(CONFIG_DEFAULTS.maxResultFileBytes),
    describeModel: z.string().pattern(OLLAMA_MODEL).default(CONFIG_DEFAULTS.describeModel),
    describeNumCtx: z.natural().min(4096).max(32_768).default(CONFIG_DEFAULTS.describeNumCtx),
    describeKeepAliveS: z.natural().max(600).default(CONFIG_DEFAULTS.describeKeepAliveS),
    describeMaxTokens: z.natural().min(64).default(CONFIG_DEFAULTS.describeMaxTokens),
    describeMaxEdge: z.natural().min(256).max(2048).default(CONFIG_DEFAULTS.describeMaxEdge),
    describeTimeoutMs: z.natural().min(1).default(CONFIG_DEFAULTS.describeTimeoutMs),
    // 268402689 is sharp's own default limitInputPixels (0x3FFF squared); the cap keeps Config from disabling it.
    transformMaxInputPixels: z.natural().min(1_000_000).max(268_402_689).default(CONFIG_DEFAULTS.transformMaxInputPixels),
    transformMaxOutputEdge: z.natural().min(256).max(WEBP_MAX_EDGE).default(CONFIG_DEFAULTS.transformMaxOutputEdge),
    transformMaxSteps: z.natural().min(1).max(50).default(CONFIG_DEFAULTS.transformMaxSteps),
    transformMaxImages: z.natural().min(2).max(8).default(CONFIG_DEFAULTS.transformMaxImages),
    transformDefaultQuality: z.natural().min(1).max(100).default(CONFIG_DEFAULTS.transformDefaultQuality),
  })

  /** Aborts every image job (tool calls and editor requests) and the progress streams when the service is disposed. */
  private readonly lifetime = new AbortController()
  private readonly progress = new ProgressHub()
  private readonly lease: GpuLease
  private readonly studio: Studio
  private readonly maxVariations: number
  private readonly maxInputFileBytes: number
  private readonly inputLimits: InputImageLimits
  private readonly warn: (message: string) => void

  /**
   * @param ctx - Host context carrying `tools`, `sandboxPolicy`, `sandbox`, `subprocess` and `fs`; `attachments` is
   *   read when a tool runs.
   * @param config - validated configuration.
   * @throws Error at load when `retrySize` exceeds `defaultSize`, `describeNumCtx` cannot hold a description, a
   *   `transform*` limit exceeds its input limit, `rembgScript` or `rembgPython` does not exist, or `sdTokenFile` cannot
   *   be read or is empty.
   */
  constructor(ctx: Context, config: Config) {
    checkConfig(config)
    if (!existsSync(config.rembgScript)) {
      throw new Error(`local-image-studio: rembgScript ${config.rembgScript} does not exist; fix the path or the image`)
    }
    if (!existsSync(config.rembgPython)) {
      throw new Error(`local-image-studio: rembgPython ${config.rembgPython} does not exist; fix the path or the image`)
    }
    const token = readToken(config.sdTokenFile)
    super(ctx, 'imageStudio')
    const warn = (message: string): void => { ctx.logger.warn(message) }
    this.warn = warn
    this.maxVariations = config.maxVariations
    this.maxInputFileBytes = config.maxInputFileBytes
    this.inputLimits = { maxPixels: config.maxInputPixels, maxDimension: config.maxInputDimension }
    const converter = new ScriptRunner({
      sandbox: () => ctx.sandbox,
      subprocess: () => ctx.subprocess,
      python: config.rembgPython,
      maxMemoryBytes: config.rembgMaxMemoryBytes,
      maxConcurrent: config.rembgMaxConcurrent,
      env: { U2NET_HOME: config.rembgModelDir },
      warn,
    })
    const stack = createStudioStack({
      config,
      sdToken: token,
      fetch: (url, init) => globalThis.fetch(url, init),
      progress: this.progress,
      runScript: run => converter.run(run),
      warn,
    })
    this.lease = stack.lease
    this.studio = stack.studio
    registerImageTools(ctx, {
      studio: this.studio,
      images: createImageIo({
        attachments: () => ctx.get('attachments'),
        fs: () => ctx.get('fs'),
        maxInputFileBytes: config.maxInputFileBytes,
        inputLimits: this.inputLimits,
        maxResultFileBytes: config.maxResultFileBytes,
        warn,
      }),
      // Upstream's sandbox policy names the Workspace (the session's working directory) and the mode.
      workspace: (agent) => {
        const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
        return { folder: policy.workspaceRoot, readOnly: policy.mode === 'read-only' }
      },
      defaultSize: config.defaultSize,
      maxVariations: config.maxVariations,
      transformLimits: transformLimits(config),
      signal: this.lifetime.signal,
      warn,
    })
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.lease.dispose()
    }, 'local-image-studio: image jobs and the GPU lease')
  }

  /**
   * Instruction edit from the editor.
   * @param request - job key, base64 image and instruction.
   * @param signal - carrier cancellation.
   * @returns the edited image.
   * @throws RemoteError `image-studio/failed`; the cancellation reason once the call or the service is cancelled.
   */
  @Remote
  edit(request: StudioEditRequest, signal: AbortSignal): Promise<StudioImagesValue> {
    return this.remoteJob(request.key, signal, async (job) => {
      const instruction = requireText(request.instruction, 'instruction')
      return this.studio.edit(job, { image: await this.input(request.image, 'image'), instruction })
    })
  }

  /**
   * Masked repaint from the editor's brush.
   * @param request - job key, base64 image, base64 mask (white = repaint) and prompt.
   * @param signal - carrier cancellation.
   * @returns the repainted image.
   * @throws RemoteError `image-studio/failed`; the cancellation reason once the call or the service is cancelled.
   */
  @Remote
  inpaint(request: StudioInpaintRequest, signal: AbortSignal): Promise<StudioImagesValue> {
    return this.remoteJob(request.key, signal, async (job) => {
      const prompt = requireText(request.prompt, 'prompt')
      const image = await this.input(request.image, 'image')
      return this.studio.inpaint(job, { image, mask: await this.input(request.mask, 'mask'), prompt })
    })
  }

  /**
   * Background removal from the editor.
   * @param request - job key and base64 image.
   * @param signal - carrier cancellation.
   * @returns the cut-out.
   * @throws RemoteError `image-studio/failed`; the cancellation reason once the call or the service is cancelled.
   */
  @Remote
  removeBackground(request: StudioImageRequest, signal: AbortSignal): Promise<StudioImagesValue> {
    return this.remoteJob(request.key, signal, async job => this.studio.removeBackground(job, { image: await this.input(request.image, 'image') }))
  }

  /**
   * Upscale ×2 from the editor.
   * @param request - job key and base64 image.
   * @param signal - carrier cancellation.
   * @returns the upscaled image.
   * @throws RemoteError `image-studio/failed`; the cancellation reason once the call or the service is cancelled.
   */
  @Remote
  upscale(request: StudioImageRequest, signal: AbortSignal): Promise<StudioImagesValue> {
    return this.remoteJob(request.key, signal, async job => this.studio.upscale(job, { image: await this.input(request.image, 'image') }))
  }

  /**
   * Variations from the editor, of an image, a prompt, or both.
   * @param request - job key, base64 image or null, prompt or null, and the count `n` (1 to `maxVariations`).
   * @param signal - carrier cancellation.
   * @returns the variations in seed order.
   * @throws RemoteError `image-studio/failed`; the cancellation reason once the call or the service is cancelled.
   */
  @Remote
  variations(request: StudioVariationsRequest, signal: AbortSignal): Promise<StudioImagesValue> {
    return this.remoteJob(request.key, signal, async (job) => {
      const { n } = request
      if (!Number.isInteger(n) || n < 1 || n > this.maxVariations) {
        throw new StudioError(`n must be an integer from 1 to ${this.maxVariations}`, { reason: 'invalid' })
      }
      const image = request.image === null ? undefined : await this.input(request.image, 'image')
      const prompt = request.prompt?.trim() ?? ''
      return this.studio.variations(job, { image, prompt: prompt === '' ? undefined : prompt, n, seed: undefined })
    })
  }

  /**
   * Live frames of every image job of this harness, tool calls and editor requests alike.
   * @param signal - carrier cancellation.
   * @returns the current frame, then one per change, until the carrier or the service ends the stream.
   */
  @Remote({ mode: 'stream' })
  jobs(signal: AbortSignal): AsyncIterable<StudioJobsFrame> {
    return this.progress.watch(AbortSignal.any([signal, this.lifetime.signal]))
  }

  /**
   * Run one editor job and turn its failure into the one Remote failure code. A `StudioError`, an `SdError` and a
   * `GpuLeaseError` keep their own message, which names no token or host path but may quote the image server's
   * reason; any other error is logged and reported with a fixed text.
   */
  private async remoteJob(
    key: StudioJobKey, signal: AbortSignal, run: (job: StudioJob) => Promise<StudioResult>,
  ): Promise<StudioImagesValue> {
    const job: StudioJob = { key, signal: AbortSignal.any([signal, this.lifetime.signal]) }
    try {
      if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
        throw new StudioError(`The job key must be 1 to ${MAX_KEY_LENGTH} characters.`, { reason: 'invalid' })
      }
      const result = await run(job)
      return { images: result.images.map(image => encodeBase64(image.png)), note: result.note }
    } catch (error) {
      if (job.signal.aborted) throw job.signal.reason
      const reason = failureReason(error)
      if (reason !== 'invalid') this.warn(`local-image-studio: ${reason} image job ${JSON.stringify(key)}: ${failureDetail(error)}`)
      const safe = error instanceof StudioError || error instanceof SdError || error instanceof GpuLeaseError
      throw new RemoteError('image-studio/failed', safe ? error.message : INTERNAL, { reason }, { cause: error })
    }
  }

  /**
   * Decode one base64 request image (a `data:` URL prefix is allowed) through the input checks every image tool
   * applies.
   */
  private async input(value: string, what: string): Promise<Uint8Array> {
    const comma = value.indexOf(',')
    const bytes = Buffer.from(value.startsWith('data:') && comma >= 0 ? value.slice(comma + 1) : value, 'base64')
    if (bytes.byteLength === 0) throw new StudioError(`${what} is empty.`, { reason: 'invalid' })
    if (bytes.byteLength > this.maxInputFileBytes) {
      throw new StudioError(`${what} is larger than ${byteSizeText(this.maxInputFileBytes)}, the most an image tool reads.`, { reason: 'invalid' })
    }
    return await decodeInputImage(new Uint8Array(bytes), what, this.inputLimits)
  }
}
