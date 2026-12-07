/**
 * Model-free image transforms on the CPU with sharp: resize, crop, rotate,
 * flip, grayscale, brightness, contrast, blur and combining images side by
 * side, then encoding as PNG, JPEG or WebP. Each step runs on a decoded RGBA
 * copy of the previous result, so steps apply in the order given. No GPU
 * lease and no progress. Imports no Cordis, Session, tool or Workspace API:
 * the website tool `image_transform` and the planned PC image service both
 * call it, with the same step schema. Every refusal is a `StudioError` with
 * reason `invalid` and model-safe text.
 * @module dsh-image-studio/transform
 */

import type { Matrix4x4, Sharp } from 'sharp'
import { z } from 'zod'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { sniffImageFormat } from './input.ts'
import type { Size } from './raster.ts'
import { requireSharp } from './sharp.ts'
import { StudioError } from './studio-error.ts'

/** Output encodings. */
export type TransformFormat = 'png' | 'jpeg' | 'webp'

/** Bounds of one transform; every value comes from Config. */
export interface TransformLimits {
  /** Largest input, in pixels (sharp `limitInputPixels`), checked for every image; also the largest result of every step. */
  readonly maxInputPixels: number
  /** Longest edge allowed after every step. */
  readonly maxOutputEdge: number
  /** Most steps in one call. */
  readonly maxSteps: number
  /** Most images in one call, the first image included. */
  readonly maxImages: number
  /** JPEG and WebP quality when the caller gives none. */
  readonly defaultQuality: number
}

/** Widest gap between combined images, in pixels. */
const MAX_GAP = 64

/** Rec. 601 luma into each colour band; alpha keeps its value (sharp's `grayscale` drops the alpha band). */
const GRAYSCALE: Matrix4x4 = [
  [0.299, 0.587, 0.114, 0],
  [0.299, 0.587, 0.114, 0],
  [0.299, 0.587, 0.114, 0],
  [0, 0, 0, 1],
]

/** The one definition of a step; {@link transformStepsSchema} exports it with its type named. */
function stepsSchemaOf(limits: TransformLimits) {
  const edge = z.int().min(1).max(limits.maxOutputEdge)
  const offset = z.int().min(0)
  const factor = z.number().min(0).max(3)
  const step = z.discriminatedUnion('op', [
    z.strictObject({
      op: z.literal('resize'),
      width: edge.optional().describe('Target width in pixels.'),
      height: edge.optional().describe('Target height in pixels.'),
      fit: z.enum(['inside', 'cover', 'fill']).optional()
        .describe('inside (default): fit within width and height keeping the aspect ratio; cover: fill both and crop the rest; fill: stretch to exactly width × height.'),
    }).refine(value => value.width !== undefined || value.height !== undefined, 'resize needs width, height or both'),
    z.strictObject({ op: z.literal('crop'), left: offset, top: offset, width: edge, height: edge })
      .describe('Keep the region width × height whose top-left corner is at left, top.'),
    z.strictObject({ op: z.literal('rotate'), degrees: z.literal([90, 180, 270]).describe('Clockwise.') }),
    z.strictObject({
      op: z.literal('flip'),
      direction: z.enum(['horizontal', 'vertical']).describe('horizontal mirrors left and right; vertical turns it upside down.'),
    }),
    z.strictObject({ op: z.literal('grayscale') }),
    z.strictObject({ op: z.literal('brightness'), factor: factor.describe('1 keeps it; below 1 darker, above 1 brighter.') }),
    z.strictObject({ op: z.literal('contrast'), factor: factor.describe('1 keeps it; below 1 flatter, above 1 stronger.') }),
    z.strictObject({ op: z.literal('blur'), sigma: z.number().min(0.3).max(50).describe('Blur radius; 1 is slight, 10 is strong.') }),
    z.strictObject({
      op: z.literal('combine'),
      direction: z.enum(['horizontal', 'vertical'])
        .describe('horizontal: side by side, scaled to the same height; vertical: stacked, scaled to the same width.'),
      gap: z.int().min(0).max(MAX_GAP).optional().describe('Transparent pixels between the images.'),
    }).describe('Put the image so far and the other images together, in order.'),
  ])
  return z.array(step).min(1).max(limits.maxSteps)
    .refine(steps => steps.filter(item => item.op === 'combine').length <= 1, 'at most one combine step')
    .describe('What to do, in order, for example [{"op": "rotate", "degrees": 90}, {"op": "resize", "width": 800}].')
}

/** The zod schema of the `steps` argument; {@link TransformStep} is inferred from it. */
export type TransformStepsSchema = ReturnType<typeof stepsSchemaOf>

/**
 * The model-facing schema of the `steps` argument, bounded by the limits.
 * @param limits - the deployment's bounds.
 * @returns a zod schema of a non-empty step list of at most `maxSteps` steps with at most one `combine`.
 */
export function transformStepsSchema(limits: TransformLimits): TransformStepsSchema {
  return stepsSchemaOf(limits)
}

/** One transform step, as {@link transformStepsSchema} accepts it; steps apply in order. */
export type TransformStep = z.infer<TransformStepsSchema>[number]

/** One call. */
export interface TransformRequest {
  /** The image the steps start from. */
  readonly image: Uint8Array
  /** More images, used only by a `combine` step, in order. */
  readonly others: readonly Uint8Array[]
  /** The steps, in the order they apply. */
  readonly steps: readonly TransformStep[]
  /** The encoding of the result. */
  readonly format: TransformFormat
  /** JPEG/WebP quality 1–100; must be absent for PNG. */
  readonly quality: number | undefined
}

/** The arguments of a call that can be checked before any image is read. */
export interface TransformArguments {
  /** The first image and the other images together. */
  readonly imageCount: number
  /** The steps, in the order they apply. */
  readonly steps: readonly TransformStep[]
  /** The encoding of the result. */
  readonly format: TransformFormat
  /** JPEG/WebP quality; absent for the default. */
  readonly quality: number | undefined
}

/** The encoded result. */
export interface TransformResult {
  readonly data: Uint8Array
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly format: TransformFormat
  readonly width: number
  readonly height: number
}

const MEDIA_TYPES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const satisfies Record<TransformFormat, TransformResult['mediaType']>

/** A refusal of the request as asked. */
function refuse(message: string, cause?: unknown): StudioError {
  return new StudioError(message, { reason: 'invalid', ...cause === undefined ? {} : { cause } })
}

/** How a refusal names the step at `index` (0-based). */
function stepLabel(index: number, op: string | undefined): string {
  return `Step ${index + 1}${op === undefined ? '' : ` (${op})`}`
}

/** One validation problem as the model reads it: the step, its op and the field, then the problem. */
function issueText(issue: z.core.$ZodIssue, items: readonly unknown[]): string {
  const [index, ...field] = issue.path
  if (typeof index !== 'number') return `steps: ${issue.message}.`
  const item = items[index]
  const op: unknown = typeof item === 'object' && item !== null ? Reflect.get(item, 'op') : undefined
  const where = field.length === 0 ? '' : `, ${field.join('.')}`
  return `${stepLabel(index, typeof op === 'string' ? op : undefined)}${where}: ${issue.message}.`
}

/**
 * Validate a `steps` argument against {@link transformStepsSchema}.
 * @param value - the argument as the caller passed it.
 * @param limits - the deployment's bounds.
 * @returns the steps.
 * @throws StudioError (`invalid`) naming each problem with its step number, op and field.
 */
export function parseTransformSteps(value: unknown, limits: TransformLimits): TransformStep[] {
  const parsed = transformStepsSchema(limits).safeParse(value)
  if (parsed.success) return parsed.data
  const items = Array.isArray(value) ? value : []
  throw refuse(parsed.error.issues.map(issue => issueText(issue, items)).join(' '))
}

/**
 * Refuse arguments that do not fit together, before any image is read.
 * @param args - the image count, steps, format and quality.
 * @param limits - the deployment's bounds.
 * @throws StudioError (`invalid`) for more than `maxImages` images, other images without a combine step, a combine
 *   step without other images, a quality outside 1 to 100, or a quality for PNG.
 */
export function checkTransformArguments(args: TransformArguments, limits: TransformLimits): void {
  if (args.imageCount > limits.maxImages) {
    throw refuse(`Give at most ${limits.maxImages} images in total: the image and up to ${limits.maxImages - 1} to combine with.`)
  }
  const combine = args.steps.findIndex(step => step.op === 'combine')
  if (args.imageCount > 1 && combine < 0) throw refuse('The other images are used only by a combine step; add one or leave them out.')
  if (args.imageCount === 1 && combine >= 0) throw refuse(`${stepLabel(combine, 'combine')}: give the other images to combine with.`)
  if (args.quality === undefined) return
  if (args.format === 'png') throw refuse('quality applies to jpeg and webp only.')
  if (!Number.isInteger(args.quality) || args.quality < 1 || args.quality > 100) throw refuse('quality must be an integer from 1 to 100.')
}

/** Decoded RGBA pixels. */
interface Raster extends Size {
  readonly data: Buffer
}

/** Another image of a combine step: its bytes, how a refusal names it, and its size with EXIF orientation applied. */
interface OtherInput {
  readonly bytes: Uint8Array
  readonly shown: string
  readonly size: Size
}

/** Where combine puts one other image, scaled to `width` × `height`. */
interface CombinePart extends Size {
  readonly input: OtherInput
  readonly left: number
  readonly top: number
}

/** The canvas of a combine step and its other images. */
interface CombineLayout extends Size {
  readonly parts: readonly CombinePart[]
}

type ResizeStep = Extract<TransformStep, { op: 'resize' }>
type CombineStep = Extract<TransformStep, { op: 'combine' }>

function rawInput(raster: Raster): Sharp {
  return requireSharp()(raster.data, { raw: { width: raster.width, height: raster.height, channels: 4 } })
}

async function toRaster(image: Sharp): Promise<Raster> {
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

/** The refusal of an input that is not an accepted image or has too many pixels. */
function unreadable(shown: string, limits: TransformLimits, cause?: unknown): StudioError {
  return refuse(`${shown} could not be read: it is not a PNG, JPEG, WebP or GIF image, or it has more than ${limits.maxInputPixels} pixels.`, cause)
}

/** Decode one input with its EXIF orientation applied; `shown` names it in the refusal. */
async function decode(bytes: Uint8Array, shown: string, limits: TransformLimits): Promise<Raster> {
  if (sniffImageFormat(bytes) === undefined) throw unreadable(shown, limits)
  try {
    return await toRaster(requireSharp()(bytes, { limitInputPixels: limits.maxInputPixels, failOn: 'error', animated: false }).rotate())
  } catch (error: unknown) {
    throw unreadable(shown, limits, error)
  }
}

/** Read an input's oriented size from its header, without decoding pixels. */
async function headerSize(bytes: Uint8Array, shown: string, limits: TransformLimits): Promise<Size> {
  if (sniffImageFormat(bytes) === undefined) throw unreadable(shown, limits)
  let size: Size
  try {
    size = (await requireSharp()(bytes, { limitInputPixels: false }).metadata()).autoOrient
  } catch (error: unknown) {
    throw unreadable(shown, limits, error)
  }
  if (size.width * size.height > limits.maxInputPixels) throw unreadable(shown, limits)
  return size
}

/** Refuse a planned size whose longest edge is above `maxOutputEdge` or whose area is above `maxInputPixels`. */
function checkSize(size: Size, label: string, limits: TransformLimits): void {
  const shown = `${label}: the result would be ${size.width}×${size.height}`
  if (Math.max(size.width, size.height) > limits.maxOutputEdge) throw refuse(`${shown}; the longest allowed edge is ${limits.maxOutputEdge} px.`)
  if (size.width * size.height > limits.maxInputPixels) throw refuse(`${shown}, more than ${limits.maxInputPixels} pixels.`)
}

/**
 * The size a resize produces. `fill` sets each given side and keeps the other; `cover` with both sides gives exactly
 * those; otherwise the image scales by the smallest ratio of a given side to its current one.
 */
function resizeSize(size: Size, step: ResizeStep): Size {
  if (step.fit === 'fill' || (step.fit === 'cover' && step.width !== undefined && step.height !== undefined)) {
    return { width: step.width ?? size.width, height: step.height ?? size.height }
  }
  const scale = Math.min(
    step.width === undefined ? Number.POSITIVE_INFINITY : step.width / size.width,
    step.height === undefined ? Number.POSITIVE_INFINITY : step.height / size.height,
  )
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) }
}

/** Lay the other images after the first: side by side at its height, or stacked at its width, `gap` pixels apart. */
function combineLayout(first: Size, others: readonly OtherInput[], step: CombineStep): CombineLayout {
  const horizontal = step.direction === 'horizontal'
  const gap = step.gap ?? 0
  let offset = (horizontal ? first.width : first.height) + gap
  const parts = others.map((input): CombinePart => {
    const size = horizontal
      ? { width: Math.max(1, Math.round(input.size.width * first.height / input.size.height)), height: first.height }
      : { width: first.width, height: Math.max(1, Math.round(input.size.height * first.width / input.size.width)) }
    const part = { input, ...size, left: horizontal ? offset : 0, top: horizontal ? 0 : offset }
    offset += (horizontal ? size.width : size.height) + gap
    return part
  })
  const total = offset - gap
  return { width: horizontal ? total : first.width, height: horizontal ? first.height : total, parts }
}

/** The size a step produces, computed before any pixel is allocated; refuses a crop outside the image. */
function plannedSize(current: Size, step: TransformStep, others: readonly OtherInput[], label: string): Size {
  switch (step.op) {
    case 'resize':
      return resizeSize(current, step)
    case 'crop':
      if (step.left + step.width > current.width || step.top + step.height > current.height) {
        throw refuse(`${label}: the region ${step.width}×${step.height} at ${step.left},${step.top} lies outside the ${current.width}×${current.height} image.`)
      }
      return { width: step.width, height: step.height }
    case 'rotate':
      return step.degrees === 180 ? current : { width: current.height, height: current.width }
    case 'flip':
    case 'grayscale':
    case 'brightness':
    case 'contrast':
    case 'blur':
      return current
    case 'combine': {
      const { width, height } = combineLayout(current, others, step)
      return { width, height }
    }
    /* v8 ignore next 2 -- closed union: every op of TransformStep is handled above */
    default:
      return assertNever(step, 'transform step')
  }
}

/** Compose the first image and the other images; each other image is decoded at this step and released once scaled. */
async function combine(first: Raster, layout: CombineLayout, limits: TransformLimits): Promise<Raster> {
  const layers = [{ input: first.data, raw: { width: first.width, height: first.height, channels: 4 as const }, left: 0, top: 0 }]
  for (const part of layout.parts) {
    const decoded = await decode(part.input.bytes, part.input.shown, limits)
    const scaled = await toRaster(rawInput(decoded).resize(part.width, part.height, { fit: 'fill', kernel: 'lanczos3' }))
    layers.push({ input: scaled.data, raw: { width: scaled.width, height: scaled.height, channels: 4 }, left: part.left, top: part.top })
  }
  const { width, height } = layout
  const canvas = requireSharp()({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  return await toRaster(canvas.composite(layers))
}

/** Run one step whose planned size already passed {@link checkSize}. */
async function applyStep(current: Raster, step: TransformStep, others: readonly OtherInput[], limits: TransformLimits): Promise<Raster> {
  switch (step.op) {
    case 'resize': {
      const size = resizeSize(current, step)
      // A one-sided cover keeps the aspect ratio like inside, so only a two-sided cover crops.
      const cover = step.fit === 'cover' && step.width !== undefined && step.height !== undefined
      return await toRaster(rawInput(current).resize(size.width, size.height, { fit: cover ? 'cover' : 'fill', kernel: 'lanczos3' }))
    }
    case 'crop':
      return await toRaster(rawInput(current).extract({ left: step.left, top: step.top, width: step.width, height: step.height }))
    case 'rotate':
      return await toRaster(rawInput(current).rotate(step.degrees))
    case 'flip':
      return await toRaster(step.direction === 'horizontal' ? rawInput(current).flop() : rawInput(current).flip())
    case 'grayscale':
      return await toRaster(rawInput(current).recomb(GRAYSCALE))
    case 'brightness':
      return await toRaster(rawInput(current).modulate({ brightness: step.factor }))
    case 'contrast': {
      // Scale around mid-gray; the fourth band (alpha) keeps its value.
      const shift = 128 * (1 - step.factor)
      return await toRaster(rawInput(current).linear([step.factor, step.factor, step.factor, 1], [shift, shift, shift, 0]))
    }
    case 'blur':
      return await toRaster(rawInput(current).blur(step.sigma))
    case 'combine':
      return await combine(current, combineLayout(current, others, step), limits)
    /* v8 ignore next 2 -- closed union: every op of TransformStep is handled above */
    default:
      return assertNever(step, 'transform step')
  }
}

function encode(image: Sharp, format: TransformFormat, quality: number): Sharp {
  switch (format) {
    case 'png':
      return image.png()
    case 'jpeg':
      return image.flatten({ background: '#ffffff' }).jpeg({ quality })
    case 'webp':
      return image.webp({ quality })
    /* v8 ignore next 2 -- closed union: every TransformFormat is handled above */
    default:
      return assertNever(format, 'transform format')
  }
}

/**
 * Apply the steps and encode the result. Each step's output size is computed first and checked against
 * `maxOutputEdge` and `maxInputPixels` before sharp allocates it; the other images of a combine step are read from
 * their headers up front and decoded only at that step.
 * @param request - the images, steps and output format; the steps already passed {@link parseTransformSteps} or its
 *   schema.
 * @param limits - the deployment's bounds.
 * @param signal - checked before every step and before encoding; its reason is rethrown.
 * @returns the encoded image and its size.
 * @throws StudioError (`invalid`) with model-safe text for arguments {@link checkTransformArguments} refuses, an
 *   unreadable input, an impossible step, or a step whose result is above the limits.
 */
export async function transformImage(request: TransformRequest, limits: TransformLimits, signal: AbortSignal): Promise<TransformResult> {
  signal.throwIfAborted()
  const { steps, format } = request
  checkTransformArguments({ imageCount: 1 + request.others.length, steps, format, quality: request.quality }, limits)
  let current = await decode(request.image, 'The image', limits)
  const others: OtherInput[] = []
  for (const [index, bytes] of request.others.entries()) {
    const shown = `Other image ${index + 1}`
    others.push({ bytes, shown, size: await headerSize(bytes, shown, limits) })
  }
  for (const [index, step] of steps.entries()) {
    signal.throwIfAborted()
    const label = stepLabel(index, step.op)
    checkSize(plannedSize(current, step, others, label), label, limits)
    current = await applyStep(current, step, others, limits)
  }
  signal.throwIfAborted()
  const data = new Uint8Array(await encode(rawInput(current), format, request.quality ?? limits.defaultQuality).toBuffer())
  return { data, mediaType: MEDIA_TYPES[format], format, width: current.width, height: current.height }
}
