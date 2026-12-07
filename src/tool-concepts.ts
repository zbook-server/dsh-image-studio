/**
 * The model-facing text and argument bounds that the website's image tools
 * (`tools.ts`) and dsh-image-mcp's tools share: each tool's task sentences
 * and the edge bound of a generated image. Each host appends its own
 * sentences, such as where a result is saved or how an image argument is
 * passed.
 * @module dsh-image-studio/tool-concepts
 */

import type { Config } from './config.ts'
import type { ImageToolName } from './types.ts'

/** The task sentences that open each image tool's description, by the website's tool name. */
export const IMAGE_TOOL_TASKS: Readonly<Record<ImageToolName, string>> = {
  image_generate: 'Generate an image from a text description.',
  image_edit: 'Edit an image by instruction ("make it night", "add a red scarf", "watercolor style"), keeping the rest of '
    + 'the picture. Returns an edited copy.',
  image_inpaint: 'Repaint part of an image: the white area of `mask` (a black-and-white image, white = repaint) is '
    + 'regenerated from `prompt`; the black area is kept.',
  image_variations: 'Make variations of an image, of a prompt, or of both, with consecutive seeds.',
  image_upscale: 'Upscale an image to twice its width and height. Works up to 2048 px on the long edge.',
  image_remove_background: 'Cut out the main subject of an image onto a transparent background.',
  image_describe: 'Look at an image and answer a question about it in text: what it shows, any text in it, or a specific detail.',
  image_transform: 'Change an image without AI: resize, crop, rotate, flip, grayscale, brightness, contrast, blur, put '
    + 'several images side by side, or convert it to PNG, JPEG or WebP. Steps apply in order.',
}

/** The width and height a generate call may ask for, in pixels. */
export interface EdgeBound {
  /** Smallest edge. */
  readonly min: number
  /** Largest edge, also the default: Config `defaultSize`. */
  readonly max: number
  /** Every requested edge is a multiple of this. */
  readonly multiple: number
}

/**
 * The edge bound of `image_generate` and dsh-image-mcp's `generate`. The largest edge is `defaultSize` because a larger
 * image usually exhausts the 6 GB GPU and falls back to `retrySize`.
 * @param config - the Config `defaultSize`.
 * @returns 256 to `defaultSize` in multiples of 64.
 */
export function generateEdgeBound(config: Pick<Config, 'defaultSize'>): EdgeBound {
  return { min: 256, max: config.defaultSize, multiple: 64 }
}

/**
 * The model-facing description of a width or height argument.
 * @param name - `Width` or `Height`.
 * @param bound - the bound from {@link generateEdgeBound}.
 * @returns one sentence naming the bound and the default.
 */
export function edgeDescription(name: string, bound: EdgeBound): string {
  return `${name} in pixels, a multiple of ${bound.multiple} from ${bound.min} to ${bound.max} (default ${bound.max}).`
}
