/**
 * Image operations shared by the model tools, the editor's Remote calls and
 * the PC image service. Every GPU request goes through the backend that
 * `GpuLease.run` binds to the job's lease; a description holds the lease with
 * no sd model loaded and asks the vision model through `describe`; background
 * removal runs on the CPU outside the lease. A job that fails with an
 * `SdError` of kind `failed` (usually out of VRAM) is retried once with its
 * long edge at `retrySize`, then fails with a `StudioError`; a description is
 * never retried. Every other failure, including a
 * `GpuLeaseError` (`lost` too: the lease is gone, so no retry can run under
 * it), propagates unchanged; `failureReason` classifies them. Each job
 * publishes its progress under its key. This module imports no dsh Session,
 * Context or Workspace API.
 * @module dsh-image-studio/studio
 */

import type { SdBackend, SdModelSet, SdTarget } from './backend.ts'
import { SdError } from './backend.ts'
import type { InpaintModel } from './config.ts'
import type { GpuLease, LeaseState } from './lease.ts'
import type { ProgressHub } from './progress.ts'
import type { Size } from './raster.ts'
import { fitSize, pngSize, resizePng } from './raster.ts'
import type { RembgOptions } from './rembg.ts'
import { removeBackground } from './rembg.ts'
import { StudioError } from './studio-error.ts'
import type { StudioJobKey, StudioJobPhase, StudioOperation } from './types.ts'

/** One job's identity (tool call id or editor request id) and cancellation. */
export interface StudioJob {
  readonly key: StudioJobKey
  readonly signal: AbortSignal
}

/** One result image. `seed` is absent for upscales and cut-outs. */
export interface StudioImage {
  readonly png: Uint8Array
  readonly width: number
  readonly height: number
  readonly seed: number | undefined
}

/** Result images plus a note (empty unless a retry made them smaller). */
export interface StudioResult {
  readonly images: readonly StudioImage[]
  readonly note: string
}

/** Request of {@link StudioOps.generate}. */
export interface StudioGenerateInput {
  readonly prompt: string
  readonly width: number
  readonly height: number
  readonly seed: number | undefined
}

/** Request of {@link StudioOps.edit}. */
export interface StudioEditInput {
  readonly image: Uint8Array
  readonly instruction: string
}

/** Request of {@link StudioOps.inpaint}; `mask` is white where the image is repainted. */
export interface StudioInpaintInput {
  readonly image: Uint8Array
  readonly mask: Uint8Array
  readonly prompt: string
}

/** Request of {@link StudioOps.variations}: an image, a prompt, or both. */
export interface StudioVariationsInput {
  readonly image: Uint8Array | undefined
  readonly prompt: string | undefined
  readonly n: number
  readonly seed: number | undefined
}

/** Request of {@link StudioOps.upscale} and {@link StudioOps.removeBackground}. */
export interface StudioImageInput {
  readonly image: Uint8Array
}

/** Request of {@link StudioOps.describe}: the image and the question to ask about it. */
export interface StudioDescribeInput {
  readonly image: Uint8Array
  readonly question: string
}

/** What `describe` returns: the vision model's answer. */
export interface StudioDescription {
  readonly text: string
}

/**
 * The operations behind the tools and the editor. Image inputs are PNG. They
 * reject with a `StudioError`, an `SdError`, a `GpuLeaseError`, or the job
 * signal's reason after cancellation.
 */
export interface StudioOps {
  /**
   * Text to image on Turbo.
   * @param job - identity and cancellation.
   * @param request - prompt, size (snapped down to 16 px) and optional seed.
   * @returns one image.
   */
  generate(job: StudioJob, request: StudioGenerateInput): Promise<StudioResult>
  /**
   * Instruction edit on klein; the input is fitted to `defaultSize` on its long edge.
   * @param job - identity and cancellation.
   * @param request - input image and instruction.
   * @returns one edited image.
   */
  edit(job: StudioJob, request: StudioEditInput): Promise<StudioResult>
  /**
   * Masked repaint on the configured inpaint model set.
   * @param job - identity and cancellation.
   * @param request - input image, mask and prompt.
   * @returns one image.
   */
  inpaint(job: StudioJob, request: StudioInpaintInput): Promise<StudioResult>
  /**
   * Images one after another with consecutive seeds: Turbo from a prompt, klein from an image.
   * @param job - identity and cancellation.
   * @param request - image and/or prompt, count (capped at `maxVariations`), and optional first seed.
   * @returns the images in seed order.
   */
  variations(job: StudioJob, request: StudioVariationsInput): Promise<StudioResult>
  /**
   * ×2 upscale on whichever model set is loaded.
   * @param job - identity and cancellation.
   * @param request - input image, at most 2048 px on the long edge.
   * @returns one image at twice the size.
   */
  upscale(job: StudioJob, request: StudioImageInput): Promise<StudioResult>
  /**
   * Background removal on the CPU, without the GPU lease.
   * @param job - identity and cancellation.
   * @param request - input image.
   * @returns one RGBA cut-out.
   */
  removeBackground(job: StudioJob, request: StudioImageInput): Promise<StudioResult>
  /**
   * Describe an image with the vision model, holding the GPU lease with no sd model loaded. It is never retried.
   * @param job - identity and cancellation.
   * @param request - the image and the question.
   * @returns the description.
   */
  describe(job: StudioJob, request: StudioDescribeInput): Promise<StudioDescription>
}

/** Inputs of {@link Studio}. */
export interface StudioOptions {
  /** The GPU lease; its jobs receive the backend bound to their lease. */
  readonly lease: Pick<GpuLease, 'run'>
  /** Receives each job's view while it runs. */
  readonly progress: Pick<ProgressHub, 'set' | 'delete'>
  /** Background-removal runner and bounds. */
  readonly rembg: RembgOptions
  /** Draws the seed of a request that names none. */
  readonly randomSeed: () => number
  /** Config `defaultSize`. */
  readonly defaultSize: number
  /** Config `retrySize`. */
  readonly retrySize: number
  /** Config `inpaintModel`. */
  readonly inpaintModel: InpaintModel
  /** Config `inpaintStrength`. */
  readonly inpaintStrength: number
  /** Config `maxVariations`. */
  readonly maxVariations: number
  /**
   * Ask the vision model about an image; the studio calls it while it holds the GPU lease with no sd model loaded.
   * @param image - the image.
   * @param question - the question.
   * @param signal - the lease's cancellation.
   * @returns the answer.
   */
  readonly describe: (image: Uint8Array, question: string, signal: AbortSignal) => Promise<string>
}

/** Diffusion models here need edges on a 16 px grid. */
const EDGE_MULTIPLE = 16
/** sd-server caps upscaler output at 8192 px, so a ×4 pass accepts at most 2048 px. */
const MAX_UPSCALE_EDGE = 2048
const DEFAULT_VARIATION_INSTRUCTION = 'Create a variation of this image: same subject, composition and style, different details.'
const PHASE: Readonly<Record<LeaseState, StudioJobPhase>> = {
  queued: 'waiting', freeing: 'unloading', loading: 'loading', running: 'running',
}
/** Phases of a job that needs no sd model: in the lease's `loading` step dsh-sd unloads its model set. */
const NO_MODEL_PHASE: Readonly<Record<LeaseState, StudioJobPhase>> = { ...PHASE, loading: 'unloading' }

/** GPU work of one job: the lease's signal, the backend bound to the lease, and the image counter. */
type GpuWork<T> = (signal: AbortSignal, sd: SdBackend, step: (index: number) => void) => Promise<T>

/** One attempt's output, the size it ran at, and the retry note. */
interface Attempt {
  readonly png: Uint8Array
  readonly size: Size
  readonly note: string
}

/** {@link StudioOps} over the GPU lease, rembg and the progress hub. */
export class Studio implements StudioOps {
  /** @param options - lease, progress hub, rembg runner and Config limits. */
  constructor(private readonly options: StudioOptions) {}

  generate(job: StudioJob, request: StudioGenerateInput): Promise<StudioResult> {
    const size = fitSize({ width: request.width, height: request.height }, Math.max(request.width, request.height), EDGE_MULTIPLE)
    const seed = request.seed ?? this.options.randomSeed()
    return this.onGpu(job, 'generate', 'turbo', 1, async (signal, sd) => {
      const attempt = await this.withRetry(sd, 'turbo', size, signal, s =>
        sd.generate({ prompt: request.prompt, width: s.width, height: s.height, seed }, signal))
      return single(attempt, seed)
    })
  }

  async edit(job: StudioJob, request: StudioEditInput): Promise<StudioResult> {
    const size = fitSize(await pngSize(request.image), this.options.defaultSize, EDGE_MULTIPLE)
    const seed = this.options.randomSeed()
    return this.onGpu(job, 'edit', 'klein', 1, async (signal, sd) => {
      const attempt = await this.withRetry(sd, 'klein', size, signal, async s => sd.edit({
        instruction: request.instruction, image: await resizePng(request.image, s), width: s.width, height: s.height, seed,
      }, signal))
      return single(attempt, seed)
    })
  }

  async inpaint(job: StudioJob, request: StudioInpaintInput): Promise<StudioResult> {
    const size = fitSize(await pngSize(request.image), this.options.defaultSize, EDGE_MULTIPLE)
    const seed = this.options.randomSeed()
    const { inpaintModel: set, inpaintStrength: strength } = this.options
    return this.onGpu(job, 'inpaint', set, 1, async (signal, sd) => {
      const attempt = await this.withRetry(sd, set, size, signal, async (s) => {
        const image = await resizePng(request.image, s)
        const mask = await resizePng(request.mask, s)
        return set === 'klein'
          ? sd.edit({ instruction: request.prompt, image, width: s.width, height: s.height, seed, mask: { image: mask, strength } }, signal)
          : sd.generate({ prompt: request.prompt, width: s.width, height: s.height, seed, init: { image, strength }, mask }, signal)
      })
      return single(attempt, seed)
    })
  }

  async variations(job: StudioJob, request: StudioVariationsInput): Promise<StudioResult> {
    const prompt = request.prompt?.trim() ?? ''
    const image = request.image
    if (image === undefined && prompt === '') throw new StudioError('Variations need a prompt, an image, or both.', { reason: 'invalid' })
    const n = Math.min(Math.max(1, Math.trunc(request.n)), this.options.maxVariations)
    const base = request.seed ?? this.options.randomSeed()
    const { defaultSize } = this.options
    const start = image === undefined
      ? { width: defaultSize, height: defaultSize }
      : fitSize(await pngSize(image), defaultSize, EDGE_MULTIPLE)
    const set: SdModelSet = image === undefined ? 'turbo' : 'klein'
    const instruction = prompt === '' ? DEFAULT_VARIATION_INSTRUCTION : prompt
    return this.onGpu(job, 'variations', set, n, async (signal, sd, step) => {
      const images: StudioImage[] = []
      let note = ''
      let size = start
      for (let index = 0; index < n; index += 1) {
        step(index + 1)
        const seed = base + index
        const attempt = await this.withRetry(sd, set, size, signal, async s => image === undefined
          ? sd.generate({ prompt, width: s.width, height: s.height, seed }, signal)
          : sd.edit({ instruction, image: await resizePng(image, s), width: s.width, height: s.height, seed }, signal))
        // After a retry the remaining images run at the smaller size, so at most one attempt writes a note.
        size = attempt.size
        if (attempt.note !== '') note = attempt.note
        images.push({ png: attempt.png, width: attempt.size.width, height: attempt.size.height, seed })
      }
      return { images, note }
    })
  }

  async upscale(job: StudioJob, request: StudioImageInput): Promise<StudioResult> {
    const source = await pngSize(request.image)
    if (Math.max(source.width, source.height) > MAX_UPSCALE_EDGE) {
      throw new StudioError(`The image is already ${label(source)}; upscaling works up to ${MAX_UPSCALE_EDGE} px on the long edge.`, { reason: 'invalid' })
    }
    return this.onGpu(job, 'upscale', 'any', 1, async (signal, sd) => {
      const png = await sd.upscale(request.image, signal)
      return { images: [{ png, width: source.width * 2, height: source.height * 2, seed: undefined }], note: '' }
    })
  }

  async removeBackground(job: StudioJob, request: StudioImageInput): Promise<StudioResult> {
    this.options.progress.set({ key: job.key, operation: 'remove-background', phase: 'running', index: 1, total: 1 })
    try {
      const png = await removeBackground(request.image, this.options.rembg, job.signal)
      const size = await pngSize(png)
      return { images: [{ png, width: size.width, height: size.height, seed: undefined }], note: '' }
    } finally {
      this.options.progress.delete(job.key)
    }
  }

  async describe(job: StudioJob, request: StudioDescribeInput): Promise<StudioDescription> {
    const text = await this.onGpu(job, 'describe', 'none', 1, signal => this.options.describe(request.image, request.question, signal))
    return { text }
  }

  /** Run GPU work through the lease, publishing the job's phase and image index until it ends. */
  private async onGpu<T>(job: StudioJob, operation: StudioOperation, target: SdTarget, total: number, work: GpuWork<T>): Promise<T> {
    const publish = (phase: StudioJobPhase, index: number): void => {
      this.options.progress.set({ key: job.key, operation, phase, index, total })
    }
    const phases = target === 'none' ? NO_MODEL_PHASE : PHASE
    publish('waiting', 0)
    try {
      return await this.options.lease.run(target, (signal, sd) => work(signal, sd, (index) => { publish('running', index) }), {
        signal: job.signal,
        onState: (state) => { publish(phases[state], state === 'running' ? 1 : 0) },
      })
    } finally {
      this.options.progress.delete(job.key)
    }
  }

  /**
   * One attempt at `size`; after an `SdError` of kind `failed`, `set` is
   * activated again through the lease-bound `sd` (the server may have
   * restarted) and one attempt runs at `retrySize`.
   */
  private async withRetry(
    sd: SdBackend, set: SdModelSet, size: Size, signal: AbortSignal, attempt: (size: Size) => Promise<Uint8Array>,
  ): Promise<Attempt> {
    try {
      return { png: await attempt(size), size, note: '' }
    } catch (error) {
      if (!isFailedJob(error)) throw error
      signal.throwIfAborted()
      const smaller = fitSize(size, this.options.retrySize, EDGE_MULTIPLE)
      if (smaller.width === size.width && smaller.height === size.height) {
        throw new StudioError(`Image generation failed at ${label(size)}, probably because the GPU ran out of memory. Try again later.`, { cause: error })
      }
      await sd.activate(set, signal)
      try {
        return { png: await attempt(smaller), size: smaller, note: `Made at ${label(smaller)} because ${label(size)} ran out of GPU memory.` }
      } catch (retryError) {
        if (!isFailedJob(retryError)) throw retryError
        throw new StudioError(
          `Image generation failed at ${label(size)} and again at ${label(smaller)}, probably because the GPU ran out of memory. Try again later.`,
          { cause: retryError },
        )
      }
    }
  }
}

/** Whether `error` is a job that ran and failed, the only failure a smaller retry can fix. */
function isFailedJob(error: unknown): error is SdError {
  return error instanceof SdError && error.kind === 'failed'
}

/** One-image result from an attempt. */
function single(attempt: Attempt, seed: number): StudioResult {
  return { images: [{ png: attempt.png, width: attempt.size.width, height: attempt.size.height, seed }], note: attempt.note }
}

/** `WIDTHxHEIGHT` for messages. */
function label(size: Size): string {
  return `${size.width}x${size.height}`
}
