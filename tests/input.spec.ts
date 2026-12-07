import { crc32 } from 'node:zlib'
import { beforeAll, describe, expect, it } from 'vitest'
import { INPUT_IMAGE_FORMATS, decodeInputImage, sniffImageFormat } from '../src/input.ts'
import { isPng, pngSize } from '../src/raster.ts'
import { requireSharp } from '../src/sharp.ts'
import { StudioError } from '../src/studio-error.ts'
import { solidPng } from './support.ts'

const LIMITS = { maxPixels: 1_000_000, maxDimension: 4096 }
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>')

let png: Uint8Array
beforeAll(async () => { png = await solidPng(8, 8) })

/** The same image re-encoded by sharp. */
async function encoded(format: 'jpeg' | 'webp' | 'gif' | 'tiff'): Promise<Uint8Array> {
  return new Uint8Array(await requireSharp()(png).toFormat(format).toBuffer())
}

/** A copy of `source` whose IHDR names `width` x `height` pixels, with a valid chunk CRC: a pixel bomb's header. */
function withHeaderSize(source: Uint8Array, width: number, height: number): Uint8Array {
  const bytes = Buffer.from(source)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29)
  return new Uint8Array(bytes)
}

/** The refusal a rejected decode carries. */
async function refusal(promise: Promise<unknown>): Promise<StudioError> {
  const failure = await promise.then(() => undefined, (error: unknown) => error)
  expect(failure).toBeInstanceOf(StudioError)
  return failure as StudioError
}

describe('sniffImageFormat', () => {
  it('names PNG, JPEG, WebP and GIF by their signatures', async () => {
    expect(sniffImageFormat(png)).toBe('png')
    expect(sniffImageFormat(await encoded('jpeg'))).toBe('jpeg')
    expect(sniffImageFormat(await encoded('webp'))).toBe('webp')
    expect(sniffImageFormat(await encoded('gif'))).toBe('gif')
    expect(sniffImageFormat(new TextEncoder().encode('GIF87a....'))).toBe('gif')
    expect(INPUT_IMAGE_FORMATS).toEqual(['png', 'jpeg', 'webp', 'gif'])
  })

  it('names no format for SVG, TIFF, text, a RIFF file that is not WebP, or too few bytes', async () => {
    expect(sniffImageFormat(SVG)).toBeUndefined()
    expect(sniffImageFormat(await encoded('tiff'))).toBeUndefined()
    expect(sniffImageFormat(new TextEncoder().encode('hello'))).toBeUndefined()
    expect(sniffImageFormat(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '))).toBeUndefined()
    expect(sniffImageFormat(new Uint8Array([0x89, 0x50]))).toBeUndefined()
  })
})

describe('decodeInputImage', () => {
  it('normalizes every accepted format to PNG', async () => {
    for (const data of [png, await encoded('jpeg'), await encoded('webp'), await encoded('gif')]) {
      const out = await decodeInputImage(data, '"x"', LIMITS)
      expect(isPng(out)).toBe(true)
      expect(await pngSize(out)).toEqual({ width: 8, height: 8 })
    }
  })

  it('refuses SVG and TIFF by format before decoding them', async () => {
    for (const data of [SVG, await encoded('tiff')]) {
      const error = await refusal(decodeInputImage(data, '"drawing.svg"', LIMITS))
      expect(error.message).toBe('"drawing.svg" is not a PNG, JPEG, WebP or GIF image, the only formats image tools read.')
      expect(error.reason).toBe('invalid')
    }
  })

  it('refuses a header that names more pixels or a longer side than the limits, before decoding', async () => {
    const bomb = withHeaderSize(png, 100_000, 100_000)
    const error = await refusal(decodeInputImage(bomb, '"bomb.png"', LIMITS))
    expect(error.message).toBe('"bomb.png" is 100000x100000 pixels; image tools read images of at most 1000000 pixels and 4096 pixels on a side. Use a smaller image.')
    expect(error.reason).toBe('invalid')
    const tall = await solidPng(4, 20)
    expect((await refusal(decodeInputImage(tall, '"tall.png"', { maxPixels: 1000, maxDimension: 10 }))).message).toContain('is 4x20 pixels')
    expect((await refusal(decodeInputImage(tall, '"tall.png"', { maxPixels: 79, maxDimension: 100 }))).message).toContain('is 4x20 pixels')
    expect(await pngSize(await decodeInputImage(tall, '"tall.png"', { maxPixels: 80, maxDimension: 20 }))).toEqual({ width: 4, height: 20 })
  })

  it('names an image with a valid signature whose header or pixels do not decode', async () => {
    const header = await refusal(decodeInputImage(new Uint8Array([...png.subarray(0, 8), 1, 2, 3]), 'The image sha256:a1b2c3d4', LIMITS))
    expect(header.message).toBe('The image sha256:a1b2c3d4 is not a readable image.')
    expect(header.cause).toBeInstanceOf(Error)
    const truncated = await refusal(decodeInputImage(png.subarray(0, png.byteLength - 20), '"cut.png"', LIMITS))
    expect(truncated.message).toBe('"cut.png" is not a readable image.')
  })
})
