/**
 * Source-testable lifecycle of the image-studio browser half. It mounts the
 * generated `imageStudio` Remote contribution, follows `imageStudio.jobs`,
 * and registers two surfaces:
 * - `EditableGallery` in the three image slots at priority -1
 * - `StudioToolRow` for every image tool in `tool.call.toolview`
 * The mount and the jobs stream follow
 * `packages/experimental/client-ui-voice-input/src/client/{mount,readiness}.ts`.
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type {} from '@deepseek-ai/dsh-client-ui-trajectory/client'
import type { StudioJobKey, StudioJobsFrame } from '../types.ts'
import type {} from 'dsh-image-studio/remote'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { EditableGallery } from './EditableImages.tsx'
import type { StudioFace } from './face.ts'
import { EditHistories } from './history.ts'
import { en, NS, zh } from './locales.ts'
import { createStudioPort } from './port.ts'
import { createCanvasRaster } from './raster.ts'
import { sendToChat } from './send-to-chat.ts'
import { StudioToolRow, TOOL_TITLES } from './StudioToolRow.tsx'
import { mountStyles } from './styles.ts'

/** Editor settings of the browser half. */
export interface Config {
  /** The most versions the editor keeps per image, at least 2; adding one beyond it deletes the oldest version other than the original. */
  maxVersions?: number
}

/** Validated editor settings. */
export const Config: z<Config> = z.object({
  maxVersions: z.natural().min(2).default(30),
})

/** Services the mount needs before the Remote namespace exists. */
export const inject = ['remote', 'slots', 'locale']

/** The four image-gallery slots whose gallery (ui-attachment, priority 100) the editable one shadows. */
const GALLERY_SLOTS = ['conversation.chat.message.images', 'conversation.chat.user.images', 'conversation.trajectory.images', 'tool.call.images'] as const

/** Shadowing rank below ui-attachment's gallery (priority 100); the lowest rank renders. */
export const GALLERY_PRIORITY = -1

/**
 * Follow `imageStudio.jobs` for as long as the plugin lives. The Gateway's
 * `$stream` reopens the Host stream after a carrier loss. Progress is empty
 * until the first frame and after a failure; the jobs themselves still
 * finish through their own Remote calls and tool results.
 * @param ctx - Client runtime with the mounted `imageStudio` namespace.
 * @returns the latest frame as an observable store, and the disposer that ends the stream.
 */
export function observeJobs(ctx: Context): { readonly state: SnapshotStore<StudioJobsFrame>; dispose(): Promise<void> } {
  const state = createSnapshotStore<StudioJobsFrame>({ jobs: [] })
  const stream = ctx.remote.$stream<StudioJobsFrame>({
    name: 'Image studio jobs',
    open: signal => ctx.remote.imageStudio.jobs(signal),
    ended: () => new Error('Image studio jobs stream ended'),
    carrierFailed: () => { state.set({ jobs: [] }) },
  })
  const observing = (async () => {
    try {
      for await (const item of stream) {
        state.set(item.value)
        item.accept()
      }
    } catch {
      // A terminal stream failure only stops the queue line; it is not a job failure.
      state.set({ jobs: [] })
    }
  })()
  return {
    state,
    dispose: async () => {
      await stream.dispose()
      await observing
    },
  }
}

/** Register the dictionary, the jobs stream, and the two surfaces once `remote.imageStudio` is live. */
function registerUi(ctx: Context, maxVersions: number): void {
  ctx.effect(() => mountStyles(document), 'local-image-studio-ui: stylesheet')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'local-image-studio-ui: dictionary')
  const jobs = observeJobs(ctx)
  ctx.effect(() => () => jobs.dispose(), 'local-image-studio-ui: jobs stream')
  const raster = createCanvasRaster(document)
  const histories = new EditHistories(raster, maxVersions)
  ctx.effect(() => () => { histories.clear() }, 'local-image-studio-ui: edit histories')
  const face: StudioFace = {
    hooks: { studioJobs: jobs.state },
    keyedHooks: { editHistory: key => histories.source(key) },
    studio: createStudioPort({
      edit: (request, signal) => ctx.remote.imageStudio.edit(request, signal),
      inpaint: (request, signal) => ctx.remote.imageStudio.inpaint(request, signal),
      removeBackground: (request, signal) => ctx.remote.imageStudio.removeBackground(request, signal),
      upscale: (request, signal) => ctx.remote.imageStudio.upscale(request, signal),
      variations: (request, signal) => ctx.remote.imageStudio.variations(request, signal),
    }),
    raster,
    history: histories.actions,
    sendToChat: (png, name) => sendToChat(document, png, name),
    newJobKey: () => brandString<StudioJobKey>(`editor-${randomUUID()}`),
  }

  for (const name of GALLERY_SLOTS) {
    ctx.slots.inject(name, () => ctx.slots.register({
      name,
      priority: GALLERY_PRIORITY,
      locale: NS,
      inject: () => face,
    }, EditableGallery))
  }
  for (const tool of Object.keys(TOOL_TITLES)) {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key: tool,
      locale: NS,
      inject: () => face,
    }, StudioToolRow))
  }
}

/**
 * Mount the `imageStudio` namespace outside the stable API Remotes assembly, then the UI.
 * @param ctx - Client runtime owning the Remote, the dictionary, and the slots.
 * @param contribution - the generated `dsh-image-studio/remote` definitions.
 * @param maxVersions - the most versions the editor keeps per image.
 * @returns disposer withdrawing the UI and then the Remote namespace.
 */
export async function mountImageStudioUi(
  ctx: Context,
  contribution: TypertRemoteContribution,
  maxVersions: number,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.imageStudio', 'slots', 'locale'], (child) => { registerUi(child, maxVersions) })
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await disposeRemote()
  }
}
