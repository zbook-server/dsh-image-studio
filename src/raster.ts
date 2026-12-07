/**
 * PNG helpers over sharp: normalize accepted images to PNG, read and change
 * sizes, fit sizes to model limits, and base64 transport.
 * @module dsh-image-studio/raster
 */

import { requireSharp } from './sharp.ts'

/** Pixel size. */
export interface Size {
  readonly width: number
  readonly height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/**
 * Check the PNG signature without decoding.
 * @param data - bytes to test.
 * @returns whether they start with the PNG signature.
 */
export function isPng(data: Uint8Array): boolean {
  return data.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => data[index] === byte)
}

/**
 * Re-encode any image sharp reads as PNG, applying EXIF orientation.
 * @param data - PNG/JPEG/WebP/GIF bytes.
 * @returns PNG bytes.
 */
export async function toPng(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await requireSharp()(data).rotate().png().toBuffer())
}

/**
 * Read the stored pixel size without applying EXIF orientation, so pass bytes that {@link toPng} already normalized.
 * @param data - image bytes.
 * @returns the intrinsic size.
 */
export async function pngSize(data: Uint8Array): Promise<Size> {
  const { width, height } = await requireSharp()(data).metadata()
  return { width, height }
}

/**
 * Resize to exactly `size` (aspect not preserved) with Lanczos filtering.
 * @param data - image bytes.
 * @param size - target size.
 * @returns PNG bytes.
 */
export async function resizePng(data: Uint8Array, size: Size): Promise<Uint8Array> {
  return new Uint8Array(await requireSharp()(data)
    .resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer())
}

/**
 * Scale a size down to fit `maxEdge` on its long edge, keeping the aspect
 * ratio, and snap both edges down to a multiple of `multiple`. Never enlarges.
 * @param size - source size.
 * @param maxEdge - largest allowed long edge.
 * @param multiple - edge granularity the model needs.
 * @returns the fitted size.
 */
export function fitSize(size: Size, maxEdge: number, multiple: number): Size {
  const scale = Math.min(1, maxEdge / Math.max(size.width, size.height))
  const snap = (value: number): number => Math.max(multiple, Math.floor((value * scale) / multiple) * multiple)
  return { width: snap(size.width), height: snap(size.height) }
}

/**
 * Encode bytes for a JSON image field.
 * @param data - bytes.
 * @returns standard base64 without a `data:` prefix.
 */
export function encodeBase64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64')
}

/**
 * Decode a wire image and normalize it to PNG.
 * @param text - base64, optionally as a `data:` URL.
 * @param what - field name used in error messages.
 * @returns PNG bytes.
 */
export async function decodeBase64Image(text: string, what: string): Promise<Uint8Array> {
  const comma = text.indexOf(',')
  const payload = text.startsWith('data:') && comma >= 0 ? text.slice(comma + 1) : text
  const bytes = new Uint8Array(Buffer.from(payload, 'base64'))
  if (bytes.byteLength === 0) throw new Error(`${what} is empty`)
  try {
    return await toPng(bytes)
  } catch (error) {
    throw new Error(`${what} is not a readable image`, { cause: error })
  }
}
