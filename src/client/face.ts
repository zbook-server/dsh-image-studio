/**
 * The inject face shared by the gallery entries and the image tool cards.
 * `hooks.studioJobs` arrives in components as `useStudioJobs(selector)` and
 * `keyedHooks.editHistory` as `useEditHistory(key)`; everything else is
 * plain data and callbacks from the plugin's apply closure.
 */

import type { HostObservable, InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StudioJobKey, StudioJobsFrame } from '../types.ts'
import type { EditHistoryActions, EditHistoryState } from './history.ts'
import type { StudioPort } from './port.ts'
import type { RasterOps } from './raster.ts'

/** What the plugin injects into its gallery and tool-card entries. */
export interface StudioFace {
  hooks: { studioJobs: HostObservable<StudioJobsFrame> }
  keyedHooks: { editHistory: (key: string) => HostObservable<EditHistoryState> }
  /** Model-backed editor operations over the `imageStudio` Remote. */
  studio: StudioPort
  /** Local canvas operations and object URLs. */
  raster: RasterOps
  /** Mutations of the per-image version histories. */
  history: EditHistoryActions
  /**
   * Attach an image to the composer of the open chat.
   * @param png - image bytes.
   * @param name - file name shown in the composer.
   * @returns true when a composer listened for the drop; it may still refuse the file while busy, locked, or in a subagent view.
   */
  sendToChat(png: Blob, name: string): boolean
  /** @returns a fresh editor request key for the jobs stream. */
  newJobKey(): StudioJobKey
}

/** The component-side view of {@link StudioFace}. */
export type StudioFaceProps = InjectFace<StudioFace>
