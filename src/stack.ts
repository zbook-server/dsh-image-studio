/**
 * The image studio of one host, built from {@link Config}: one {@link GpuLease}
 * over dsh-sd's cross-host GPU lease and Ollama, an {@link SdCppBackend} bound
 * to each granted lease, background removal through the host's script runner,
 * and descriptions through {@link describeImage}. The image-studio Host service
 * and dsh-image-mcp (packages/local/image-mcp) build theirs here, so both
 * clients of dsh-sd send the same requests. Imports no Cordis, Session, tool or
 * Workspace API.
 * @module dsh-image-studio/stack
 */

import { randomInt } from 'node:crypto'
import type { SdLeaseId } from './backend.ts'
import { systemClock } from './clock.ts'
import type { Config } from './config.ts'
import { describeImage } from './describe.ts'
import type { FetchLike } from './http.ts'
import { GpuLease } from './lease.ts'
import { OllamaGpu } from './ollama.ts'
import type { ProgressHub } from './progress.ts'
import type { RembgOutcome, RembgRun } from './rembg.ts'
import { SdLeaseClient } from './sd-lease.ts'
import { SdCppBackend } from './sdcpp-backend.ts'
import { Studio } from './studio.ts'

/** One run of a host script: the background-removal run plus the script's absolute path. */
export interface ScriptRun extends RembgRun {
  /** Absolute path of the script (Config `rembgScript`). */
  readonly script: string
}

/** Inputs of {@link createStudioStack}. */
export interface StudioStackOptions {
  /** The validated Config. */
  readonly config: Config
  /** dsh-sd's bearer token, the content of `config.sdTokenFile`. */
  readonly sdToken: string
  /** Transport to dsh-sd and Ollama. */
  readonly fetch: FetchLike
  /** Receives each job's view while it runs. */
  readonly progress: Pick<ProgressHub, 'set' | 'delete'>
  /**
   * Runs `config.rembgScript` confined and without a Workspace.
   * @param run - the script, its input and its bounds.
   * @returns the outcome once the script exited.
   */
  readonly runScript: (run: ScriptRun) => Promise<RembgOutcome>
  /** Receives log detail; never shown to the model. */
  readonly warn: (message: string) => void
}

/** The lease and the studio of one host. */
export interface StudioStack {
  /** The host's GPU lease; the host disposes it when it stops. */
  readonly lease: GpuLease
  /** The image operations over that lease. */
  readonly studio: Studio
}

/**
 * Build the studio of one host from Config.
 * @param options - Config, the dsh-sd token, transport, progress sink, script runner and log.
 * @returns the GPU lease and the studio over it.
 */
export function createStudioStack(options: StudioStackOptions): StudioStack {
  const { config, sdToken: token, fetch, warn } = options
  const sdURL = new URL(config.sdControlURL).origin
  const ollamaURL = new URL(config.ollamaBaseURL).origin
  const timing = { fetch, clock: systemClock, pollIntervalMs: config.pollIntervalMs, requestTimeoutMs: config.requestTimeoutMs, warn }
  const lease = new GpuLease({
    ollama: new OllamaGpu({
      ...timing, baseURL: ollamaURL, timeoutMs: config.leaseTimeoutMs, repeatMs: config.ollamaUnloadRepeatMs,
    }),
    sd: new SdLeaseClient({
      fetch, clock: systemClock, requestTimeoutMs: config.requestTimeoutMs, warn,
      baseURL: sdURL, token, waitTimeoutMs: config.leaseWaitTimeoutMs, heartbeatMs: config.leaseHeartbeatMs,
    }),
    bind: (granted: SdLeaseId) => new SdCppBackend({
      ...timing, controlURL: sdURL, token, lease: granted, loadTimeoutMs: config.sdLoadTimeoutMs, jobTimeoutMs: config.jobTimeoutMs,
      turboSteps: config.turboSteps, kleinSteps: config.kleinSteps, upscaler: config.upscaler,
    }),
    warn,
  })
  const studio = new Studio({
    lease,
    progress: options.progress,
    rembg: {
      convert: run => options.runScript({ ...run, script: config.rembgScript }),
      timeoutMs: config.rembgTimeoutMs,
      maxOutputBytes: config.maxResultFileBytes,
      warn,
    },
    randomSeed: () => randomInt(0, 2 ** 31),
    defaultSize: config.defaultSize,
    retrySize: config.retrySize,
    inpaintModel: config.inpaintModel,
    inpaintStrength: config.inpaintStrength,
    maxVariations: config.maxVariations,
    describe: (image, question, signal) => describeImage(image, question, {
      fetch, baseURL: ollamaURL, model: config.describeModel, numCtx: config.describeNumCtx,
      keepAliveS: config.describeKeepAliveS, maxTokens: config.describeMaxTokens, maxEdge: config.describeMaxEdge,
      timeoutMs: config.describeTimeoutMs, warn,
    }, signal),
  })
  return { lease, studio }
}
