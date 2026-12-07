/**
 * The queue line of the tool cards and the editor (spec §5.6): "Waiting for
 * GPU…" while a job waits behind other GPU work or for Ollama to unload,
 * then "Generating 3 of 4", or "Looking at the image…" for a description.
 * Job views come from the `imageStudio.jobs` stream.
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StudioJobView, StudioJobsFrame } from '../types.ts'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from './locales.ts'

/**
 * Find one job in a frame.
 * @param frame - the live jobs.
 * @param key - a tool call id or an editor request key.
 * @returns the job's view, or undefined when it is not running.
 */
export function jobFor(frame: StudioJobsFrame, key: string): StudioJobView | undefined {
  return frame.jobs.find(job => job.key === key)
}

/**
 * The queue line for one job.
 * @param view - the job's view; undefined when it is not (or no longer) live.
 * @param t - `localImageStudio` translator.
 * @returns the line, or null when there is no live job.
 */
export function progressText(view: StudioJobView | undefined, t: TranslateNS<'localImageStudio'>): string | null {
  if (view === undefined) return null
  switch (view.phase) {
    case 'waiting':
    case 'unloading':
      return t('progress.waiting')
    case 'loading':
      return t('progress.loading')
    case 'running':
      if (view.operation === 'describe') return t('progress.describing')
      return view.total > 1 ? t('progress.generatingOf', { index: Math.max(1, view.index), total: view.total }) : t('progress.generating')
    /* v8 ignore next 2 -- closed union: StudioJobPhase is exhausted above */
    default:
      return assertNever(view.phase, 'image job phase')
  }
}
