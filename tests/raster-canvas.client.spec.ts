// @vitest-environment jsdom
/** The canvas operations draw the right pixels, encode PNG, and fail with typed codes, against a recording 2D context. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCanvasRaster, RasterError, rasterErrorKey, type RasterErrorCode, type RasterOps } from '../src/client/raster.ts'

type Call = readonly [name: string, ...args: unknown[]]

/** The drawing members the raster code uses; calls are recorded in order. */
type RecordingContext = Pick<
  CanvasRenderingContext2D,
  | 'arc' | 'beginPath' | 'clearRect' | 'drawImage' | 'fill' | 'fillRect' | 'lineTo' | 'moveTo' | 'rotate' | 'stroke' | 'translate'
  | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'lineCap' | 'lineJoin' | 'globalCompositeOperation' | 'imageSmoothingEnabled' | 'imageSmoothingQuality'
>

const calls: Call[] = []
let contextAvailable = true
let encodes = true
let bitmapFailure: Error | undefined
const sizes: Array<{ width: number; height: number }> = []
const bitmaps: Array<{ width: number; height: number; close: ReturnType<typeof vi.fn> }> = []

function recording(): RecordingContext {
  const record = (name: string) => (...args: unknown[]): void => { calls.push([name, ...args]) }
  /** Paint calls also record the style and compositing mode in force when they run. */
  const painting = (name: 'fill' | 'stroke') => (): void => { calls.push([name, context.strokeStyle, context.globalCompositeOperation]) }
  return {
    arc: record('arc'),
    beginPath: record('beginPath'),
    clearRect: record('clearRect'),
    drawImage: record('drawImage'),
    fill: painting('fill'),
    fillRect: record('fillRect'),
    lineTo: record('lineTo'),
    moveTo: record('moveTo'),
    rotate: record('rotate'),
    stroke: painting('stroke'),
    translate: record('translate'),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
  }
}

const urlDescriptors = {
  createObjectURL: Object.getOwnPropertyDescriptor(URL, 'createObjectURL'),
  revokeObjectURL: Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL'),
}

function restoreUrlMember(name: 'createObjectURL' | 'revokeObjectURL'): void {
  const original = urlDescriptors[name]
  if (original === undefined) Reflect.deleteProperty(URL, name)
  else Object.defineProperty(URL, name, original)
}

function fakeUrls(): { created: Blob[]; revoked: string[] } {
  const created: Blob[] = []
  const revoked: string[] = []
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: (blob: Blob) => { created.push(blob); return `blob:test/${created.length}` } })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: (url: string) => { revoked.push(url) } })
  return { created, revoked }
}

let context: RecordingContext
let raster: RasterOps

beforeEach(() => {
  calls.length = 0
  sizes.length = 0
  bitmaps.length = 0
  contextAvailable = true
  encodes = true
  bitmapFailure = undefined
  context = recording()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext(this: HTMLCanvasElement) {
    sizes.push({ width: this.width, height: this.height })
    return contextAvailable ? context as CanvasRenderingContext2D : null
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type) => {
    callback(encodes ? new Blob(['encoded'], type === undefined ? {} : { type }) : null)
  })
  vi.stubGlobal('createImageBitmap', (image: Blob) => {
    if (bitmapFailure !== undefined) return Promise.reject(bitmapFailure)
    const bitmap = { width: image.size, height: 10, close: vi.fn() }
    bitmaps.push(bitmap)
    return Promise.resolve(bitmap)
  })
  raster = createCanvasRaster(document)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  restoreUrlMember('createObjectURL')
  restoreUrlMember('revokeObjectURL')
})

/** An image blob of `width` bytes: the stub decoder reports that as the bitmap width, 10 px high. */
function image(width: number): Blob {
  return new Blob([new Uint8Array(width)])
}

describe('decode and download', () => {
  it('reads the size of the decoded bitmap and releases it', async () => {
    expect(await raster.size(image(40))).toEqual({ width: 40, height: 10 })
    expect(bitmaps[0]!.close).toHaveBeenCalledOnce()
  })

  it('fails with a decode code when the bytes are not an image', async () => {
    bitmapFailure = new DOMException('bad', 'InvalidStateError')
    const failure = await raster.size(image(1)).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RasterError)
    expect(failure).toMatchObject({ code: 'decode', cause: bitmapFailure })
  })

  it('downloads the image bytes', async () => {
    const fetched = vi.fn((_url: string) => Promise.resolve(new Response('png-bytes', { status: 200 })))
    vi.stubGlobal('fetch', fetched)
    const blob = await raster.load('/api/image/1')
    expect(fetched).toHaveBeenCalledWith('/api/image/1')
    expect(await blob.text()).toBe('png-bytes')
  })

  it('fails with a download code on an HTTP error or a network failure', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 404 })))
    await expect(raster.load('/x')).rejects.toMatchObject({ name: 'RasterError', code: 'download', cause: new Error('HTTP 404') })
    const offline = new TypeError('Failed to fetch')
    vi.stubGlobal('fetch', () => Promise.reject(offline))
    await expect(raster.load('/x')).rejects.toMatchObject({ code: 'download', cause: offline })
    const truncated = new TypeError('network error')
    const broken = new Response('x')
    vi.spyOn(broken, 'blob').mockRejectedValue(truncated)
    vi.stubGlobal('fetch', () => Promise.resolve(broken))
    await expect(raster.load('/x')).rejects.toMatchObject({ code: 'download', cause: truncated })
  })
})

describe('crop, rotate and resize', () => {
  it('crops the rectangle onto a canvas of its own size and encodes PNG', async () => {
    const png = await raster.crop(image(40), { x: 4, y: 2, width: 20, height: 6 })
    expect(png.type).toBe('image/png')
    expect(sizes).toEqual([{ width: 20, height: 6 }])
    expect(calls).toEqual([['drawImage', bitmaps[0], 4, 2, 20, 6, 0, 0, 20, 6]])
    expect(bitmaps[0]!.close).toHaveBeenCalledOnce()
  })

  it('turns the image a quarter turn about the new centre and swaps its edges', async () => {
    await raster.rotate(image(40), 'right')
    await raster.rotate(image(40), 'left')
    expect(sizes).toEqual([{ width: 10, height: 40 }, { width: 10, height: 40 }])
    expect(calls).toEqual([
      ['translate', 5, 20], ['rotate', Math.PI / 2], ['drawImage', bitmaps[0], -20, -5],
      ['translate', 5, 20], ['rotate', -Math.PI / 2], ['drawImage', bitmaps[1], -20, -5],
    ])
  })

  it('resizes with smoothing to the requested size', async () => {
    await raster.resize(image(40), { width: 80, height: 20 })
    expect(sizes).toEqual([{ width: 80, height: 20 }])
    expect(context.imageSmoothingEnabled).toBe(true)
    expect(context.imageSmoothingQuality).toBe('high')
    expect(calls).toEqual([['drawImage', bitmaps[0], 0, 0, 80, 20]])
  })

  it('fails with a canvas code, and still releases the bitmap, when the browser gives no 2D context', async () => {
    contextAvailable = false
    await expect(raster.crop(image(40), { x: 0, y: 0, width: 2, height: 2 })).rejects.toMatchObject({ code: 'canvas' })
    expect(bitmaps[0]!.close).toHaveBeenCalledOnce()
  })

  it('fails with an encode code when the canvas cannot be encoded', async () => {
    encodes = false
    await expect(raster.resize(image(40), { width: 16, height: 16 })).rejects.toMatchObject({ code: 'encode' })
  })
})

describe('mask export', () => {
  it('fills black and traces paint white and erase black, as a PNG', async () => {
    const painted = { mode: 'paint', size: 12, points: [{ x: 1, y: 2 }, { x: 5, y: 6 }, { x: 9, y: 9 }] } as const
    const dot = { mode: 'paint', size: 8, points: [{ x: 20, y: 20 }] } as const
    const erased = { mode: 'erase', size: 4, points: [{ x: 5, y: 6 }, { x: 6, y: 6 }] } as const
    const empty = { mode: 'paint', size: 4, points: [] } as const
    const png = await raster.mask([painted, dot, erased, empty], { width: 32, height: 24 })
    expect(png.type).toBe('image/png')
    expect(sizes).toEqual([{ width: 32, height: 24 }])
    expect(calls).toEqual([
      ['fillRect', 0, 0, 32, 24],
      ['beginPath'], ['moveTo', 1, 2], ['lineTo', 5, 6], ['lineTo', 9, 9], ['stroke', '#ffffff', 'source-over'],
      ['beginPath'], ['arc', 20, 20, 4, 0, Math.PI * 2], ['fill', '#ffffff', 'source-over'],
      ['beginPath'], ['moveTo', 5, 6], ['lineTo', 6, 6], ['stroke', '#000000', 'source-over'],
    ])
    expect(context.lineCap).toBe('round')
    expect(context.lineJoin).toBe('round')
  })

  it('fails with a canvas code when there is no 2D context', async () => {
    contextAvailable = false
    await expect(raster.mask([], { width: 8, height: 8 })).rejects.toMatchObject({ code: 'canvas' })
  })
})

describe('brush overlay', () => {
  it('clears the overlay, paints with source-over, erases with destination-out, then restores source-over', () => {
    const canvas = document.createElement('canvas')
    canvas.width = 30
    canvas.height = 20
    raster.paint(canvas, [
      { mode: 'paint', size: 6, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
      { mode: 'erase', size: 6, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
    ])
    expect(calls.filter(([name]) => name === 'clearRect' || name === 'stroke')).toEqual([
      ['clearRect', 0, 0, 30, 20],
      ['stroke', '#ffffff', 'source-over'],
      ['stroke', '#ffffff', 'destination-out'],
    ])
    expect(context.globalCompositeOperation).toBe('source-over')
  })

  it('draws nothing when the browser gives no 2D context', () => {
    contextAvailable = false
    raster.paint(document.createElement('canvas'), [{ mode: 'paint', size: 6, points: [{ x: 1, y: 1 }] }])
    expect(calls).toEqual([])
  })
})

describe('object URLs and error codes', () => {
  it('creates and revokes object URLs for version bytes', () => {
    const { created, revoked } = fakeUrls()
    const blob = new Blob(['png'])
    const url = raster.url(blob)
    raster.revoke(url)
    expect(created).toEqual([blob])
    expect(revoked).toEqual([url])
  })

  it('maps every failure code to its own dictionary key', () => {
    const codes: RasterErrorCode[] = ['download', 'decode', 'canvas', 'encode']
    expect(codes.map(rasterErrorKey)).toEqual(['raster.download', 'raster.decode', 'raster.canvas', 'raster.encode'])
  })
})
