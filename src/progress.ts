/**
 * Live progress of image jobs for the browser (tool cards and the editor).
 * Progress is transient UI state: it is never written to the session log.
 * @module dsh-image-studio/progress
 */

import type { StudioJobKey, StudioJobView, StudioJobsFrame } from './types.ts'

/** Holds one view per live job and wakes watchers on change. */
export class ProgressHub {
  private readonly views = new Map<StudioJobKey, StudioJobView>()
  private frame: StudioJobsFrame = { jobs: [] }
  private readonly waiters = new Set<() => void>()

  /**
   * Insert or replace one job's view.
   * @param view - the job's current state.
   */
  set(view: StudioJobView): void {
    this.views.set(view.key, view)
    this.publish()
  }

  /**
   * Remove a finished job.
   * @param key - the job.
   */
  delete(key: StudioJobKey): void {
    if (this.views.delete(key)) this.publish()
  }

  /**
   * The current frame.
   * @returns every live job, in start order.
   */
  snapshot(): StudioJobsFrame {
    return this.frame
  }

  /**
   * Yield the current frame, then each new frame, until `signal` aborts.
   * @param signal - ends the iteration.
   * @returns the frames.
   */
  async *watch(signal: AbortSignal): AsyncIterable<StudioJobsFrame> {
    let last: StudioJobsFrame | undefined
    while (!signal.aborted) {
      if (this.frame !== last) {
        last = this.frame
        yield last
        continue
      }
      await this.changed(signal)
    }
  }

  private publish(): void {
    this.frame = { jobs: [...this.views.values()] }
    const wake = [...this.waiters]
    this.waiters.clear()
    for (const waiter of wake) waiter()
  }

  private changed(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.waiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.waiters.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}
