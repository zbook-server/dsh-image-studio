import { beforeAll, describe, expect, it } from 'vitest'
import { requireSharp } from '../src/sharp.ts'
import { StudioError } from '../src/studio-error.ts'
import { checkTransformArguments, parseTransformSteps, transformImage, transformStepsSchema } from '../src/transform.ts'
import type { TransformArguments, TransformLimits, TransformRequest, TransformStep } from '../src/transform.ts'

const never = new AbortController().signal
const invalid = (message: string): StudioError => new StudioError(message, { reason: 'invalid' })
const LIMITS: TransformLimits = { maxInputPixels: 4_000_000, maxOutputEdge: 2048, maxSteps: 10, maxImages: 4, defaultQuality: 85 }

/** Left half red, right half blue, opaque. */
async function halves(width: number, height: number): Promise<Uint8Array> {
  const sharp = requireSharp()
  const half = Math.floor(width / 2)
  const red = await sharp({ create: { width: half, height, channels: 4, background: '#ff0000ff' } }).png().toBuffer()
  return new Uint8Array(await sharp({ create: { width, height, channels: 4, background: '#0000ffff' } })
    .composite([{ input: red, left: 0, top: 0 }]).png().toBuffer())
}

/** An opaque gray PNG. */
async function solid(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(await requireSharp()({ create: { width, height, channels: 3, background: '#808080' } }).png().toBuffer())
}

async function pixel(data: Uint8Array, x: number, y: number): Promise<number[]> {
  const { data: raw, info } = await requireSharp()(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const at = (y * info.width + x) * 4
  return [...raw.subarray(at, at + 4)]
}

async function meta(data: Uint8Array) {
  const { width, height, format, hasAlpha } = await requireSharp()(data).metadata()
  return { width, height, format, hasAlpha }
}

function request(image: Uint8Array, steps: TransformStep[], overrides: Partial<TransformRequest> = {}): TransformRequest {
  return { image, steps, others: [], format: 'png', quality: undefined, ...overrides }
}

let wide: Uint8Array
let square: Uint8Array

beforeAll(async () => {
  wide = await halves(200, 100)
  square = await halves(100, 100)
})

describe('transformImage', () => {
  it('resizes inside the given width, keeping the aspect ratio', async () => {
    const result = await transformImage(request(wide, [{ op: 'resize', width: 80 }]), LIMITS, never)
    expect(result).toMatchObject({ width: 80, height: 40, format: 'png', mediaType: 'image/png' })
    expect(await meta(result.data)).toMatchObject({ width: 80, height: 40, format: 'png' })
  })

  it('resizes to exact dimensions with fill', async () => {
    const result = await transformImage(request(wide, [{ op: 'resize', width: 50, height: 50, fit: 'fill' }]), LIMITS, never)
    expect([result.width, result.height]).toEqual([50, 50])
  })

  it('crops a region', async () => {
    const result = await transformImage(request(wide, [{ op: 'crop', left: 100, top: 0, width: 100, height: 100 }]), LIMITS, never)
    expect([result.width, result.height]).toEqual([100, 100])
    expect(await pixel(result.data, 10, 10)).toEqual([0, 0, 255, 255])
  })

  it('refuses a crop outside the image', async () => {
    const refusal = await transformImage(request(wide, [{ op: 'crop', left: 150, top: 0, width: 100, height: 100 }]), LIMITS, never)
      .then(() => undefined, (error: unknown) => error)
    expect(refusal).toEqual(invalid('Step 1 (crop): the region 100×100 at 150,0 lies outside the 200×100 image.'))
    expect(refusal).toMatchObject({ reason: 'invalid' })
    await expect(transformImage(request(wide, [{ op: 'crop', left: 0, top: 50, width: 100, height: 100 }]), LIMITS, never)).rejects.toThrow(
      invalid('Step 1 (crop): the region 100×100 at 0,50 lies outside the 200×100 image.'),
    )
  })

  it('rotates by quarter turns and applies steps in order', async () => {
    const rotated = await transformImage(request(wide, [{ op: 'rotate', degrees: 90 }]), LIMITS, never)
    expect([rotated.width, rotated.height]).toEqual([100, 200])
    expect(await pixel(rotated.data, 50, 10)).toEqual([255, 0, 0, 255])
    const rotateThenCrop = await transformImage(request(wide, [{ op: 'rotate', degrees: 90 }, { op: 'crop', left: 0, top: 0, width: 100, height: 50 }]), LIMITS, never)
    expect([rotateThenCrop.width, rotateThenCrop.height]).toEqual([100, 50])
  })

  it('flips horizontally (mirror) and vertically', async () => {
    const mirrored = await transformImage(request(wide, [{ op: 'flip', direction: 'horizontal' }]), LIMITS, never)
    expect(await pixel(mirrored.data, 10, 10)).toEqual([0, 0, 255, 255])
    const upsideDown = await transformImage(request(wide, [{ op: 'flip', direction: 'vertical' }]), LIMITS, never)
    expect(await pixel(upsideDown.data, 10, 10)).toEqual([255, 0, 0, 255])
  })

  it('makes the image gray and changes brightness and contrast', async () => {
    const gray = await transformImage(request(wide, [{ op: 'grayscale' }]), LIMITS, never)
    const [r, g, b] = await pixel(gray.data, 10, 10)
    expect(r).toBe(g)
    expect(g).toBe(b)
    const darker = await transformImage(request(wide, [{ op: 'brightness', factor: 0.5 }]), LIMITS, never)
    expect((await pixel(darker.data, 10, 10))[0]).toBeLessThan(200)
    const flat = await transformImage(request(wide, [{ op: 'contrast', factor: 0 }]), LIMITS, never)
    expect(await pixel(flat.data, 10, 10)).toEqual([128, 128, 128, 255])
  })

  it('blurs the edge between the halves and keeps the size', async () => {
    const blurred = await transformImage(request(wide, [{ op: 'blur', sigma: 5 }]), LIMITS, never)
    expect([blurred.width, blurred.height]).toEqual([200, 100])
    const [r, , b] = await pixel(blurred.data, 99, 50)
    expect(r).toBeGreaterThan(0)
    expect(b).toBeGreaterThan(0)
  })

  it('combines images side by side, scaled to the first image\'s height, with a gap', async () => {
    const result = await transformImage(request(wide, [{ op: 'combine', direction: 'horizontal', gap: 10 }], { others: [square] }), LIMITS, never)
    expect([result.width, result.height]).toEqual([310, 100])
    expect((await pixel(result.data, 205, 50))[3]).toBe(0)
  })

  it('combines images vertically, scaled to the first image\'s width', async () => {
    const result = await transformImage(request(wide, [{ op: 'combine', direction: 'vertical' }], { others: [square] }), LIMITS, never)
    expect([result.width, result.height]).toEqual([200, 300])
  })

  it('needs extra images for combine, and a combine step for extra images', async () => {
    await expect(transformImage(request(wide, [{ op: 'combine', direction: 'horizontal' }]), LIMITS, never)).rejects.toThrow(
      invalid('Step 1 (combine): give the other images to combine with.'),
    )
    await expect(transformImage(request(wide, [{ op: 'grayscale' }], { others: [square] }), LIMITS, never)).rejects.toThrow(
      invalid('The other images are used only by a combine step; add one or leave them out.'),
    )
  })

  it('refuses a step whose result is above the edge limit', async () => {
    const steps: TransformStep[] = [{ op: 'resize', width: 2048, height: 1024, fit: 'fill' }, { op: 'combine', direction: 'horizontal' }]
    await expect(transformImage(request(wide, steps, { others: [square] }), LIMITS, never)).rejects.toThrow(
      invalid('Step 2 (combine): the result would be 3072×1024; the longest allowed edge is 2048 px.'),
    )
    const tall: TransformLimits = { ...LIMITS, maxOutputEdge: 150 }
    await expect(transformImage(request(wide, [{ op: 'rotate', degrees: 90 }]), tall, never)).rejects.toThrow(
      invalid('Step 1 (rotate): the result would be 100×200; the longest allowed edge is 150 px.'),
    )
    await expect(transformImage(request(wide, [{ op: 'resize', width: 151 }]), tall, never)).rejects.toThrow(
      invalid('Step 1 (resize): the result would be 151×76; the longest allowed edge is 150 px.'),
    )
  })

  it('refuses a step whose result has more pixels than an input may have', async () => {
    const small: TransformLimits = { ...LIMITS, maxInputPixels: 25_000 }
    await expect(transformImage(request(wide, [{ op: 'combine', direction: 'vertical' }], { others: [square] }), small, never)).rejects.toThrow(
      invalid('Step 1 (combine): the result would be 200×300, more than 25000 pixels.'),
    )
  })

  it('refuses an intermediate above the pixel limit at its own step, even when a later step shrinks it', async () => {
    const small: TransformLimits = { ...LIMITS, maxInputPixels: 25_000 }
    await expect(transformImage(request(wide, [{ op: 'resize', width: 400 }, { op: 'resize', width: 100 }]), small, never)).rejects.toThrow(
      invalid('Step 1 (resize): the result would be 400×200, more than 25000 pixels.'),
    )
  })

  it('refuses a one-side resize of a thin strip from its computed size, before sharp allocates it', async () => {
    const strip = await solid(8000, 1)
    await expect(transformImage(request(strip, [{ op: 'resize', height: 1000 }]), LIMITS, never)).rejects.toThrow(
      invalid('Step 1 (resize): the result would be 8000000×1000; the longest allowed edge is 2048 px.'),
    )
  })

  it('refuses a combine from its computed canvas before decoding or scaling the other images', async () => {
    // The strip's header is intact but its pixels are cut off, so decoding it would fail with a different text.
    const strip = await solid(8000, 1)
    const cut = strip.subarray(0, strip.byteLength - 20)
    await expect(transformImage(request(wide, [{ op: 'combine', direction: 'horizontal' }], { others: [cut] }), LIMITS, never)).rejects.toThrow(
      invalid('Step 1 (combine): the result would be 800200×100; the longest allowed edge is 2048 px.'),
    )
    await expect(transformImage(request(wide, [{ op: 'combine', direction: 'vertical' }], { others: [cut] }), LIMITS, never)).rejects.toThrow(
      invalid('Other image 1 could not be read: it is not a PNG, JPEG, WebP or GIF image, or it has more than 4000000 pixels.'),
    )
  })

  it('reads the other images\' headers before the first step', async () => {
    const huge = await solid(3000, 2000)
    const broken = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    for (const other of [huge, broken]) {
      await expect(transformImage(request(wide, [{ op: 'crop', left: 0, top: 0, width: 300, height: 1 }, { op: 'combine', direction: 'vertical' }], { others: [other] }), LIMITS, never))
        .rejects.toThrow(invalid('Other image 1 could not be read: it is not a PNG, JPEG, WebP or GIF image, or it has more than 4000000 pixels.'))
    }
  })

  it('computes every resize fit as sharp produces it', async () => {
    const cases: [TransformStep, number[]][] = [
      [{ op: 'resize', width: 50, height: 50 }, [50, 25]],
      [{ op: 'resize', width: 100, height: 10 }, [20, 10]],
      [{ op: 'resize', width: 50, fit: 'fill' }, [50, 100]],
      [{ op: 'resize', height: 50, fit: 'fill' }, [200, 50]],
      [{ op: 'resize', width: 30, height: 60, fit: 'cover' }, [30, 60]],
      [{ op: 'resize', width: 50, fit: 'cover' }, [50, 25]],
      [{ op: 'rotate', degrees: 180 }, [200, 100]],
    ]
    for (const [step, size] of cases) {
      const result = await transformImage(request(wide, [step]), LIMITS, never)
      expect([result.width, result.height]).toEqual(size)
      expect(await meta(result.data)).toMatchObject({ width: size[0], height: size[1] })
    }
  })

  it('scales a one-sided cover like inside instead of centre-cropping its rounded size', async () => {
    // 300x100 to width 5 rounds the height to 2: 5x2 is narrower than 3:1, so a cover there would crop a column.
    const source = await halves(300, 100)
    const covered = await transformImage(request(source, [{ op: 'resize', width: 5, fit: 'cover' }]), LIMITS, never)
    const inside = await transformImage(request(source, [{ op: 'resize', width: 5 }]), LIMITS, never)
    expect([covered.width, covered.height]).toEqual([5, 2])
    expect(Buffer.from(covered.data).equals(Buffer.from(inside.data))).toBe(true)
  })

  it('keeps a combined strip at least one pixel thick', async () => {
    const result = await transformImage(request(wide, [{ op: 'combine', direction: 'vertical' }], { others: [await solid(8000, 1)] }), LIMITS, never)
    expect([result.width, result.height]).toEqual([200, 101])
  })

  it('refuses an input above the pixel limit and bytes that are not an image', async () => {
    const huge = new Uint8Array(await requireSharp()({ create: { width: 3000, height: 2000, channels: 3, background: '#808080' } }).png().toBuffer())
    await expect(transformImage(request(huge, [{ op: 'grayscale' }]), LIMITS, never)).rejects.toThrow(
      invalid('The image could not be read: it is not a PNG, JPEG, WebP or GIF image, or it has more than 4000000 pixels.'),
    )
    await expect(transformImage(request(new Uint8Array([1, 2, 3]), [{ op: 'grayscale' }]), LIMITS, never)).rejects.toThrow(StudioError)
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>')
    await expect(transformImage(request(wide, [{ op: 'combine', direction: 'horizontal' }], { others: [square, svg] }), LIMITS, never)).rejects.toThrow(
      invalid('Other image 2 could not be read: it is not a PNG, JPEG, WebP or GIF image, or it has more than 4000000 pixels.'),
    )
  })

  it('encodes JPEG with the quality and a white background, WebP, and PNG by default', async () => {
    const transparent = new Uint8Array(await requireSharp()({ create: { width: 20, height: 20, channels: 4, background: '#00000000' } }).png().toBuffer())
    const jpeg = await transformImage(request(transparent, [], { format: 'jpeg', quality: 60 }), LIMITS, never)
    expect(jpeg.mediaType).toBe('image/jpeg')
    expect(await meta(jpeg.data)).toMatchObject({ format: 'jpeg', hasAlpha: false })
    const [r] = await pixel(jpeg.data, 5, 5)
    expect(r).toBeGreaterThan(240)
    const webp = await transformImage(request(transparent, [], { format: 'webp' }), LIMITS, never)
    expect(webp.mediaType).toBe('image/webp')
    expect(await meta(webp.data)).toMatchObject({ format: 'webp' })
    await expect(transformImage(request(transparent, [], { format: 'png', quality: 60 }), LIMITS, never)).rejects.toThrow(
      invalid('quality applies to jpeg and webp only.'),
    )
  })

  it('uses the default quality when none is given', async () => {
    const jpeg = await transformImage(request(wide, [], { format: 'jpeg' }), LIMITS, never)
    const low = await transformImage(request(wide, [], { format: 'jpeg' }), { ...LIMITS, defaultQuality: 5 }, never)
    expect(low.data.byteLength).toBeLessThan(jpeg.data.byteLength)
  })

  it('applies the EXIF orientation of a photo first', async () => {
    const turned = new Uint8Array(await requireSharp()({ create: { width: 40, height: 20, channels: 3, background: '#ff0000' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer())
    const result = await transformImage(request(turned, []), LIMITS, never)
    expect([result.width, result.height]).toEqual([20, 40])
  })

  it('stops at an aborted signal before the next step', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(transformImage(request(wide, [{ op: 'grayscale' }]), LIMITS, controller.signal)).rejects.toThrow('cancelled')
  })
})

describe('checkTransformArguments', () => {
  const steps: TransformStep[] = [{ op: 'combine', direction: 'horizontal' }]

  /** What the check throws for `args`, or undefined when it accepts them. */
  function refusal(args: TransformArguments): unknown {
    try {
      checkTransformArguments(args, LIMITS)
    } catch (error) {
      return error
    }
    return undefined
  }

  it('refuses more images than allowed, a quality outside 1 to 100, and quality for PNG', () => {
    expect(refusal({ imageCount: 5, steps, format: 'png', quality: undefined }))
      .toEqual(invalid('Give at most 4 images in total: the image and up to 3 to combine with.'))
    expect(refusal({ imageCount: 4, steps, format: 'png', quality: undefined })).toBeUndefined()
    for (const quality of [0, 101, 50.5]) {
      expect(refusal({ imageCount: 2, steps, format: 'jpeg', quality })).toEqual(invalid('quality must be an integer from 1 to 100.'))
    }
    expect(refusal({ imageCount: 2, steps, format: 'webp', quality: 100 })).toBeUndefined()
  })

  it('names the combine step that has no other images', () => {
    const later: TransformStep[] = [{ op: 'grayscale' }, { op: 'combine', direction: 'vertical' }]
    expect(refusal({ imageCount: 1, steps: later, format: 'png', quality: undefined }))
      .toEqual(invalid('Step 2 (combine): give the other images to combine with.'))
  })
})

describe('transformStepsSchema', () => {
  const schema = transformStepsSchema(LIMITS)

  it('accepts every op and refuses unknown ops, empty or too many steps, and two combines', () => {
    expect(schema.safeParse([{ op: 'resize', width: 10 }, { op: 'blur', sigma: 1 }]).success).toBe(true)
    expect(schema.safeParse([{ op: 'sharpen' }]).success).toBe(false)
    expect(schema.safeParse([]).success).toBe(false)
    expect(schema.safeParse(Array.from({ length: 11 }, () => ({ op: 'grayscale' }))).success).toBe(false)
    expect(schema.safeParse([{ op: 'combine', direction: 'horizontal' }, { op: 'combine', direction: 'vertical' }]).success).toBe(false)
  })

  it('bounds the numbers', () => {
    expect(schema.safeParse([{ op: 'resize' }]).success).toBe(false)
    expect(schema.safeParse([{ op: 'resize', width: 2049 }]).success).toBe(false)
    expect(schema.safeParse([{ op: 'rotate', degrees: 45 }]).success).toBe(false)
    expect(schema.safeParse([{ op: 'brightness', factor: 3.5 }]).success).toBe(false)
    expect(schema.safeParse([{ op: 'blur', sigma: 0.1 }]).success).toBe(false)
    expect(schema.safeParse([{ op: 'combine', direction: 'horizontal', gap: 65 }]).success).toBe(false)
  })

  it('refuses a field the step does not have', () => {
    expect(schema.safeParse([{ op: 'grayscale', factor: 1 }]).success).toBe(false)
  })
})

describe('parseTransformSteps', () => {
  it('returns the steps when they are valid', () => {
    expect(parseTransformSteps([{ op: 'rotate', degrees: 180 }], LIMITS)).toEqual([{ op: 'rotate', degrees: 180 }])
  })

  it('names the step, its op and the field of each problem', () => {
    const refusal = (() => {
      try {
        parseTransformSteps([{ op: 'grayscale' }, { op: 'blur', sigma: 0.1 }, { op: 'resize' }], LIMITS)
      } catch (error) {
        return error
      }
      return undefined
    })()
    expect(refusal).toEqual(invalid(
      'Step 2 (blur), sigma: Too small: expected number to be >=0.3. Step 3 (resize): resize needs width, height or both.',
    ))
    expect(refusal).toMatchObject({ reason: 'invalid' })
  })

  it('names a problem of the whole list, and a step that is not an object', () => {
    expect(() => parseTransformSteps([], LIMITS)).toThrow(invalid('steps: Too small: expected array to have >=1 items.'))
    expect(() => parseTransformSteps('rotate', LIMITS)).toThrow(invalid('steps: Invalid input: expected array, received string.'))
    expect(() => parseTransformSteps([7], LIMITS)).toThrow(invalid('Step 1: Invalid input: expected object, received number.'))
    expect(() => parseTransformSteps([{ op: 'combine', direction: 'horizontal' }, { op: 'combine', direction: 'vertical' }], LIMITS))
      .toThrow(invalid('steps: at most one combine step.'))
  })
})
