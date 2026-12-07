/**
 * The model-facing image tools. Each refuses first when the call has no chat
 * or the chat has no usable Workspace, and every tool that saves a result
 * also refuses a read-only chat, so no argument is read and no GPU work runs
 * for a result that could not be saved. A saving tool then runs one studio
 * operation, saves the results through {@link ImageIo} into the attachment
 * store and the Workspace's `images/` folder, and returns them as image
 * blocks that the user sees in the chat and the model can refer to by id or
 * by Workspace-relative path. `image_transform` saves its result the same
 * way, but changes the image with sharp on the CPU instead of a studio
 * operation. `image_describe` saves nothing and returns the vision model's
 * answer as text, so a read-only chat may use it. The tool call id is the
 * studio job key, which the progress stream publishes.
 * A `StudioError` reaches the model with its own text, which is written for
 * the model; every other studio failure reaches it as a fixed text per
 * failure class. The raw message of every failure except an invalid request,
 * with its cause, goes to `warn`. Image file failures pass through as the
 * Workspace-relative `StudioError` texts of {@link ImageIo}.
 * @module dsh-image-studio/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { DESCRIBE_QUESTION_MAX_CHARS } from './config.ts'
import { describeQuestion } from './describe.ts'
import type { ImageIo, SavedImage } from './images.ts'
import { StudioJobKey } from './names.ts'
import type { StudioJob, StudioOps, StudioResult } from './studio.ts'
import { FAILURE_TEXT, failureDetail, failureReason, otherFailureReason, StudioError } from './studio-error.ts'
import { edgeDescription, generateEdgeBound, IMAGE_TOOL_TASKS } from './tool-concepts.ts'
import type { EdgeBound } from './tool-concepts.ts'
import { valueSchemaOf } from './tool-schema.ts'
import { checkTransformArguments, parseTransformSteps, transformImage, transformStepsSchema } from './transform.ts'
import type { TransformFormat, TransformLimits } from './transform.ts'

export { IMAGE_TOOL_NAMES } from './names.ts'
export type { ImageToolName } from './types.ts'

/** The calling chat's Workspace as the sandbox policy resolves it. */
export interface ChatWorkspace {
  /** Canonical absolute Workspace folder. */
  readonly folder: string
  /** Whether the chat's permission mode forbids writing files. */
  readonly readOnly: boolean
}

/** Collaborators and limits of the tools. */
export interface ImageToolDeps {
  /** Runs the image operations. */
  readonly studio: StudioOps
  /** Reads inputs and saves results. */
  readonly images: ImageIo
  /**
   * Resolves the calling chat's Workspace; throws when it has none that can be used.
   * @param agent - the calling chat's Agent.
   * @returns the Workspace folder and whether the chat is read-only.
   */
  readonly workspace: (agent: Agent) => ChatWorkspace
  /** Config `defaultSize`: the largest and default width and height of `image_generate`. */
  readonly defaultSize: number
  /** Config `maxVariations`: the largest and default `n` of `image_variations`. */
  readonly maxVariations: number
  /** The Config `transform*` limits of `image_transform`. */
  readonly transformLimits: TransformLimits
  /** Ends every call's job with the owning service, besides the call's own signal. */
  readonly signal: AbortSignal
  /** Receives raw failure messages that are never shown to the model. */
  readonly warn: (message: string) => void
}

/* jscpd:ignore-start -- results keep read_image's image-value fields so cards and refs
   stay identical; image-studio may not import tool-fs, a feature plugin. */
const IMAGE_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } },
    },
    seed: { type: 'integer' },
    path: { type: 'string', required: true },
  },
} as const
/* jscpd:ignore-end */

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    images: { type: 'array', required: true, items: IMAGE_ITEM },
    note: { type: 'string', required: true },
  },
} as const

const DESCRIBE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { text: { type: 'string', required: true } },
} as const

/** Canonical value of `image_describe`: the vision model's answer. */
interface DescribeToolValue {
  text: string
}

/** One saved result image in the canonical tool value. */
interface ImageItem {
  attachmentId: string
  mediaType: ImageMediaType
  bytes: number
  width: number
  height: number
  name?: string
  originalDimensions?: { width: number; height: number }
  seed?: number
  /** The result's file relative to the Workspace, `images/<leaf>`. */
  path: string
}

/** Canonical value of every image tool. */
interface ImageToolValue {
  images: ImageItem[]
  note: string
}

const IMAGE_ID = 'Image id exactly as shown next to the image in the conversation (e.g. "sha256:1a2b3c4d…"), or the path of an image file '
  + 'in this chat\'s Workspace (e.g. "uploads/1a2b3c4d5e6f/photo.png" or "charts/plot.png").'

const NO_SESSION = 'Image tools run only inside a chat session.'
const NO_WORKSPACE = 'Image tools cannot save into this chat because it has no usable Workspace; tell the user.'
const NO_WORKSPACE_TO_READ = 'Image tools cannot read images in this chat because it has no usable Workspace; tell the user.'
const READ_ONLY = 'This chat is read-only, so image tools cannot save results into it; '
  + 'tell the user to switch the chat to a permission mode that allows writing files.'

/** Re-brand a value item into the durable reference its image block carries. */
function refFromItem(item: ImageItem): ImageAttachmentRef {
  return {
    attachmentId: AttachmentId(item.attachmentId),
    mediaType: item.mediaType,
    bytes: item.bytes,
    width: item.width,
    height: item.height,
    ...item.name === undefined ? {} : { name: item.name },
    ...item.originalDimensions === undefined ? {} : { originalDimensions: { ...item.originalDimensions } },
  }
}

/** Project a saved result and its seed into a value item. */
function itemFromSaved(saved: SavedImage, seed: number | undefined): ImageItem {
  const { ref } = saved
  /* jscpd:ignore-start -- the same read_image image-value projection as tool-fs;
     image-studio may not import tool-fs, a feature plugin. */
  return {
    attachmentId: String(ref.attachmentId),
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...ref.name === undefined ? {} : { name: ref.name },
    ...ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } },
    ...seed === undefined ? {} : { seed },
    path: saved.path,
  }
  /* jscpd:ignore-end */
}

/** Model-facing text naming every result's id and Workspace path, plus one image block per result. */
function content(verb: string, value: { readonly images: readonly ImageItem[]; readonly note: string }): ContentBlock[] {
  const one = value.images.length === 1
  const lines = value.images.map(item => `- ${item.attachmentId} (${item.width}x${item.height}${item.seed === undefined ? '' : `, seed ${item.seed}`}), saved as ${item.path}`)
  const text = [
    `${verb} ${one ? '1 image' : `${value.images.length} images`}; the user sees ${one ? 'it' : 'them'} in the chat. Pass an id or a saved path below as \`image\` to change it further.`,
    ...lines,
    ...value.note === '' ? [] : [value.note],
  ].join('\n')
  return [{ type: 'text', text }, ...value.images.map((item): ContentBlock => ({ type: 'image', attachment: refFromItem(item) }))]
}

/** An argument the model passed in a form the tool cannot use; its message is model-safe. */
function invalid(message: string): StudioError {
  return new StudioError(message, { reason: 'invalid' })
}

/**
 * Trim a required text argument.
 * @param value - the argument as the model passed it.
 * @param name - the argument's name, used in the refusal.
 * @returns the trimmed text.
 * @throws StudioError (`invalid`) when the text is absent or blank.
 */
export function requireText(value: string | undefined, name: string): string {
  const trimmed = value?.trim() ?? ''
  if (trimmed === '') throw invalid(`${name} must be a non-empty string`)
  return trimmed
}

function edge(value: number | undefined, name: string, bound: EdgeBound): number {
  if (value === undefined) return bound.max
  if (value < bound.min || value > bound.max || value % bound.multiple !== 0) {
    throw invalid(`${name} must be a multiple of ${bound.multiple} from ${bound.min} to ${bound.max}`)
  }
  return value
}

function seedOf(value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) throw invalid('seed must be a non-negative integer')
  return value
}

/** File extension of an `image_transform` result per encoding. */
const EXTENSIONS = { png: 'png', jpeg: 'jpg', webp: 'webp' } as const satisfies Record<TransformFormat, string>

/** What a tool does with the chat's Workspace: `read` images only, or also `write` its results into it. */
type WorkspaceAccess = 'read' | 'write'

/** One accepted call: its studio job, its chat, and the chat's Workspace folder. */
interface ImageCall {
  readonly job: StudioJob
  readonly agent: Agent
  readonly folder: string
}

/**
 * Register the image tools on `ctx.tools`; each registration is disposed with `ctx`.
 * @param ctx - context carrying the tool registry.
 * @param deps - studio, image I/O, Workspace resolver, limits and the log callback.
 */
export function registerImageTools(ctx: Context, deps: ImageToolDeps): void {
  /**
   * Refuse a call without a chat or a usable Workspace and, when it writes, a read-only chat, before any argument,
   * file or GPU work.
   */
  const begin = (exec: ToolExecution, access: WorkspaceAccess): ImageCall => {
    const agent = exec.agent
    if (agent === undefined) throw invalid(NO_SESSION)
    let workspace: ChatWorkspace
    try {
      workspace = deps.workspace(agent)
    } catch (error) {
      deps.warn(`local-image-studio: chat ${String(agent.id)} has no usable Workspace: ${String(error)}`)
      throw invalid(access === 'write' ? NO_WORKSPACE : NO_WORKSPACE_TO_READ)
    }
    // image_describe writes nothing, so a read-only chat may use it.
    if (access === 'write' && workspace.readOnly) throw invalid(READ_ONLY)
    const signal = AbortSignal.any([exec.signal, deps.signal])
    return { job: { key: StudioJobKey(String(exec.callId)), signal }, agent, folder: workspace.folder }
  }
  const read = (call: ImageCall, value: string | undefined, name = 'image'): Promise<Uint8Array> =>
    deps.images.read(call.folder, call.agent.session.deriveMessages(), requireText(value, name), call.job.signal)
  /** Run one studio operation, turning its failure into model-safe text; a cancelled call keeps its abort reason. */
  const run = async <T>(call: ImageCall, operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation()
    } catch (error) {
      // The studio may reject a cancelled job with a backend error whose text names the image service.
      if (call.job.signal.aborted) throw call.job.signal.reason
      const reason = failureReason(error)
      if (reason !== 'invalid') deps.warn(`local-image-studio: ${reason} image job ${String(call.job.key)}: ${failureDetail(error)}`)
      if (error instanceof StudioError) throw error
      throw new StudioError(FAILURE_TEXT[otherFailureReason(error)], { cause: error })
    }
  }
  const present = async (call: ImageCall, result: StudioResult, prefix: string): Promise<ImageToolValue> => {
    const images: ImageItem[] = []
    for (const [index, image] of result.images.entries()) {
      const saved = await deps.images.save(call.folder, image.png, `${prefix}-${index + 1}.png`, call.job.signal)
      images.push(itemFromSaved(saved, image.seed))
    }
    return { images, note: result.note }
  }
  const output = (verb: string) => ({
    schema: OUTPUT_SCHEMA,
    render: (_args: unknown, value: ImageToolValue) => content(verb, value),
    presentationMeta: (_args: unknown, value: ImageToolValue) => ({ note: value.note }),
  })
  const bound = generateEdgeBound(deps)

  ctx.tools.register(defineTool({
    name: 'image_generate',
    description: `${IMAGE_TOOL_TASKS.image_generate} The user sees the result in the chat; the result names its image id `
      + 'and its file in this chat\'s Workspace for follow-up changes.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'What the image shows: subject, setting, style, lighting.' },
      width: { type: 'integer', description: edgeDescription('Width', bound) },
      height: { type: 'integer', description: edgeDescription('Height', bound) },
      seed: { type: 'integer', description: 'Seed for a reproducible result; omit for a random one.' },
    },
    output: output('Generated'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const request = {
        prompt: requireText(args.prompt, 'prompt'),
        width: edge(args.width, 'width', bound),
        height: edge(args.height, 'height', bound),
        seed: seedOf(args.seed),
      }
      return present(call, await run(call, () => deps.studio.generate(call.job, request)), 'generated')
    },
    presentCall: args => ({ card: 'generic', title: `Generate image: ${args.prompt}`, kind: 'other' }),
  }))

  ctx.tools.register(defineTool({
    name: 'image_edit',
    description: `${IMAGE_TOOL_TASKS.image_edit} The original stays.`,
    parameters: {
      image: { type: 'string', required: true, description: IMAGE_ID },
      instruction: { type: 'string', required: true, description: 'The change to make, in one or two sentences.' },
    },
    output: output('Edited'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const instruction = requireText(args.instruction, 'instruction')
      const image = await read(call, args.image)
      return present(call, await run(call, () => deps.studio.edit(call.job, { image, instruction })), 'edited')
    },
    presentCall: args => ({ card: 'generic', title: `Edit image: ${args.instruction}`, kind: 'edit' }),
  }))

  ctx.tools.register(defineTool({
    name: 'image_inpaint',
    description: `${IMAGE_TOOL_TASKS.image_inpaint} For whole-image changes use image_edit.`,
    parameters: {
      image: { type: 'string', required: true, description: IMAGE_ID },
      mask: { type: 'string', required: true, description: `Mask image; white marks the area to repaint. ${IMAGE_ID}` },
      prompt: { type: 'string', required: true, description: 'What the repainted area should show.' },
    },
    output: output('Inpainted'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const prompt = requireText(args.prompt, 'prompt')
      const image = await read(call, args.image)
      const mask = await read(call, args.mask, 'mask')
      return present(call, await run(call, () => deps.studio.inpaint(call.job, { image, mask, prompt })), 'inpainted')
    },
    presentCall: args => ({ card: 'generic', title: `Inpaint image: ${args.prompt}`, kind: 'edit' }),
  }))

  ctx.tools.register(defineTool({
    name: 'image_variations',
    description: IMAGE_TOOL_TASKS.image_variations,
    parameters: {
      image: { type: 'string', description: `Optional source image. ${IMAGE_ID}` },
      prompt: { type: 'string', description: 'Optional description; with an image it says what to vary.' },
      n: { type: 'integer', description: `How many, 1–${deps.maxVariations} (default ${deps.maxVariations}).` },
      seed: { type: 'integer', description: 'First seed; the others follow it.' },
    },
    output: output('Made'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const prompt = args.prompt?.trim() ?? ''
      if (args.image === undefined && prompt === '') throw invalid('image_variations needs `prompt`, `image`, or both')
      const n = args.n ?? deps.maxVariations
      if (!Number.isInteger(n) || n < 1 || n > deps.maxVariations) throw invalid(`n must be an integer from 1 to ${deps.maxVariations}`)
      const seed = seedOf(args.seed)
      const image = args.image === undefined ? undefined : await read(call, args.image)
      const request = { image, prompt: prompt === '' ? undefined : prompt, n, seed }
      return present(call, await run(call, () => deps.studio.variations(call.job, request)), 'variation')
    },
    presentCall: args => ({ card: 'generic', title: `Image variations${args.prompt === undefined ? '' : `: ${args.prompt}`}`, kind: 'other' }),
  }))

  ctx.tools.register(defineTool({
    name: 'image_upscale',
    description: IMAGE_TOOL_TASKS.image_upscale,
    parameters: { image: { type: 'string', required: true, description: IMAGE_ID } },
    output: output('Upscaled'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const image = await read(call, args.image)
      return present(call, await run(call, () => deps.studio.upscale(call.job, { image })), 'upscaled')
    },
    presentCall: () => ({ card: 'generic', title: 'Upscale image ×2', kind: 'other' }),
  }))

  ctx.tools.register(defineTool({
    name: 'image_remove_background',
    description: IMAGE_TOOL_TASKS.image_remove_background,
    parameters: { image: { type: 'string', required: true, description: IMAGE_ID } },
    output: output('Cut out'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const image = await read(call, args.image)
      return present(call, await run(call, () => deps.studio.removeBackground(call.job, { image })), 'cutout')
    },
    presentCall: () => ({ card: 'generic', title: 'Remove image background', kind: 'other' }),
  }))

  ctx.tools.register(defineTool({
    name: 'image_describe',
    description: `${IMAGE_TOOL_TASKS.image_describe} Use it to see an image the conversation refers to. It changes no file.`,
    parameters: {
      image: { type: 'string', required: true, description: IMAGE_ID },
      question: {
        type: 'string',
        description: `What to look for or ask about the image, at most ${DESCRIBE_QUESTION_MAX_CHARS} characters. Leave it out for a general description.`,
      },
    },
    output: {
      schema: DESCRIBE_OUTPUT_SCHEMA,
      render: (_args: unknown, value: DescribeToolValue): ContentBlock[] => [{ type: 'text', text: value.text }],
      presentationMeta: () => ({ note: '' }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'read')
      const question = describeQuestion(args.question)
      const image = await read(call, args.image)
      const { text } = await run(call, () => deps.studio.describe(call.job, { image, question }))
      return { text }
    },
    presentCall: args => ({ card: 'generic', title: args.question === undefined ? 'Describe image' : `Describe image: ${args.question}`, kind: 'read' }),
  }))

  const transform = deps.transformLimits
  const steps = valueSchemaOf(z.toJSONSchema(transformStepsSchema(transform)), 'steps')
  ctx.tools.register(defineTool({
    name: 'image_transform',
    description: `${IMAGE_TOOL_TASKS.image_transform} The result is saved as a new image file in this chat's Workspace.`,
    parameters: {
      image: { type: 'string', required: true, description: IMAGE_ID },
      steps: { ...steps, required: true },
      combine_with: {
        type: 'array',
        items: { type: 'string', description: IMAGE_ID },
        description: `Other images for a combine step, in order; at most ${transform.maxImages - 1}.`,
      },
      format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Encoding of the result (default png).' },
      quality: { type: 'integer', description: `JPEG or WebP quality from 1 to 100; ${transform.defaultQuality} when left out.` },
    },
    output: output('Transformed'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const call = begin(exec, 'write')
      const request = { steps: parseTransformSteps(args.steps, transform), format: args.format ?? 'png', quality: args.quality }
      const extra = args.combine_with ?? []
      checkTransformArguments({ ...request, imageCount: 1 + extra.length }, transform)
      const image = await read(call, args.image)
      const others: Uint8Array[] = []
      for (const value of extra) others.push(await read(call, value, 'combine_with'))
      const result = await run(call, () => transformImage({ ...request, image, others }, transform, call.job.signal))
      const name = `transformed-1.${EXTENSIONS[result.format]}`
      const saved = await deps.images.save(call.folder, result.data, name, call.job.signal, result.mediaType)
      return { images: [itemFromSaved(saved, undefined)], note: '' }
    },
    presentCall: () => ({ card: 'generic', title: 'Transform image', kind: 'edit' }),
  }))
}
