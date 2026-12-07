/**
 * Injectable time source so lease, polling and idle-release logic can be
 * tested without real waits.
 * @module dsh-image-studio/clock
 */

/** Time operations used by the lease and the HTTP clients. */
export interface Clock {
  /** @returns milliseconds since the epoch. */
  now(): number
  /**
   * Wait, rejecting with the signal's reason when it aborts.
   * @param ms - wait length.
   * @param signal - cancellation.
   * @returns completion after `ms`.
   */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  /**
   * Run `callback` once after `ms` without keeping the process alive.
   * @param callback - timer body.
   * @param ms - delay.
   * @returns cancellation of the timer.
   */
  setTimer(callback: () => void, ms: number): () => void
}

/** The real clock. */
export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- AbortSignal.reason may be a non-Error
      reject(signal.reason)
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- AbortSignal.reason may be a non-Error
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  }),
  setTimer: (callback, ms) => {
    const timer = setTimeout(callback, ms)
    timer.unref()
    return () => { clearTimeout(timer) }
  },
}
