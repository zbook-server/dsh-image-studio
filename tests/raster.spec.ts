import { describe, expect, it } from 'vitest'
import { decodeBase64Image, encodeBase64, fitSize, isPng, pngSize, resizePng, toPng } from '../src/raster.ts'
import { requireSharp } from '../src/sharp.ts'
import { solidPng } from './support.ts'

describe('raster helpers', () => {
  it('recognizes PNG bytes by signature', async () => {
    expect(isPng(await solidPng(8, 8))).toBe(true)
    expect(isPng(new TextEncoder().encode('GIF89a'))).toBe(false)
  })

  it('converts a JPEG to PNG and reads its size', async () => {
    const jpeg = new Uint8Array(await requireSharp()({ create: { width: 40, height: 30, channels: 3, background: '#336699' } }).jpeg().toBuffer())
    const png = await toPng(jpeg)
    expect(isPng(png)).toBe(true)
    expect(await pngSize(png)).toEqual({ width: 40, height: 30 })
  })

  it('resizes to an exact size', async () => {
    expect(await pngSize(await resizePng(await solidPng(64, 64), { width: 300, height: 200 }))).toEqual({ width: 300, height: 200 })
  })

  it('fits sizes under a long edge on a multiple of 16 and never enlarges', () => {
    expect(fitSize({ width: 1024, height: 1024 }, 768, 16)).toEqual({ width: 768, height: 768 })
    expect(fitSize({ width: 4000, height: 3000 }, 1024, 16)).toEqual({ width: 1024, height: 768 })
    expect(fitSize({ width: 1024, height: 576 }, 768, 16)).toEqual({ width: 768, height: 432 })
    expect(fitSize({ width: 500, height: 300 }, 1024, 16)).toEqual({ width: 496, height: 288 })
  })

  it('decodes base64 with or without a data URL prefix and rejects garbage by name', async () => {
    const png = await solidPng(8, 8)
    expect(await pngSize(await decodeBase64Image(encodeBase64(png), 'image'))).toEqual({ width: 8, height: 8 })
    expect(await pngSize(await decodeBase64Image(`data:image/png;base64,${encodeBase64(png)}`, 'image'))).toEqual({ width: 8, height: 8 })
    await expect(decodeBase64Image(encodeBase64(new TextEncoder().encode('not an image')), 'mask')).rejects.toThrow('mask is not a readable image')
    await expect(decodeBase64Image('', 'image')).rejects.toThrow('image is empty')
  })
})
