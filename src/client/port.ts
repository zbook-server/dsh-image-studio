/**
 * The editor's side of the `imageStudio` Remote. It converts blobs to the
 * base64 request fields, decodes the result PNGs, and turns a Remote failure
 * into its readable message (the same text the model gets from a tool).
 */

import type { StudioImagesValue, StudioJobKey } from '../types.ts'
// Merges the generated `imageStudio` namespace into TypertRemoteNamespaceMap.
import type {} from 'dsh-image-studio/remote'
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'

/** Result images, or the reason there are none. */
export type StudioOutcome =
  | { readonly ok: true; readonly images: readonly Blob[]; readonly note: string }
  | { readonly ok: false; readonly message: string }

/** The `imageStudio` Remote methods the editor calls. */
export type StudioRemote = Pick<TypertRemoteNamespaceMap['imageStudio'], 'edit' | 'inpaint' | 'removeBackground' | 'upscale' | 'variations'>

/** Blob-level editor operations; each sends `key` so the jobs stream can report progress for it. */
export interface StudioPort {
  /**
   * @param key - editor request key.
   * @param image - current version.
   * @param instruction - the change to make.
   * @param signal - cancellation.
   * @returns the edited image.
   */
  edit(key: StudioJobKey, image: Blob, instruction: string, signal: AbortSignal): Promise<StudioOutcome>
  /**
   * @param key - editor request key.
   * @param image - current version.
   * @param mask - PNG mask, white = repaint.
   * @param prompt - what the painted area should show.
   * @param signal - cancellation.
   * @returns the repainted image.
   */
  inpaint(key: StudioJobKey, image: Blob, mask: Blob, prompt: string, signal: AbortSignal): Promise<StudioOutcome>
  /**
   * @param key - editor request key.
   * @param image - current version.
   * @param signal - cancellation.
   * @returns the cut-out on a transparent background.
   */
  removeBackground(key: StudioJobKey, image: Blob, signal: AbortSignal): Promise<StudioOutcome>
  /**
   * @param key - editor request key.
   * @param image - current version.
   * @param signal - cancellation.
   * @returns the ×2 image.
   */
  upscale(key: StudioJobKey, image: Blob, signal: AbortSignal): Promise<StudioOutcome>
  /**
   * @param key - editor request key.
   * @param image - current version.
   * @param n - how many variations.
   * @param prompt - what the variations should show; null makes them from the image alone.
   * @param signal - cancellation.
   * @returns the variations in seed order.
   */
  variations(key: StudioJobKey, image: Blob, n: number, prompt: string | null, signal: AbortSignal): Promise<StudioOutcome>
}

/**
 * Base64 of a blob's bytes, without a `data:` prefix.
 * @param blob - bytes to encode.
 * @returns the base64 text; rejects with the `FileReader` error when the bytes cannot be read.
 */
export function blobToBase64(blob: Blob): Promise<string> {
  /* jscpd:ignore-start -- the browser FileReader base64 idiom that ui-conversation's
     base64ImageOf also uses; a client bundle may not import another plugin's code. */
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      // readAsDataURL always yields "data:<type>;base64,<bytes>".
      const url = reader.result as string
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- `error` is a DOMException whenever `onerror` fires.
      reject(reader.error)
    }
    reader.readAsDataURL(blob)
  })
  /* jscpd:ignore-end */
}

/**
 * A PNG blob from base64 text.
 * @param text - base64 PNG bytes, as the Remote returns them.
 * @returns the blob, typed `image/png`.
 */
export function base64ToPng(text: string): Blob {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new Blob([bytes], { type: 'image/png' })
}

function outcome(result: RemoteResult<StudioImagesValue>): StudioOutcome {
  if (!result.ok) return { ok: false, message: result.error.message }
  return { ok: true, images: result.value.images.map(base64ToPng), note: result.value.note }
}

/**
 * Bind the editor operations to the Remote.
 * @param remote - the mounted `imageStudio` namespace.
 * @returns the port.
 */
export function createStudioPort(remote: StudioRemote): StudioPort {
  return {
    edit: async (key, image, instruction, signal) => outcome(await remote.edit({
      key, image: await blobToBase64(image), instruction,
    }, signal)),
    inpaint: async (key, image, mask, prompt, signal) => outcome(await remote.inpaint({
      key, image: await blobToBase64(image), mask: await blobToBase64(mask), prompt,
    }, signal)),
    removeBackground: async (key, image, signal) => outcome(await remote.removeBackground({
      key, image: await blobToBase64(image),
    }, signal)),
    upscale: async (key, image, signal) => outcome(await remote.upscale({
      key, image: await blobToBase64(image),
    }, signal)),
    variations: async (key, image, n, prompt, signal) => outcome(await remote.variations({
      key, image: await blobToBase64(image), prompt, n,
    }, signal)),
  }
}
