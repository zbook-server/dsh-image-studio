/**
 * The GPU lease of one harness (spec §3). Jobs of this harness run one at a
 * time in arrival order, and each job holds one dsh-sd lease, which dsh-sd
 * grants to one holder at a time across every harness. On its turn a job
 * takes the dsh-sd lease, frees Ollama's VRAM, activates the model set it
 * needs through a backend bound to that lease, and runs; the lease is renewed
 * meanwhile and released in `finally`. Nothing here unloads the image server:
 * dsh-sd stops it after its own idle time.
 * @module dsh-image-studio/lease
 */

import type { SdBackend, SdLeaseId, SdTarget } from './backend.ts'
import { GpuLeaseError } from './backend.ts'
import { errorMessage } from './http.ts'
import type { OllamaGpu } from './ollama.ts'
import type { SdLeaseClient } from './sd-lease.ts'

/** Where one job is inside the lease: waiting for its turn and the dsh-sd lease, freeing Ollama, loading the model set, running. */
export type LeaseState = 'queued' | 'freeing' | 'loading' | 'running'

/** Inputs of {@link GpuLease}. */
export interface GpuLeaseOptions<B extends Pick<SdBackend, 'activate'>> {
  readonly ollama: Pick<OllamaGpu, 'free'>
  readonly sd: Pick<SdLeaseClient, 'acquire' | 'hold' | 'release'>
  /**
   * Create the backend for one granted lease; every GPU request it sends names `lease`.
   * @param lease - the granted dsh-sd lease.
   * @returns the lease-bound backend handed to the job.
   */
  readonly bind: (lease: SdLeaseId) => B
  /** Receives log detail. */
  readonly warn: (message: string) => void
}

/** Per-run options. */
export interface LeaseRunOptions {
  /** Cancels waiting and the job. */
  readonly signal: AbortSignal
  /** Observes the job's progress through the lease; a throwing observer is logged and ignored. */
  readonly onState?: ((state: LeaseState) => void) | undefined
}

/**
 * Work that needs the GPU.
 * @param signal - aborts when the run is cancelled or dsh-sd ends the lease.
 * @param backend - the backend bound to this run's lease, with the target already active.
 * @returns the job's value.
 */
export type LeaseJob<B, T> = (signal: AbortSignal, backend: B) => Promise<T>

const CLOSED = 'The image tools are shutting down. Try again in a moment.'

/** FIFO GPU lease of one harness; see the module comment. */
export class GpuLease<B extends Pick<SdBackend, 'activate'> = SdBackend> {
  private tail: Promise<void> = Promise.resolve()
  private pending = 0
  private closed = false

  /** @param options - Ollama side, dsh-sd lease client, backend binding and log. */
  constructor(private readonly options: GpuLeaseOptions<B>) {}

  /** Jobs of this harness that hold or wait for the GPU. */
  get queued(): number {
    return this.pending
  }

  /**
   * Run `job` with the GPU: after every earlier job of this harness, holding
   * the dsh-sd lease, after Ollama released its VRAM, and with `target`
   * active. The dsh-sd lease is released in `finally`.
   * @param target - model set the job needs.
   * @param job - the work.
   * @param options - cancellation and state observer.
   * @returns the job's value.
   * @throws GpuLeaseError from the lease and Ollama steps (`lost` when dsh-sd ended the lease during the run), the
   * signal's reason when cancelled, or what `activate` and the job throw.
   */
  async run<T>(target: SdTarget, job: LeaseJob<B, T>, options: LeaseRunOptions): Promise<T> {
    if (this.closed) throw new GpuLeaseError('unavailable', CLOSED)
    options.signal.throwIfAborted()
    this.pending += 1
    const turn = this.tail
    const { promise: mine, resolve: done } = Promise.withResolvers<void>()
    // The next job waits for every earlier job AND this one, so an aborted
    // waiter never lets a later job overtake the job that is still running.
    this.tail = turn.then(() => mine)
    try {
      this.report(options, 'queued')
      await untilAborted(turn, options.signal)
      const lease = await this.options.sd.acquire(options.signal)
      return await this.holding(lease, target, job, options)
    } finally {
      this.pending -= 1
      done()
    }
  }

  /**
   * Refuse new jobs and wait until the queued and running ones have ended,
   * which releases this harness's dsh-sd lease. The caller cancels running
   * jobs first when it must not wait for them.
   * @returns completion once no job of this harness holds or waits for the GPU.
   */
  async dispose(): Promise<void> {
    this.closed = true
    await this.tail
  }

  /** The granted part of a run: renew, free Ollama, activate, run; then stop renewing and release. */
  private async holding<T>(lease: SdLeaseId, target: SdTarget, job: LeaseJob<B, T>, options: LeaseRunOptions): Promise<T> {
    const held = this.options.sd.hold(lease)
    const signal = AbortSignal.any([options.signal, held.signal])
    try {
      this.report(options, 'freeing')
      await this.options.ollama.free(signal)
      const backend = this.options.bind(lease)
      this.report(options, 'loading')
      await backend.activate(target, signal)
      this.report(options, 'running')
      return await job(signal, backend)
    } catch (error) {
      const ended: unknown = held.signal.reason
      if (ended instanceof GpuLeaseError && !options.signal.aborted) throw ended
      throw error
    } finally {
      await held.stop()
      await this.options.sd.release(lease)
    }
  }

  private report(options: LeaseRunOptions, state: LeaseState): void {
    try {
      options.onState?.(state)
    } catch (error) {
      this.options.warn(`image job state observer failed at ${state}: ${errorMessage(error)}`)
    }
  }
}

/** Wait for `promise`, rejecting early with the signal's reason when `signal` aborts. `promise` never rejects. */
function untilAborted(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- AbortSignal.reason may be a non-Error
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}
