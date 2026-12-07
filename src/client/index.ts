/**
 * Image studio UI, browser entry. It imports the generated `imageStudio`
 * Remote contribution (a built artifact, so source specs cannot load this
 * file; the client bundle purity build and the browser check after a website
 * rebuild exercise it) and hands it to
 * `mountImageStudioUi`, like
 * `packages/experimental/client-ui-voice-input/src/client/index.ts`.
 * @module dsh-image-studio/client
 */

import type { Context } from '@deepseek-ai/cordis'
import imageStudioRemote from 'dsh-image-studio/remote'
import { Config } from './mount.ts'
import { mountImageStudioUi } from './mount.ts'

export { Config, inject } from './mount.ts'

/**
 * Activate Edit on every chat image and the image tool cards.
 * @param ctx - Client runtime.
 * @param config - editor settings; defaults apply to omitted fields.
 * @returns disposer withdrawing the UI and the Remote namespace.
 */
export async function apply(ctx: Context, config: Config = Config({})): Promise<() => Promise<void>> {
  // Schemastery's field default is materialized before Cordis calls apply.
  return await mountImageStudioUi(ctx, imageStudioRemote, config.maxVersions as number)
}
