/**
 * Local raster work of the editor, done in the browser on a canvas with no
 * model call: decode, crop, quarter-turn rotation, resize, the PNG mask
 * export (white = repaint, black = keep, sd-server's polarity), and the brush
 * overlay. Coordinates are image pixels. The geometry helpers are pure;
 * `createCanvasRaster` binds the canvas work to a document and reports every
 * failure as a {@link RasterError} whose code the editor maps to dictionary
 * copy through {@link rasterErrorKey}.
 */

import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from './locales.ts'

/** Width and height in pixels. */
export interface PixelSize {
  readonly width: number
  readonly height: number
}

/** A point in image pixels. */
export interface PixelPoint {
  readonly x: number
  readonly y: number
}

/** An axis-aligned rectangle in image pixels. */
export interface PixelRect extends PixelPoint, PixelSize {}

/** Quarter-turn direction. */
export type RotateDirection = 'left' | 'right'

/** One brush or eraser drag: a round line of `size` px through `points`. */
export interface MaskStroke {
  readonly mode: 'paint' | 'erase'
  readonly size: number
  readonly points: readonly PixelPoint[]
}

/**
 * Why a raster operation failed: the image could not be downloaded, the bytes
 * are not a decodable image, the browser gave no 2D canvas, or the canvas
 * could not be encoded as PNG.
 */
export type RasterErrorCode = 'download' | 'decode' | 'canvas' | 'encode'

/** Dictionary key of the text for each {@link RasterErrorCode}. */
export type RasterErrorKey = 'raster.download' | 'raster.decode' | 'raster.canvas' | 'raster.encode'

/** A raster operation failure; `code` selects the user-facing text, `cause` keeps the platform error. */
export class RasterError extends Error {
  /**
   * @param code - what failed.
   * @param cause - the platform error or response behind it, when there is one.
   */
  constructor(readonly code: RasterErrorCode, cause?: unknown) {
    super(`Raster operation failed: ${code}`, { cause })
    this.name = 'RasterError'
  }
}

/**
 * The dictionary key of a raster failure's text.
 * @param code - a raster failure code.
 * @returns the `localImageStudio` key of its text.
 */
export function rasterErrorKey(code: RasterErrorCode): RasterErrorKey {
  switch (code) {
    case 'download':
      return 'raster.download'
    case 'decode':
      return 'raster.decode'
    case 'canvas':
      return 'raster.canvas'
    case 'encode':
      return 'raster.encode'
    /* v8 ignore next 2 -- closed union: RasterErrorCode is exhausted above */
    default:
      return assertNever(code, 'raster error code')
  }
}

/** Canvas operations and object URLs the editor uses; faked in component suites. */
export interface RasterOps {
  /**
   * @param url - a session-authorized image URL from the chat's image loader.
   * @returns the image bytes; rejects with a `download` {@link RasterError}.
   */
  load(url: string): Promise<Blob>
  /**
   * @param image - encoded image.
   * @returns its pixel size; rejects with a `decode` {@link RasterError}.
   */
  size(image: Blob): Promise<PixelSize>
  /**
   * @param image - encoded image.
   * @param rect - the part to keep; it must come from {@link normalizeRect} for this image's current size,
   * because a stale rectangle (for example one kept across a rotation) leaves transparent padding.
   * @returns the cropped PNG; rejects with a {@link RasterError}.
   */
  crop(image: Blob, rect: PixelRect): Promise<Blob>
  /**
   * @param image - encoded image.
   * @param direction - quarter turn to the left or right.
   * @returns the rotated PNG; rejects with a {@link RasterError}.
   */
  rotate(image: Blob, direction: RotateDirection): Promise<Blob>
  /**
   * @param image - encoded image.
   * @param size - target size.
   * @returns the resized PNG; rejects with a {@link RasterError}.
   */
  resize(image: Blob, size: PixelSize): Promise<Blob>
  /**
   * @param strokes - brush and eraser strokes in order.
   * @param size - the image size.
   * @returns a PNG mask: white where painted (repaint), black elsewhere (keep); rejects with a {@link RasterError}.
   */
  mask(strokes: readonly MaskStroke[], size: PixelSize): Promise<Blob>
  /**
   * Draw the strokes onto the transparent overlay canvas; erasing clears.
   * Draws nothing when the browser gives no 2D context, so the overlay is only
   * a missing preview; `mask` still fails with a `canvas` {@link RasterError}.
   * @param canvas - overlay sized to the image.
   * @param strokes - strokes in order.
   */
  paint(canvas: HTMLCanvasElement, strokes: readonly MaskStroke[]): void
  /**
   * @param image - bytes to display.
   * @returns an object URL for them.
   */
  url(image: Blob): string
  /**
   * @param url - an URL returned by `url`.
   */
  revoke(url: string): void
}

/** Smallest edge the resize form accepts. */
export const MIN_EDGE = 16
/** Largest edge the resize form accepts (the ×2 of the Host's 2048 px upscale limit). */
export const MAX_EDGE = 4096

/** sd-server mask polarity (Facts table): white is regenerated, black is kept. */
const MASK_REPAINT = '#ffffff'
const MASK_KEEP = '#000000'

function clampPoint(point: PixelPoint, size: PixelSize): PixelPoint {
  return { x: Math.min(Math.max(point.x, 0), size.width), y: Math.min(Math.max(point.y, 0), size.height) }
}

/**
 * Map a pointer position to image pixels.
 * @param pointer - client coordinates.
 * @param box - the element's on-screen box (`getBoundingClientRect()`); an empty box maps 1:1.
 * @param size - the image size.
 * @returns the clamped image point.
 */
export function toImagePoint(
  pointer: { readonly clientX: number; readonly clientY: number },
  box: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  size: PixelSize,
): PixelPoint {
  const scaleX = box.width > 0 ? size.width / box.width : 1
  const scaleY = box.height > 0 ? size.height / box.height : 1
  return clampPoint({ x: (pointer.clientX - box.left) * scaleX, y: (pointer.clientY - box.top) * scaleY }, size)
}

/** What a crop drag holds: the whole frame, or one of its edges or corners by compass direction. */
export type CropGrip = 'move' | 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high)
}

/**
 * The crop frame after a drag of its body, an edge or a corner. A moved frame
 * keeps its size and stays inside the image; a dragged edge stops at the
 * image border and one pixel before the opposite edge.
 * @param start - the frame when the drag began, in whole image pixels.
 * @param grip - what the drag holds.
 * @param delta - pointer travel since the drag began, in image pixels.
 * @param size - the image size.
 * @returns the frame in whole image pixels, at least one pixel wide and high.
 */
export function dragRect(start: PixelRect, grip: CropGrip, delta: PixelPoint, size: PixelSize): PixelRect {
  if (grip === 'move') {
    return {
      x: Math.round(clamp(start.x + delta.x, 0, size.width - start.width)),
      y: Math.round(clamp(start.y + delta.y, 0, size.height - start.height)),
      width: start.width,
      height: start.height,
    }
  }
  let left = start.x
  let top = start.y
  let right = start.x + start.width
  let bottom = start.y + start.height
  if (grip.includes('w')) left = Math.round(clamp(left + delta.x, 0, right - 1))
  if (grip.includes('e')) right = Math.round(clamp(right + delta.x, left + 1, size.width))
  if (grip.includes('n')) top = Math.round(clamp(top + delta.y, 0, bottom - 1))
  if (grip.includes('s')) bottom = Math.round(clamp(bottom + delta.y, top + 1, size.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/**
 * The size of an image after a quarter turn.
 * @param size - size before a quarter turn.
 * @returns the size after it.
 */
export function rotatedSize(size: PixelSize): PixelSize {
  return { width: size.height, height: size.width }
}

/**
 * Keep the aspect ratio while one edge changes.
 * @param size - current size.
 * @param edge - the edge the user typed.
 * @param value - its new length.
 * @returns the new size, rounded to whole pixels; the other edge is at least 1.
 */
export function aspectResize(size: PixelSize, edge: 'width' | 'height', value: number): PixelSize {
  if (edge === 'width') return { width: Math.round(value), height: Math.max(1, Math.round((value * size.height) / size.width)) }
  return { width: Math.max(1, Math.round((value * size.width) / size.height)), height: Math.round(value) }
}

/**
 * Whether the resize form accepts an edge length.
 * @param value - a typed edge length.
 * @returns whether it is a whole number from {@link MIN_EDGE} to {@link MAX_EDGE}.
 */
export function validEdge(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_EDGE && value <= MAX_EDGE
}

/**
 * Whether the strokes paint any area.
 * @param strokes - the mask strokes.
 * @returns whether any brush stroke exists, so a repaint has an area.
 */
export function hasPaint(strokes: readonly MaskStroke[]): boolean {
  return strokes.some(stroke => stroke.mode === 'paint' && stroke.points.length > 0)
}

function trace(context: CanvasRenderingContext2D, stroke: MaskStroke, color: string): void {
  const [first, ...rest] = stroke.points
  if (first === undefined) return
  context.strokeStyle = color
  context.fillStyle = color
  context.lineWidth = stroke.size
  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.beginPath()
  if (rest.length === 0) {
    context.arc(first.x, first.y, stroke.size / 2, 0, Math.PI * 2)
    context.fill()
    return
  }
  context.moveTo(first.x, first.y)
  for (const point of rest) context.lineTo(point.x, point.y)
  context.stroke()
}

/**
 * Bind the raster operations to one document's canvases.
 * @param doc - document that creates the canvases.
 * @returns the operations.
 */
export function createCanvasRaster(doc: Document): RasterOps {
  const canvasOf = (size: PixelSize): HTMLCanvasElement => {
    const canvas = doc.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    return canvas
  }
  const draw = (canvas: HTMLCanvasElement): CanvasRenderingContext2D => {
    const context = canvas.getContext('2d')
    if (context === null) throw new RasterError('canvas')
    return context
  }
  const encode = (canvas: HTMLCanvasElement): Promise<Blob> => new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new RasterError('encode'))
      else resolve(blob)
    }, 'image/png')
  })
  const decode = async (image: Blob): Promise<ImageBitmap> => {
    try {
      return await createImageBitmap(image)
    } catch (cause) {
      throw new RasterError('decode', cause)
    }
  }
  const fetchImage = async (url: string): Promise<Response> => {
    try {
      return await fetch(url)
    } catch (cause) {
      throw new RasterError('download', cause)
    }
  }
  const readBody = async (response: Response): Promise<Blob> => {
    try {
      return await response.blob()
    } catch (cause) {
      throw new RasterError('download', cause)
    }
  }
  const withBitmap = async <T>(image: Blob, use: (bitmap: ImageBitmap) => Promise<T>): Promise<T> => {
    const bitmap = await decode(image)
    try {
      return await use(bitmap)
    } finally {
      bitmap.close()
    }
  }
  return {
    load: async (url) => {
      const response = await fetchImage(url)
      if (!response.ok) throw new RasterError('download', new Error(`HTTP ${response.status}`))
      return await readBody(response)
    },
    size: image => withBitmap(image, bitmap => Promise.resolve({ width: bitmap.width, height: bitmap.height })),
    crop: (image, rect) => withBitmap(image, (bitmap) => {
      const canvas = canvasOf(rect)
      draw(canvas).drawImage(bitmap, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height)
      return encode(canvas)
    }),
    rotate: (image, direction) => withBitmap(image, (bitmap) => {
      const canvas = canvasOf(rotatedSize(bitmap))
      const context = draw(canvas)
      context.translate(canvas.width / 2, canvas.height / 2)
      context.rotate(direction === 'right' ? Math.PI / 2 : -Math.PI / 2)
      context.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2)
      return encode(canvas)
    }),
    resize: (image, size) => withBitmap(image, (bitmap) => {
      const canvas = canvasOf(size)
      const context = draw(canvas)
      context.imageSmoothingEnabled = true
      context.imageSmoothingQuality = 'high'
      context.drawImage(bitmap, 0, 0, size.width, size.height)
      return encode(canvas)
    }),
    mask: async (strokes, size) => {
      const canvas = canvasOf(size)
      const context = draw(canvas)
      context.fillStyle = MASK_KEEP
      context.fillRect(0, 0, size.width, size.height)
      for (const stroke of strokes) trace(context, stroke, stroke.mode === 'paint' ? MASK_REPAINT : MASK_KEEP)
      return await encode(canvas)
    },
    paint: (canvas, strokes) => {
      const context = canvas.getContext('2d')
      if (context === null) return
      context.clearRect(0, 0, canvas.width, canvas.height)
      for (const stroke of strokes) {
        context.globalCompositeOperation = stroke.mode === 'paint' ? 'source-over' : 'destination-out'
        trace(context, stroke, MASK_REPAINT)
      }
      context.globalCompositeOperation = 'source-over'
    },
    url: image => URL.createObjectURL(image),
    revoke: (url) => { URL.revokeObjectURL(url) },
  }
}
