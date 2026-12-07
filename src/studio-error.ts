/**
 * Readable image-studio failures shown to the model and the user, and the
 * failure classes that every image failure maps to.
 * @module dsh-image-studio/studio-error
 */

import { GpuLeaseError, SdError } from './backend.ts'
import type { GpuLeaseErrorCode } from './backend.ts'

/**
 * Why a {@link StudioError} was thrown: the request cannot be served as asked (`invalid`), this machine is
 * misconfigured (`setup`), or the work failed (`failed`).
 */
export type StudioErrorReason = 'invalid' | 'setup' | 'failed'

/**
 * Failure classes of image work, used as the `reason` of the Remote failure:
 * the image server is not running or not reachable (`down`), the job failed
 * (`failed`, including a GPU lease dsh-sd ended during the job), the request
 * was refused (`rejected`) or invalid (`invalid`), the job outlived its
 * deadline (`timeout`), the GPU stayed busy past the wait limit (`gpu-busy`),
 * this machine is misconfigured (`setup`), or an unexpected error (`internal`).
 */
export type StudioFailureReason = 'down' | 'failed' | 'rejected' | 'timeout' | 'gpu-busy' | 'setup' | 'invalid' | 'internal'

/** Options of {@link StudioError}. */
export interface StudioErrorOptions extends ErrorOptions {
  /** Failure class; `failed` when absent. */
  readonly reason?: StudioErrorReason | undefined
}

/**
 * A failure whose message is already written for the model and the user: no paths, addresses, commands or process
 * output. Raw detail travels only as `cause`.
 */
export class StudioError extends Error {
  override name = 'StudioError'
  /** Failure class. */
  readonly reason: StudioErrorReason

  /**
   * @param message - model-safe reason.
   * @param options - failure class and optional cause.
   */
  constructor(message: string, options?: StudioErrorOptions) {
    super(message, options)
    this.reason = options?.reason ?? 'failed'
  }
}

const LEASE_REASON: Readonly<Record<GpuLeaseErrorCode, Exclude<StudioFailureReason, 'invalid'>>> = {
  busy: 'gpu-busy',
  setup: 'setup',
  unavailable: 'down',
  lost: 'failed',
}

/**
 * Classify a failure of image work. A `StudioError` keeps its reason, an
 * `SdError` its kind; a `GpuLeaseError` maps `busy` to `gpu-busy`, `setup` to
 * `setup`, `unavailable` to `down`, and `lost` to `failed`.
 * @param error - what an image operation threw.
 * @returns the failure class; `internal` for any error that is none of these classes.
 */
export function failureReason(error: unknown): StudioFailureReason {
  return error instanceof StudioError ? error.reason : otherFailureReason(error)
}

/**
 * Classify a failure that is not a `StudioError`, as {@link failureReason} does; only a `StudioError` is `invalid`.
 * @param error - what an image operation threw.
 * @returns the failure class.
 */
export function otherFailureReason(error: unknown): Exclude<StudioFailureReason, 'invalid'> {
  if (error instanceof SdError) return error.kind
  if (error instanceof GpuLeaseError) return LEASE_REASON[error.code]
  return 'internal'
}

/**
 * Model-facing text of each failure class of an error that is not a `StudioError` (an `SdError`, a `GpuLeaseError`
 * or an unexpected error); `invalid` comes only from a `StudioError`, whose own message is model-safe.
 */
export const FAILURE_TEXT: Readonly<Record<Exclude<StudioFailureReason, 'invalid'>, string>> = {
  down: 'The image service is not running or cannot be reached right now. Try again later, and tell the user if it keeps failing.',
  failed: 'The image operation failed on this machine. Try once more, perhaps with a smaller image or a simpler request; tell the user if it fails again.',
  rejected: 'The image service refused the request. Tell the user if it keeps failing.',
  timeout: 'The image job did not finish in time. Try again later.',
  'gpu-busy': 'The image service stayed busy with other work for too long. Try again in a few minutes.',
  setup: 'Image tools are not set up correctly on this machine; tell the user.',
  internal: 'The image job failed unexpectedly; tell the user.',
}

/**
 * The text a model is shown for a failure of image work: a `StudioError`'s own message, otherwise the
 * {@link FAILURE_TEXT} of its failure class.
 * @param error - what an image operation threw.
 * @returns model-safe text.
 */
export function modelFailureText(error: unknown): string {
  return error instanceof StudioError ? error.message : FAILURE_TEXT[otherFailureReason(error)]
}

/**
 * The log text of a failure: its string form, then its causes', which hold the raw detail a `StudioError` keeps out
 * of its message. Never shown to the model or the user.
 * @param error - what an image operation threw.
 * @returns one line for the log.
 */
export function failureDetail(error: unknown): string {
  if (!(error instanceof Error) || error.cause === undefined) return String(error)
  return `${String(error)} (cause: ${failureDetail(error.cause)})`
}
