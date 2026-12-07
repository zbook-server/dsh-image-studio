/**
 * Wire vocabulary shared by the image-studio Host service, its `imageStudio`
 * Remote, and the browser half. Types only and client-safe: runtime values
 * live in `names.ts`.
 * @module dsh-image-studio/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-typert-protocol'

/** Opaque identity of one image job: a tool call id or a browser-minted editor request id. */
export type StudioJobKey = Branded<'StudioJobKey'>

/** Wire names of the image tools; the browser draws one tool card per name. */
export type ImageToolName =
  | 'image_generate'
  | 'image_edit'
  | 'image_inpaint'
  | 'image_variations'
  | 'image_upscale'
  | 'image_remove_background'
  | 'image_describe'
  | 'image_transform'

/** What an image job does; `describe` asks the vision model about an image and makes none. */
export type StudioOperation = 'generate' | 'edit' | 'inpaint' | 'variations' | 'upscale' | 'remove-background' | 'describe'

/**
 * Where a job is: queued behind other GPU jobs (`waiting`, in this harness or
 * in another person's), waiting for Ollama to release VRAM (`unloading`),
 * waiting for dsh-sd to load the model set (`loading`), or producing images
 * (`running`).
 */
export type StudioJobPhase = 'waiting' | 'unloading' | 'loading' | 'running'

/** One live job as the browser shows it. `index` counts images from 1 while running and is 0 before. */
export interface StudioJobView {
  readonly key: StudioJobKey
  readonly operation: StudioOperation
  readonly phase: StudioJobPhase
  readonly index: number
  readonly total: number
}

/** Every live job, in start order. */
export interface StudioJobsFrame {
  readonly jobs: readonly StudioJobView[]
}

/** Editor request: instruction edit of one image (base64 PNG/JPEG/WebP, no `data:` prefix needed). */
export interface StudioEditRequest {
  readonly key: StudioJobKey
  readonly image: string
  readonly instruction: string
}

/** Editor request: repaint the white area of `mask` (base64 PNG, white = repaint) following `prompt`. */
export interface StudioInpaintRequest {
  readonly key: StudioJobKey
  readonly image: string
  readonly mask: string
  readonly prompt: string
}

/** Editor request carrying one base64 image (upscale, background removal). */
export interface StudioImageRequest {
  readonly key: StudioJobKey
  readonly image: string
}

/** Editor request for `n` variations of an image, a prompt, or both (`null` = absent). */
export interface StudioVariationsRequest {
  readonly key: StudioJobKey
  readonly image: string | null
  readonly prompt: string | null
  readonly n: number
}

/** Result images as base64 PNG, and a note that is empty unless the job had to run smaller. */
export interface StudioImagesValue {
  readonly images: readonly string[]
  readonly note: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * An image job failed; the message is the readable reason. `reason` is a
     * `StudioFailureReason`: `down` (the image server is not running or not
     * reachable), `failed` (the job failed, or dsh-sd ended its GPU lease),
     * `rejected` (the image server refused the request), `timeout`,
     * `gpu-busy` (the GPU stayed busy past the wait limit), `setup` (this
     * machine is misconfigured), `invalid` (bad request) or `internal`.
     */
    'image-studio/failed': { readonly reason: string }
  }
}
