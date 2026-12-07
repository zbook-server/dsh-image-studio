import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { GpuLeaseError, SdError } from '../src/backend.ts'
import type { ImageIo } from '../src/images.ts'
import { DEFAULT_DESCRIBE_QUESTION } from '../src/describe.ts'
import type { StudioDescription, StudioOps, StudioResult } from '../src/studio.ts'
import { StudioError } from '../src/studio-error.ts'
import { IMAGE_TOOL_TASKS } from '../src/tool-concepts.ts'
import { IMAGE_TOOL_NAMES, registerImageTools, requireText } from '../src/tools.ts'
import type { ImageToolName } from '../src/tools.ts'
import type { TransformLimits } from '../src/transform.ts'
import { chatAgent, mountToolRuntime, runTool, solidPng, toolSchemas, toolText as text } from './support.ts'

const PNG = new Uint8Array([1, 2, 3])
const RESULT: StudioResult = { images: [{ png: PNG, width: 1024, height: 1024, seed: 42 }], note: '' }
const SESSION = 'tools-spec'
const FOLDER = '/workspaces/tools-spec'
const TRANSFORM_LIMITS: TransformLimits = { maxInputPixels: 4_000_000, maxOutputEdge: 2048, maxSteps: 10, maxImages: 4, defaultQuality: 85 }

/** Valid arguments of each tool; the Record type makes a new tool name fail the typecheck. */
const ARGS: Record<ImageToolName, Record<string, unknown>> = {
  image_generate: { prompt: 'a lighthouse' },
  image_edit: { image: 'sha256:abcd1234', instruction: 'make it night' },
  image_inpaint: { image: 'sha256:aaaaaaaa', mask: 'sha256:bbbbbbbb', prompt: 'a red balloon' },
  image_variations: { image: 'sha256:abcd1234', prompt: 'a cat' },
  image_upscale: { image: 'sha256:abcd1234' },
  image_remove_background: { image: 'sha256:abcd1234' },
  image_describe: { image: 'sha256:abcd1234', question: 'What is on the table?' },
  image_transform: { image: 'sha256:abcd1234', steps: [{ op: 'rotate', degrees: 90 }], format: 'jpeg' },
}

/** Arguments that pass the schema but fail each tool's own checks. */
const INVALID: Record<ImageToolName, Record<string, unknown>> = {
  image_generate: { prompt: ' ', width: 1 },
  image_edit: { image: ' ', instruction: ' ' },
  image_inpaint: { image: ' ', mask: ' ', prompt: ' ' },
  image_variations: { n: 99 },
  image_upscale: { image: ' ' },
  image_remove_background: { image: ' ' },
  image_describe: { image: ' ', question: 'x'.repeat(2001) },
  image_transform: { image: ' ', steps: [{ op: 'blur', sigma: 0.1 }] },
}

/** The tools that save results, which a read-only chat may not use. */
const WRITERS = IMAGE_TOOL_NAMES.filter(name => name !== 'image_describe')

/** The stub store's reference for the `index`-th saved result; the text reports its dimensions, not the studio's. */
function refFor(index: number, name: string): ImageAttachmentRef {
  return { attachmentId: AttachmentId(`sha256:${String(index).repeat(64)}`), mediaType: 'image/png', bytes: 3, width: 1024, height: 1024, name }
}

interface Setup {
  /** What every studio operation answers. */
  readonly result?: StudioResult | Error
  /** What `describe` answers. */
  readonly description?: StudioDescription | Error
  /** What `workspace` answers for the calling chat, or throws. */
  readonly workspace?: { folder: string; readOnly: boolean } | Error
  /** Runs inside every studio operation before it answers. */
  readonly during?: () => void
  /** The stub store's reference for each saved result. */
  readonly ref?: (index: number, name: string) => ImageAttachmentRef
  /** What every image read answers. */
  readonly input?: Uint8Array
  /** Config `defaultSize`; 1024 when left out. */
  readonly defaultSize?: number
  /** Config `maxVariations`; 4 when left out. */
  readonly maxVariations?: number
}

async function setup(options: Setup = {}) {
  const { result = RESULT, description = { text: 'A red square.' }, workspace = { folder: FOLDER, readOnly: false }, ref = refFor, input = PNG } = options
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountToolRuntime(ctx)
  const agent = await chatAgent(ctx, SESSION)
  const calls: { op: string; key: string; request: unknown }[] = []
  const answer = (op: string) => (job: { key: string }, request: unknown): Promise<StudioResult> => {
    calls.push({ op, key: job.key, request })
    options.during?.()
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
  }
  const studio: StudioOps = {
    generate: answer('generate'), edit: answer('edit'), inpaint: answer('inpaint'),
    variations: answer('variations'), upscale: answer('upscale'), removeBackground: answer('removeBackground'),
    describe: (job, request) => {
      calls.push({ op: 'describe', key: job.key, request })
      options.during?.()
      return description instanceof Error ? Promise.reject(description) : Promise.resolve(description)
    },
  }
  const reads: string[] = []
  const saved: string[] = []
  const mediaTypes: (string | undefined)[] = []
  const images: ImageIo = {
    read: (folder, _messages, value) => { reads.push(`${folder} ${value}`); return Promise.resolve(input) },
    save: (_folder, _data, name, _signal, mediaType) => {
      saved.push(name)
      mediaTypes.push(mediaType)
      return Promise.resolve({ ref: ref(saved.length, name), path: `images/20261010T120000-0a1b2c3d-${name}` })
    },
  }
  const warnings: string[] = []
  const agents: string[] = []
  const scope = ctx.plugin({ inject: ['tools'], apply: (inner: Context) => {
    registerImageTools(inner, {
      studio, images, defaultSize: options.defaultSize ?? 1024, maxVariations: options.maxVariations ?? 4,
      transformLimits: TRANSFORM_LIMITS, signal: new AbortController().signal,
      workspace: (agent) => {
        agents.push(String(agent.id))
        if (workspace instanceof Error) throw workspace
        return workspace
      },
      warn: (message) => { warnings.push(message) },
    })
  } })
  await scope
  agentOf.set(ctx, agent)
  return { ctx, scope, calls, reads, saved, mediaTypes, warnings, agents, agent }
}

let counter = 0
/** The chat Agent of each setup Context. */
const agentOf = new WeakMap<Context, Awaited<ReturnType<typeof chatAgent>>>()
function call(ctx: Context, name: string, args: unknown, options: { inChat?: boolean; signal?: AbortSignal } = {}) {
  counter += 1
  const agent = agentOf.get(ctx)
  return runTool(ctx, {
    signal: options.signal ?? new AbortController().signal,
    callId: ToolCallId(`call-${counter}`),
    name,
    arguments: args,
    ...options.inChat === false || agent === undefined ? {} : { agent },
  })
}

/** Model-visible text must not name the service, its address, deploy scripts, host paths or descriptor paths. */
function expectNoInternals(value: string): void {
  for (const word of ['dsh-sd', 'http://', ':7860', 'compose', '/workspaces/', '/proc/']) expect(value).not.toContain(word)
}

describe('image tools', () => {
  it('registers the eight tools with descriptions that name no implementation, and removes them on dispose', async () => {
    const { ctx, scope } = await setup()
    const schemas = toolSchemas(ctx).filter(schema => (IMAGE_TOOL_NAMES as readonly string[]).includes(schema.name))
    expect(schemas.map(schema => schema.name)).toEqual([...IMAGE_TOOL_NAMES])
    for (const schema of schemas) {
      const shown = JSON.stringify(schema)
      expectNoInternals(shown)
      for (const word of ['rembg', 'ESRGAN', 'Turbo', 'klein', 'FLUX', 'sd.cpp', 'GPU', 'Progress']) expect(shown).not.toContain(word)
    }
    await scope.dispose()
    expect(toolSchemas(ctx).map(schema => schema.name)).not.toContain('image_generate')
  })

  it('opens every description with the task sentences dsh-image-mcp shares, and bounds generate by Config', async () => {
    const { ctx, calls } = await setup({ defaultSize: 768, maxVariations: 3 })
    const schemas = toolSchemas(ctx).filter(schema => (IMAGE_TOOL_NAMES as readonly string[]).includes(schema.name))
    for (const schema of schemas) expect(schema.description.startsWith(IMAGE_TOOL_TASKS[schema.name as ImageToolName])).toBe(true)
    const shown = JSON.stringify(schemas)
    expect(shown).toContain('Width in pixels, a multiple of 64 from 256 to 768 (default 768).')
    expect(shown).toContain('How many, 1–3 (default 3).')
    expect(text(await call(ctx, 'image_generate', { prompt: 'x', width: 1024 }))).toBe('Error: width must be a multiple of 64 from 256 to 768')
    await call(ctx, 'image_generate', { prompt: 'x', width: 256 })
    await call(ctx, 'image_variations', { prompt: 'a cat' })
    expect(calls.map(entry => entry.request)).toEqual([
      { prompt: 'x', width: 256, height: 768, seed: undefined },
      { image: undefined, prompt: 'a cat', n: 3, seed: undefined },
    ])
  })

  it('image_generate returns the saved image as an image block and names its id, seed and Workspace path', async () => {
    const { ctx, calls, saved, agents } = await setup()
    const result = await call(ctx, 'image_generate', { prompt: '  a lighthouse at dusk ' })
    expect(result.isError).toBe(false)
    expect(agents).toEqual([SESSION])
    expect(calls).toEqual([{
      op: 'generate',
      key: `call-${counter}`,
      request: { prompt: 'a lighthouse at dusk', width: 1024, height: 1024, seed: undefined },
    }])
    expect(saved).toEqual(['generated-1.png'])
    const id = `sha256:${'1'.repeat(64)}`
    expect(text(result)).toBe([
      'Generated 1 image; the user sees it in the chat. Pass an id or a saved path below as `image` to change it further.',
      `- ${id} (1024x1024, seed 42), saved as images/20261010T120000-0a1b2c3d-generated-1.png`,
    ].join('\n'))
    expect(result.content).toContainEqual({ type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1024, height: 1024, name: 'generated-1.png' } })
    expect(result.meta).toEqual({ note: '' })
  })

  it('refuses invalid arguments before any work', async () => {
    const { ctx, calls } = await setup()
    expect(text(await call(ctx, 'image_generate', { prompt: 'x', width: 192 }))).toBe('Error: width must be a multiple of 64 from 256 to 1024')
    expect(text(await call(ctx, 'image_generate', { prompt: 'x', height: 1088 }))).toBe('Error: height must be a multiple of 64 from 256 to 1024')
    expect(text(await call(ctx, 'image_generate', { prompt: 'x', width: 1000 }))).toBe('Error: width must be a multiple of 64 from 256 to 1024')
    expect(text(await call(ctx, 'image_generate', { prompt: 'x', seed: -1 }))).toBe('Error: seed must be a non-negative integer')
    expect(text(await call(ctx, 'image_generate', { prompt: '   ' }))).toBe('Error: prompt must be a non-empty string')
    expect(text(await call(ctx, 'image_edit', { image: ' ', instruction: 'x' }))).toBe('Error: image must be a non-empty string')
    expect(calls).toEqual([])
    expect(() => requireText(undefined, 'prompt')).toThrow(StudioError)
  })

  it('image_edit reads the image by the id the model passed, from the chat\'s Workspace', async () => {
    const { ctx, calls, reads } = await setup()
    const result = await call(ctx, 'image_edit', { image: 'sha256:abcd1234', instruction: 'make it night' })
    expect(result.isError).toBe(false)
    expect(reads).toEqual([`${FOLDER} sha256:abcd1234`])
    expect(calls[0]).toMatchObject({ op: 'edit', request: { image: PNG, instruction: 'make it night' } })
    expect(text(result)).toMatch(/^Edited 1 image;/u)
  })

  it('image_inpaint reads both the image and the mask', async () => {
    const { ctx, reads, calls } = await setup()
    const result = await call(ctx, 'image_inpaint', { image: 'sha256:aaaaaaaa', mask: 'sha256:bbbbbbbb', prompt: 'a red balloon' })
    expect(reads).toEqual([`${FOLDER} sha256:aaaaaaaa`, `${FOLDER} sha256:bbbbbbbb`])
    expect(calls[0]).toMatchObject({ op: 'inpaint', request: { image: PNG, mask: PNG, prompt: 'a red balloon' } })
    expect(text(result)).toMatch(/^Inpainted 1 image;/u)
  })

  it('image_variations needs a prompt or an image and at most maxVariations', async () => {
    const { ctx, calls, reads } = await setup()
    expect(text(await call(ctx, 'image_variations', { prompt: ' ' }))).toBe('Error: image_variations needs `prompt`, `image`, or both')
    expect(text(await call(ctx, 'image_variations', { prompt: 'a cat', n: 9 }))).toBe('Error: n must be an integer from 1 to 4')
    expect(calls).toEqual([])
    await call(ctx, 'image_variations', { prompt: 'a cat' })
    await call(ctx, 'image_variations', { image: 'charts/cat.png', n: 2, seed: 7 })
    expect(calls.map(entry => entry.request)).toEqual([
      { image: undefined, prompt: 'a cat', n: 4, seed: undefined },
      { image: PNG, prompt: undefined, n: 2, seed: 7 },
    ])
    expect(reads).toEqual([`${FOLDER} charts/cat.png`])
  })

  it('image_variations names every saved image and the note', async () => {
    const three: StudioResult = {
      images: [1, 2, 3].map(seed => ({ png: PNG, width: 768, height: 768, seed })),
      note: 'Made at 768x768 because 1024x1024 ran out of GPU memory.',
    }
    const { ctx, saved } = await setup({ result: three })
    const result = await call(ctx, 'image_variations', { prompt: 'a cat', n: 3 })
    expect(saved).toEqual(['variation-1.png', 'variation-2.png', 'variation-3.png'])
    expect(text(result)).toBe([
      'Made 3 images; the user sees them in the chat. Pass an id or a saved path below as `image` to change it further.',
      ...[1, 2, 3].map(index => `- sha256:${String(index).repeat(64)} (1024x1024, seed ${index}), saved as images/20261010T120000-0a1b2c3d-variation-${index}.png`),
      'Made at 768x768 because 1024x1024 ran out of GPU memory.',
    ].join('\n'))
    expect(result.content.filter(block => block.type === 'image')).toHaveLength(3)
    expect(result.meta).toEqual({ note: three.note })
  })

  it('image_upscale and image_remove_background save results without a seed', async () => {
    const plain: StudioResult = { images: [{ png: PNG, width: 2048, height: 2048, seed: undefined }], note: '' }
    const { ctx, calls, saved } = await setup({ result: plain })
    const upscaled = await call(ctx, 'image_upscale', { image: 'charts/plot.png' })
    const cut = await call(ctx, 'image_remove_background', { image: 'sha256:abcd1234' })
    expect(calls.map(entry => entry.op)).toEqual(['upscale', 'removeBackground'])
    expect(saved).toEqual(['upscaled-1.png', 'cutout-1.png'])
    expect(text(upscaled)).toContain(`- sha256:${'1'.repeat(64)} (1024x1024), saved as images/20261010T120000-0a1b2c3d-upscaled-1.png`)
    expect(text(cut)).toMatch(/^Cut out 1 image;/u)
  })

  it('carries an unnamed result and its original dimensions into the value and the image block', async () => {
    const attachmentId = AttachmentId(`sha256:${'9'.repeat(64)}`)
    const stored: ImageAttachmentRef = { attachmentId, mediaType: 'image/png', bytes: 3, width: 1024, height: 1024, originalDimensions: { width: 4096, height: 4096 } }
    const { ctx } = await setup({ ref: () => stored })
    const result = await call(ctx, 'image_edit', { image: 'photo.png', instruction: 'make it night' })
    expect(result.content).toContainEqual({ type: 'image', attachment: stored })
  })

  it('lets calls join a parallel group and presents each pending call with its own title', async () => {
    const { ctx } = await setup()
    for (const name of IMAGE_TOOL_NAMES) expect(ctx.tools.get(name)?.isConcurrencySafe?.(ARGS[name])).toBe(true)
    const present = (name: ImageToolName, args: Record<string, unknown>) => ctx.tools.get(name)?.presentCall?.(args)
    expect(present('image_generate', ARGS.image_generate)).toEqual({ card: 'generic', title: 'Generate image: a lighthouse', kind: 'other' })
    expect(present('image_edit', ARGS.image_edit)).toEqual({ card: 'generic', title: 'Edit image: make it night', kind: 'edit' })
    expect(present('image_inpaint', ARGS.image_inpaint)).toEqual({ card: 'generic', title: 'Inpaint image: a red balloon', kind: 'edit' })
    expect(present('image_variations', ARGS.image_variations)).toEqual({ card: 'generic', title: 'Image variations: a cat', kind: 'other' })
    expect(present('image_variations', { image: 'photo.png' })).toEqual({ card: 'generic', title: 'Image variations', kind: 'other' })
    expect(present('image_upscale', ARGS.image_upscale)).toEqual({ card: 'generic', title: 'Upscale image ×2', kind: 'other' })
    expect(present('image_remove_background', ARGS.image_remove_background)).toEqual({ card: 'generic', title: 'Remove image background', kind: 'other' })
    expect(present('image_describe', ARGS.image_describe)).toEqual({ card: 'generic', title: 'Describe image: What is on the table?', kind: 'read' })
    expect(present('image_describe', { image: 'photo.png' })).toEqual({ card: 'generic', title: 'Describe image', kind: 'read' })
    expect(present('image_transform', ARGS.image_transform)).toEqual({ card: 'generic', title: 'Transform image', kind: 'edit' })
  })

  it.each([
    ['down', new SdError('down', 'The image server (dsh-sd) could not load the turbo model. Check: scripts/local/compose.sh ps dsh-sd at http://dsh-sd:7860'), 'is not running or cannot be reached'],
    ['failed', new SdError('failed', 'The image server (dsh-sd, turbo) could not make the image: CUDA error'), 'The image operation failed on this machine. Try once more'],
    ['rejected', new SdError('rejected', 'The image server (dsh-sd, turbo) refused the request (HTTP 400): bad'), 'refused the request'],
    ['timeout', new SdError('timeout', 'The image server (dsh-sd, turbo) did not finish the image within 600 s.'), 'did not finish in time'],
    ['gpu-busy', new GpuLeaseError('busy', 'busy at http://dsh-sd:7860'), 'busy with other work'],
    ['setup', new GpuLeaseError('setup', 'token file /run/secrets/dsh-sd-token is empty'), 'not set up correctly'],
    ['internal', new Error('ENOENT: /proc/self/fd/7/images'), 'failed unexpectedly'],
  ])('maps a %s failure that is not a StudioError to a fixed text and logs the raw message', async (_reason, error, expected) => {
    const { ctx, warnings } = await setup({ result: error })
    const result = await call(ctx, 'image_generate', { prompt: 'x' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(expected)
    expectNoInternals(text(result))
    expect(warnings).toEqual([expect.stringContaining(error.message)])
  })

  it.each([
    ['failed', new StudioError('Image generation failed at 1024x1024, probably because the GPU ran out of memory. Try again later.', {
      cause: new SdError('failed', 'The image server (dsh-sd, turbo) stopped responding at http://dsh-sd:7860'),
    }), 'cause: SdError: The image server (dsh-sd, turbo) stopped responding at http://dsh-sd:7860'],
    ['setup', new StudioError('Background removal is not set up on this machine; tell the user.', { reason: 'setup' }), 'Background removal is not set up'],
  ])('passes a %s StudioError\'s own text to the model and logs it with its cause', async (_reason, error, logged) => {
    const { ctx, warnings } = await setup({ result: error })
    const result = await call(ctx, 'image_generate', { prompt: 'x' })
    expect(text(result)).toBe(`Error: ${error.message}`)
    expectNoInternals(text(result))
    expect(warnings).toEqual([expect.stringContaining(logged)])
  })

  it('passes an invalid-request failure\'s own text to the model', async () => {
    const { ctx, warnings } = await setup({ result: new StudioError('The image is already 4096x4096; upscaling works up to 2048 px on the long edge.', { reason: 'invalid' }) })
    const result = await call(ctx, 'image_upscale', { image: 'big.png' })
    expect(text(result)).toBe('Error: The image is already 4096x4096; upscaling works up to 2048 px on the long edge.')
    expect(warnings).toEqual([])
  })

  it('throws the abort reason of a call cancelled during the studio job, not the studio\'s error, without logging', async () => {
    const controller = new AbortController()
    const reason = new Error('the user stopped the turn')
    const { ctx, warnings } = await setup({
      result: new SdError('failed', 'dsh-sd http://x:7860 failed'),
      during: () => { controller.abort(reason) },
    })
    const tool = ctx.tools.get('image_generate')
    if (tool === undefined) throw new Error('image_generate is not registered')
    const callId = ToolCallId('call-cancelled')
    const thrown = await tool.execute({ prompt: 'x' }, {
      callId, rootCallId: callId, name: 'image_generate', arguments: { prompt: 'x' }, agent: agentOf.get(ctx)!,
      signal: controller.signal, token: Symbol('cancelled call') as ToolExecutionToken, deferContext() {}, concludeTurn() {},
    }).then(() => undefined, (error: unknown) => error)
    expect(thrown).toBe(reason)
    expectNoInternals(String(thrown))
    expect(warnings).toEqual([])
  })

  it.each(IMAGE_TOOL_NAMES)('%s refuses a call outside a chat session before reading arguments or images', async (name) => {
    const { ctx, calls, reads, agents } = await setup()
    for (const args of [ARGS[name], INVALID[name]]) {
      const result = await call(ctx, name, args, { inChat: false })
      expect(result.isError).toBe(true)
      expect(text(result)).toBe('Error: Image tools run only inside a chat session.')
    }
    expect([calls, reads, agents]).toEqual([[], [], []])
  })

  it.each(WRITERS)('%s refuses in a read-only chat before reading arguments or images', async (name) => {
    const { ctx, calls, reads, saved, agents } = await setup({ workspace: { folder: FOLDER, readOnly: true } })
    for (const args of [ARGS[name], INVALID[name]]) {
      const result = await call(ctx, name, args)
      expect(result.isError).toBe(true)
      expect(text(result)).toBe('Error: This chat is read-only, so image tools cannot save results into it; '
        + 'tell the user to switch the chat to a permission mode that allows writing files.')
    }
    expect([calls, reads, saved]).toEqual([[], [], []])
    expect(agents).toEqual([SESSION, SESSION])
  })

  it.each(IMAGE_TOOL_NAMES)('%s refuses in a chat without a usable Workspace before reading arguments or images, and logs why', async (name) => {
    const { ctx, calls, reads, warnings, agents } = await setup({ workspace: new Error('no Workspace at /workspaces/tools-spec') })
    const verb = name === 'image_describe' ? 'read images in' : 'save into'
    for (const args of [ARGS[name], INVALID[name]]) {
      const result = await call(ctx, name, args)
      expect(text(result)).toBe(`Error: Image tools cannot ${verb} this chat because it has no usable Workspace; tell the user.`)
      expectNoInternals(text(result))
    }
    const logged = expect.stringContaining('no Workspace at /workspaces/tools-spec') as string
    expect(warnings).toEqual([logged, logged])
    expect([calls, reads, agents]).toEqual([[], [], [SESSION, SESSION]])
  })

  it('image_describe returns the description as text, saves nothing, and records an empty note', async () => {
    const { ctx, calls, reads, saved } = await setup()
    const result = await call(ctx, 'image_describe', { image: 'sha256:abcd1234', question: '  What is on the table? ' })
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'A red square.' }])
    expect(result.meta).toEqual({ note: '' })
    expect(calls).toEqual([{ op: 'describe', key: `call-${counter}`, request: { image: PNG, question: 'What is on the table?' } }])
    expect(reads).toEqual([`${FOLDER} sha256:abcd1234`])
    expect(saved).toEqual([])
  })

  it('image_describe asks the general question when none is given', async () => {
    const { ctx, calls } = await setup()
    await call(ctx, 'image_describe', { image: 'charts/plot.png' })
    await call(ctx, 'image_describe', { image: 'charts/plot.png', question: '  ' })
    expect(calls.map(entry => entry.request)).toEqual([
      { image: PNG, question: DEFAULT_DESCRIBE_QUESTION }, { image: PNG, question: DEFAULT_DESCRIBE_QUESTION },
    ])
  })

  it('image_describe works in a read-only chat, because it writes nothing', async () => {
    const { ctx, calls, reads, saved } = await setup({ workspace: { folder: FOLDER, readOnly: true } })
    const result = await call(ctx, 'image_describe', ARGS.image_describe)
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('A red square.')
    expect(reads).toEqual([`${FOLDER} sha256:abcd1234`])
    expect(calls.map(entry => entry.op)).toEqual(['describe'])
    expect(saved).toEqual([])
  })

  it('image_describe refuses a question above 2000 characters before reading the image', async () => {
    const { ctx, calls, reads } = await setup()
    const result = await call(ctx, 'image_describe', { image: 'sha256:abcd1234', question: 'x'.repeat(2001) })
    expect(text(result)).toBe('Error: question must be at most 2000 characters')
    expect([calls, reads]).toEqual([[], []])
  })

  it.each([
    ['setup', new StudioError('The vision model is not installed on this server; tell the user.', { reason: 'setup' }),
      'Error: The vision model is not installed on this server; tell the user.'],
    ['failed', new StudioError('The description ran out of room before the answer; ask a shorter or simpler question.'),
      'Error: The description ran out of room before the answer; ask a shorter or simpler question.'],
    ['gpu-busy', new GpuLeaseError('busy', 'busy at http://dsh-sd:7860'),
      'Error: The image service stayed busy with other work for too long. Try again in a few minutes.'],
  ])('image_describe passes a %s failure on as model-safe text and logs it', async (_reason, error, expected) => {
    const { ctx, warnings } = await setup({ description: error })
    const result = await call(ctx, 'image_describe', ARGS.image_describe)
    expect(result.isError).toBe(true)
    expect(text(result)).toBe(expected)
    expectNoInternals(text(result))
    expect(warnings).toEqual([expect.stringContaining(error.message)])
  })

  it('image_describe throws the abort reason of a call cancelled during the description', async () => {
    const controller = new AbortController()
    const reason = new Error('the user stopped the turn')
    const { ctx, warnings } = await setup({
      description: new StudioError('The vision model is not reachable right now; tell the user.'),
      during: () => { controller.abort(reason) },
    })
    const tool = ctx.tools.get('image_describe')
    if (tool === undefined) throw new Error('image_describe is not registered')
    const callId = ToolCallId('call-describe-cancelled')
    const thrown = await tool.execute(ARGS.image_describe, {
      callId, rootCallId: callId, name: 'image_describe', arguments: ARGS.image_describe, agent: agentOf.get(ctx)!,
      signal: controller.signal, token: Symbol('cancelled call') as ToolExecutionToken, deferContext() {}, concludeTurn() {},
    }).then(() => undefined, (error: unknown) => error)
    expect(thrown).toBe(reason)
    expect(warnings).toEqual([])
  })

  it('image_transform rotates, converts and saves under images/ without a studio job', async () => {
    const { ctx, calls, reads, saved, mediaTypes } = await setup({ input: await solidPng(40, 20) })
    const result = await call(ctx, 'image_transform', ARGS.image_transform)
    expect(result.isError).toBe(false)
    expect(reads).toEqual([`${FOLDER} sha256:abcd1234`])
    expect([saved, mediaTypes]).toEqual([['transformed-1.jpg'], ['image/jpeg']])
    expect(text(result)).toBe([
      'Transformed 1 image; the user sees it in the chat. Pass an id or a saved path below as `image` to change it further.',
      `- sha256:${'1'.repeat(64)} (1024x1024), saved as images/20261010T120000-0a1b2c3d-transformed-1.jpg`,
    ].join('\n'))
    expect(result.content.filter(block => block.type === 'image')).toHaveLength(1)
    expect(result.meta).toEqual({ note: '' })
    expect(calls).toEqual([])
  })

  it('image_transform reads every combine_with image in order after the first', async () => {
    const { ctx, reads, saved, mediaTypes } = await setup({ input: await solidPng(20, 20) })
    const result = await call(ctx, 'image_transform', {
      image: 'photo.png', combine_with: ['sha256:bbbbbbbb', 'charts/plot.png'], steps: [{ op: 'combine', direction: 'horizontal', gap: 4 }],
    })
    expect(result.isError).toBe(false)
    expect(reads).toEqual([`${FOLDER} photo.png`, `${FOLDER} sha256:bbbbbbbb`, `${FOLDER} charts/plot.png`])
    expect([saved, mediaTypes]).toEqual([['transformed-1.png'], ['image/png']])
  })

  it('image_transform saves WebP with the .webp extension', async () => {
    const { ctx, saved, mediaTypes } = await setup({ input: await solidPng(20, 20) })
    await call(ctx, 'image_transform', { image: 'photo.png', steps: [{ op: 'grayscale' }], format: 'webp', quality: 50 })
    expect([saved, mediaTypes]).toEqual([['transformed-1.webp'], ['image/webp']])
  })

  it('image_transform turns a transform refusal into the error text and saves nothing', async () => {
    const { ctx, saved, warnings } = await setup({ input: await solidPng(40, 20) })
    const result = await call(ctx, 'image_transform', { image: 'photo.png', steps: [{ op: 'crop', left: 30, top: 0, width: 20, height: 20 }] })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('Error: Step 1 (crop): the region 20×20 at 30,0 lies outside the 40×20 image.')
    expect([saved, warnings]).toEqual([[], []])
  })

  it('image_transform rejects an unknown op through the schema and reads nothing', async () => {
    const { ctx, reads } = await setup()
    const result = await call(ctx, 'image_transform', { image: 'photo.png', steps: [{ op: 'sharpen' }] })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('Error: invalid arguments: "steps[0]" must match exactly one oneOf branch (matched 0)')
    expect(reads).toEqual([])
  })

  it('image_transform refuses a step outside its bounds and arguments that do not fit together before any read', async () => {
    const { ctx, reads } = await setup()
    expect(text(await call(ctx, 'image_transform', { image: 'photo.png', steps: [{ op: 'blur', sigma: 0.1 }] })))
      .toBe('Error: Step 1 (blur), sigma: Too small: expected number to be >=0.3.')
    expect(text(await call(ctx, 'image_transform', {
      image: 'photo.png', combine_with: ['a.png', 'b.png', 'c.png', 'd.png'], steps: [{ op: 'combine', direction: 'vertical' }],
    }))).toBe('Error: Give at most 4 images in total: the image and up to 3 to combine with.')
    expect(text(await call(ctx, 'image_transform', { image: 'photo.png', steps: [{ op: 'grayscale' }], quality: 80 })))
      .toBe('Error: quality applies to jpeg and webp only.')
    expect(reads).toEqual([])
  })

  it('image_transform shows the step schema with its descriptions and bounds', async () => {
    const { ctx } = await setup()
    const schema = toolSchemas(ctx).find(entry => entry.name === 'image_transform')
    const shown = JSON.stringify(schema)
    for (const words of ['What to do, in order', 'From 1 to 10 items.', 'Clockwise.', 'From 0.3 to 50.', 'at most 3.', '85 when left out.']) {
      expect(shown).toContain(words)
    }
    expectNoInternals(shown)
  })
})
