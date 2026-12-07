/**
 * The image backend interface and the failure classes of GPU work. The lease,
 * the studio, the tools and the Remote depend only on this module;
 * `sdcpp-backend.ts` implements `SdBackend` for stable-diffusion.cpp's
 * sd-server behind dsh-sd, and a ComfyUI backend would replace that one file.
 * Error messages here reach the editor's user and never name a token, host
 * path or lease id; an `SdError` may name dsh-sd and the model set and quote
 * the image server's reason. The tools give the model fixed texts instead.
 * @module dsh-image-studio/backend
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** A loaded model set: Z-Image-Turbo (generation, Turbo inpainting) or FLUX.2 klein 4B (reference edits). */
export type SdModelSet = 'turbo' | 'klein'

/**
 * What a job needs loaded: one model set, whichever is loaded (`any`: upscaling works on either), or no model set
 * (`none`: the job needs the GPU but no sd model, so dsh-sd unloads its model set).
 */
export type SdTarget = SdModelSet | 'any' | 'none'

/** The id of a granted dsh-sd GPU lease; GPU requests carry it in `X-Dsh-Sd-Lease`. */
export type SdLeaseId = Branded<'SdLeaseId'>

/**
 * Failure classes the studio treats differently: `down` (not running or never
 * ready; a smaller retry cannot help), `failed` (the job ran and failed, or the
 * server died during it, usually out of VRAM), `rejected` (invalid request),
 * `timeout` (the job exceeded the job timeout).
 */
export type SdErrorKind = 'down' | 'failed' | 'rejected' | 'timeout'

/** A backend failure with a model-safe message and its class. */
export class SdError extends Error {
  override name = 'SdError'

  /**
   * @param kind - failure class.
   * @param message - model-safe reason.
   * @param options - optional cause.
   */
  constructor(readonly kind: SdErrorKind, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

/**
 * Why the GPU could not be obtained or kept: `busy` (another job held the GPU
 * past the wait limit, dsh-sd dropped the waiting ticket, or Ollama did not
 * release its VRAM in time; trying again later can work), `setup` (dsh-sd
 * refused the token: this machine is misconfigured), `unavailable` (dsh-sd or
 * Ollama could not be reached or answered wrongly, or the lease is shutting
 * down), `lost` (dsh-sd ended the lease while the job held it).
 */
export type GpuLeaseErrorCode = 'busy' | 'setup' | 'unavailable' | 'lost'

/** A GPU lease failure with a model-safe message and its code. */
export class GpuLeaseError extends Error {
  override name = 'GpuLeaseError'

  /**
   * @param code - failure class.
   * @param message - model-safe reason.
   * @param options - optional cause.
   */
  constructor(readonly code: GpuLeaseErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

/** Text-to-image on Turbo; image-to-image with `init`, and masked with `mask` (PNG, white = repaint). */
export interface SdGenerateRequest {
  readonly prompt: string
  readonly width: number
  readonly height: number
  readonly seed: number
  readonly init?: { readonly image: Uint8Array; readonly strength: number } | undefined
  readonly mask?: Uint8Array | undefined
}

/** Reference-image edit on klein; with `mask`, only the white area is repainted. All images are PNG. */
export interface SdEditRequest {
  readonly instruction: string
  readonly image: Uint8Array
  readonly width: number
  readonly height: number
  readonly seed: number
  readonly mask?: { readonly image: Uint8Array; readonly strength: number } | undefined
}

/**
 * An image backend bound to one granted dsh-sd lease: every request it sends
 * carries that lease, so an instance is used only inside its `GpuLease.run`
 * job. dsh-sd holds at most one model set at a time and stops it when idle.
 */
export interface SdBackend {
  /**
   * Make `target` loaded and ready, unloading the other set first; for `none`, unload every set.
   * @param target - model set a job needs, `any`, or `none`.
   * @param signal - cancellation.
   * @returns completion once the server answers; rejects with an `SdError` of kind `down`.
   */
  activate(target: SdTarget, signal: AbortSignal): Promise<void>
  /**
   * Run one Turbo job.
   * @param request - prompt, size, seed, optional init image and mask.
   * @param signal - cancellation.
   * @returns the PNG bytes.
   */
  generate(request: SdGenerateRequest, signal: AbortSignal): Promise<Uint8Array>
  /**
   * Run one klein reference edit.
   * @param request - instruction, input image, size, seed, optional mask.
   * @param signal - cancellation.
   * @returns the PNG bytes.
   */
  edit(request: SdEditRequest, signal: AbortSignal): Promise<Uint8Array>
  /**
   * Upscale one PNG to exactly twice its width and height on the loaded set.
   * @param image - PNG bytes.
   * @param signal - cancellation.
   * @returns the PNG bytes.
   */
  upscale(image: Uint8Array, signal: AbortSignal): Promise<Uint8Array>
}
