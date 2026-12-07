/**
 * Runtime values of the image-studio vocabulary. They live beside
 * `types.ts`, which holds only types, and stay out of the browser-safe
 * `./client` entry.
 * @module dsh-image-studio/names
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImageToolName, StudioJobKey as Key } from './types.ts'

/** Wire names of the image tools, in the order the model is shown them. */
export const IMAGE_TOOL_NAMES = [
  'image_generate', 'image_edit', 'image_inpaint', 'image_variations', 'image_upscale', 'image_remove_background',
  'image_describe', 'image_transform',
] as const satisfies readonly ImageToolName[]

/** The `StudioJobKey` of `types.ts`, re-declared so that the type and its constructor are one export. */
export type StudioJobKey = Key

/**
 * Brand one job identity; the constructor of the `StudioJobKey` type.
 * @param value - a tool call id or a browser-minted request id.
 * @returns the branded key.
 */
export function StudioJobKey(value: string): Key {
  return brandString<Key>(value)
}
