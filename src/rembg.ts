/**
 * Background removal with `server/rembg.py`: a converter script that reads one
 * PNG or JPEG on stdin and writes the RGBA cut-out on stdout. It runs on the
 * CPU with the u2net model baked into the dsh image, so it needs no network,
 * no file and no GPU lease. The caller supplies the process runner as
 * `convert`: the dsh plugin passes its ScriptRunner (`src/converter.ts`) with the script
 * filled in, and a service outside dsh passes its own confined runner. This
 * module imports no dsh Session, Context or Workspace API.
 * @module dsh-image-studio/rembg
 */

import { Readable } from 'node:stream'
import { errorMessage, seconds } from './http.ts'
import { isPng } from './raster.ts'
import { StudioError } from './studio-error.ts'

/** One converter run; the fields the ScriptRunner takes besides the script, which `convert` adds. */
export interface RembgRun {
  /** Arguments of the script; background removal takes none. */
  readonly args: readonly string[]
  /** The bytes written to the script's stdin. */
  readonly input: AsyncIterable<Uint8Array>
  /** Largest stdout kept, in bytes; a script that writes more is stopped and the run reports `overflowed`. */
  readonly maxOutputBytes: number
  /** Milliseconds before the script is stopped and the run reports `timedOut`. */
  readonly timeoutMs: number
  /** Cancellation; once aborted, `convert` rejects. */
  readonly signal: AbortSignal
}

/** What a finished run reports; a structural subset of `ConverterOutcome`. */
export interface RembgOutcome {
  /** The script's stdout, at most `maxOutputBytes`. */
  readonly stdout: Uint8Array
  /** The script wrote more than `maxOutputBytes` and was stopped. */
  readonly overflowed: boolean
  /** The script ran longer than `timeoutMs` and was stopped. */
  readonly timedOut: boolean
  /** The script ran out of its memory limit. */
  readonly outOfMemory: boolean
  /** Exit code; null when it died from a signal. */
  readonly exitCode: number | null
  /** Terminating signal; null on a normal exit. */
  readonly signal: string | null
  /** The tail of the script's stderr (for the log, never for the model). */
  readonly stderr: string
}

/**
 * Runs `server/rembg.py` confined, with no Workspace.
 * @param run - arguments, input and bounds.
 * @returns the outcome once the script exited.
 * @throws the cancellation reason when `run.signal` aborted; any other throw means the script could not be started.
 */
export type RembgConvert = (run: RembgRun) => Promise<RembgOutcome>

/** Inputs of {@link removeBackground}. */
export interface RembgOptions {
  /** Process runner. */
  readonly convert: RembgConvert
  /** Longest a cut-out may take, in milliseconds. */
  readonly timeoutMs: number
  /** Largest cut-out PNG kept, in bytes. */
  readonly maxOutputBytes: number
  /** Log sink for operator detail (script diagnostics, why a run could not start); never shown to the model. */
  readonly warn: (message: string) => void
}

/** The script's exit status for bytes that are not an image it can read (`server/rembg.py`). */
const UNREADABLE_IMAGE_EXIT = 2

const OUT_OF_MEMORY = 'The image is too large for background removal: it does not fit the memory limit. Try a smaller image.'
const UNREADABLE = 'The file is not an image background removal can read; use a PNG or JPEG image.'
const UNAVAILABLE = 'Background removal is not set up on this machine; tell the user.'
const NO_IMAGE = 'Background removal returned no image.'

/**
 * Remove the background of one image.
 * @param png - the input image (PNG or JPEG bytes).
 * @param options - runner, bounds and log sink.
 * @param signal - cancellation.
 * @returns the RGBA PNG with a transparent background.
 * @throws StudioError with a model-facing reason: `setup` when the script cannot run or exits with another status,
 *   `invalid` for an image it cannot read, `failed` otherwise; the cancellation reason when `signal` aborted.
 */
export async function removeBackground(png: Uint8Array, options: RembgOptions, signal: AbortSignal): Promise<Uint8Array> {
  const { warn } = options
  let outcome: RembgOutcome
  try {
    outcome = await options.convert({
      args: [], input: Readable.from([png]), maxOutputBytes: options.maxOutputBytes, timeoutMs: options.timeoutMs, signal,
    })
  } catch (error) {
    signal.throwIfAborted()
    warn(`local-image-studio: background removal could not run: ${errorMessage(error)}`)
    throw new StudioError(UNAVAILABLE, { reason: 'setup' })
  }
  signal.throwIfAborted()
  if (outcome.outOfMemory) {
    warn('local-image-studio: background removal ran out of memory')
    throw new StudioError(OUT_OF_MEMORY)
  }
  if (outcome.timedOut) throw new StudioError(`Background removal did not finish within ${seconds(options.timeoutMs)} s.`)
  if (outcome.overflowed) {
    warn(`local-image-studio: background removal wrote more than ${String(options.maxOutputBytes)} bytes`)
    throw new StudioError(NO_IMAGE)
  }
  if (outcome.exitCode === UNREADABLE_IMAGE_EXIT) {
    warn(`local-image-studio: background removal refused the image: ${outcome.stderr}`)
    throw new StudioError(UNREADABLE, { reason: 'invalid' })
  }
  if (outcome.exitCode !== 0) {
    const detail = outcome.stderr === '' ? `exit ${String(outcome.exitCode ?? outcome.signal)}` : outcome.stderr
    warn(`local-image-studio: background removal failed: ${detail}`)
    throw new StudioError(UNAVAILABLE, { reason: 'setup' })
  }
  if (!isPng(outcome.stdout)) {
    warn(`local-image-studio: background removal exited 0 with ${String(outcome.stdout.byteLength)} bytes that are not a PNG`)
    throw new StudioError(NO_IMAGE)
  }
  return outcome.stdout
}
