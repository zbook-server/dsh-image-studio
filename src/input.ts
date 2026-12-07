/**
 * Checks for the image inputs of the image tools, without any Workspace or
 * attachment-store API, so the website plugin and the PC image service apply
 * the same rules. An input is accepted only when its first bytes are a PNG,
 * JPEG, WebP or GIF signature, so SVG, TIFF, HEIC and every other format sharp
 * could decode never reach the decoder. Its header size is then checked
 * against the pixel and side limits before any pixel is decoded, and the
 * decode itself runs under sharp's `limitInputPixels` of the same pixel limit.
 * @module dsh-image-studio/input
 */

import { requireSharp } from './sharp.ts'
import { StudioError } from './studio-error.ts'

/** The formats an image tool reads: the raster types the attachment store and the image models accept. */
export type InputImageFormat = 'png' | 'jpeg' | 'webp' | 'gif'

/** Every {@link InputImageFormat}, in the order the model is told about them. */
export const INPUT_IMAGE_FORMATS: readonly InputImageFormat[] = ['png', 'jpeg', 'webp', 'gif']

/** Size limits of one input image. */
export interface InputImageLimits {
  /** Largest width times height; also sharp's `limitInputPixels` for the decode. */
  readonly maxPixels: number
  /** Largest width and largest height. */
  readonly maxDimension: number
}

/** The bytes of an ASCII string. */
const ASCII = (text: string): number[] => Array.from(Buffer.from(text, 'ascii'))

/** Whether `data` holds `bytes` at `offset`. */
function hasBytes(data: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  return data.byteLength >= offset + bytes.length && bytes.every((byte, index) => data[offset + index] === byte)
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG = [0xff, 0xd8, 0xff]
const GIF87 = ASCII('GIF87a')
const GIF89 = ASCII('GIF89a')
const RIFF = ASCII('RIFF')
const WEBP = ASCII('WEBP')

/**
 * Name the format of an image by its signature, without decoding.
 * @param data - the file's bytes.
 * @returns the format, or undefined when the bytes start with no accepted signature.
 */
export function sniffImageFormat(data: Uint8Array): InputImageFormat | undefined {
  if (hasBytes(data, 0, PNG)) return 'png'
  if (hasBytes(data, 0, JPEG)) return 'jpeg'
  if (hasBytes(data, 0, GIF87) || hasBytes(data, 0, GIF89)) return 'gif'
  if (hasBytes(data, 0, RIFF) && hasBytes(data, 8, WEBP)) return 'webp'
  return undefined
}

/**
 * Check one input image and normalize it to PNG, applying EXIF orientation.
 * @param data - the image bytes.
 * @param shown - how the model named the image (a quoted path or an id); the only name in a refusal.
 * @param limits - pixel and side limits.
 * @returns PNG bytes.
 * @throws StudioError (`invalid`) naming `shown` for a format outside {@link INPUT_IMAGE_FORMATS}, a size above
 *   `limits`, or bytes that do not decode.
 */
export async function decodeInputImage(data: Uint8Array, shown: string, limits: InputImageLimits): Promise<Uint8Array> {
  if (sniffImageFormat(data) === undefined) {
    throw new StudioError(`${shown} is not a PNG, JPEG, WebP or GIF image, the only formats image tools read.`, { reason: 'invalid' })
  }
  const sharp = requireSharp()
  const unreadable = (error: unknown): StudioError => new StudioError(`${shown} is not a readable image.`, { reason: 'invalid', cause: error })
  let size: { width: number; height: number }
  try {
    // The header is parsed without decoding pixels, so the size check below runs before any large allocation.
    size = await sharp(data, { limitInputPixels: false }).metadata()
  } catch (error) {
    throw unreadable(error)
  }
  if (size.width * size.height > limits.maxPixels || Math.max(size.width, size.height) > limits.maxDimension) {
    throw new StudioError(
      `${shown} is ${size.width}x${size.height} pixels; image tools read images of at most ${limits.maxPixels} pixels `
      + `and ${limits.maxDimension} pixels on a side. Use a smaller image.`,
      { reason: 'invalid' },
    )
  }
  try {
    return new Uint8Array(await sharp(data, { limitInputPixels: limits.maxPixels }).rotate().png().toBuffer())
  } catch (error) {
    throw unreadable(error)
  }
}
