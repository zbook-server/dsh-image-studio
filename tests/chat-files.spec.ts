import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createImageIo } from '../src/images.ts'
import type { StudioOps, StudioResult } from '../src/studio.ts'
import { IMAGE_TOOL_NAMES, registerImageTools } from '../src/tools.ts'
import type { ImageToolName } from '../src/tools.ts'
import { MemoryStore, chatAgent, mountFiles, mountToolRuntime, runTool, solidPng, toolText } from './support.ts'

const SESSION = 'chat-files-spec'

/** Valid arguments of each tool, where `image` and `mask` name Workspace files; a new tool name fails the typecheck. */
const ARGS: Record<ImageToolName, (image: string, mask: string) => Record<string, unknown>> = {
  image_generate: () => ({ prompt: 'a lighthouse' }),
  image_edit: image => ({ image, instruction: 'make it night' }),
  image_inpaint: (image, mask) => ({ image, mask, prompt: 'a red balloon' }),
  image_variations: image => ({ image, prompt: 'a cat', n: 1 }),
  image_upscale: image => ({ image }),
  image_remove_background: image => ({ image }),
  image_describe: image => ({ image, question: 'What is it?' }),
  image_transform: (image, mask) => ({ image, combine_with: [mask], steps: [{ op: 'combine', direction: 'horizontal' }], format: 'webp' }),
}
const READERS = IMAGE_TOOL_NAMES.filter(name => name !== 'image_generate')
const WRITERS = IMAGE_TOOL_NAMES.filter(name => name !== 'image_describe')

let png: Uint8Array
const dirs: string[] = []
beforeAll(async () => { png = await solidPng(8, 8) })
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

/** A canonical Workspace holding `ok.png`, a sibling folder `outside/` holding `secret.png`, and the tools over them. */
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-image-chat-files-')))
  dirs.push(root)
  const folder = join(root, 'workspace')
  await mkdir(folder, { mode: 0o700 })
  await writeFile(join(folder, 'ok.png'), png)
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'secret.png'), png)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountToolRuntime(ctx)
  await mountFiles(ctx, folder)
  await ctx.plugin(MemoryStore)
  agentOf.set(ctx, await chatAgent(ctx, SESSION))
  const calls: string[] = []
  const answer = (op: string) => (): Promise<StudioResult> => {
    calls.push(op)
    return Promise.resolve({ images: [{ png, width: 8, height: 8, seed: 1 }], note: '' })
  }
  const studio: StudioOps = {
    generate: answer('generate'), edit: answer('edit'), inpaint: answer('inpaint'),
    variations: answer('variations'), upscale: answer('upscale'), removeBackground: answer('removeBackground'),
    describe: () => {
      calls.push('describe')
      return Promise.resolve({ text: 'A red square.' })
    },
  }
  const warnings: string[] = []
  const warn = (message: string): void => { warnings.push(message) }
  registerImageTools(ctx, {
    studio, defaultSize: 1024, maxVariations: 4, warn, signal: new AbortController().signal,
    transformLimits: { maxInputPixels: 1_000_000, maxOutputEdge: 4096, maxSteps: 10, maxImages: 4, defaultQuality: 85 },
    workspace: () => ({ folder, readOnly: false }),
    images: createImageIo({
      attachments: () => ctx.get('attachments'), fs: () => ctx.get('fs'), warn, inputLimits: { maxPixels: 1_000_000, maxDimension: 4096 },
      maxInputFileBytes: 1024 * 1024, maxResultFileBytes: 1024 * 1024,
    }),
  })
  return { ctx, root, folder, outside, calls, warnings }
}

let counter = 0
/** The chat Agent of each setup Context. */
const agentOf = new WeakMap<Context, Awaited<ReturnType<typeof chatAgent>>>()
function call(ctx: Context, name: string, args: Record<string, unknown>) {
  counter += 1
  return runTool(ctx, {
    signal: new AbortController().signal, callId: ToolCallId(`files-${counter}`), name, arguments: args, agent: agentOf.get(ctx)!,
  })
}

/** What the model reads must name the path relative to the Workspace, never a /proc path or a host path. */
function expectWorkspaceRelative(text: string, root: string): void {
  expect(text).not.toContain('/proc/')
  expect(text).not.toContain(root)
}

describe('image tools and the chat\'s Workspace', () => {
  it.each(WRITERS)('%s writes its result into images/ of the Workspace and names it relative to the Workspace', async (name) => {
    const { ctx, root, folder, calls } = await setup()
    const result = await call(ctx, name, ARGS[name]('ok.png', 'ok.png'))
    expect(result.isError).toBe(false)
    // image_transform runs no studio operation.
    expect(calls).toHaveLength(name === 'image_transform' ? 0 : 1)
    const files = await readdir(join(folder, 'images'))
    expect(files).toHaveLength(1)
    expect(toolText(result)).toContain(`saved as images/${files[0]}`)
    expectWorkspaceRelative(toolText(result), root)
  })

  it.each(WRITERS)('%s refuses to write when images/ is a link out of the Workspace', async (name) => {
    const { ctx, root, folder, warnings } = await setup()
    const trap = join(root, 'trap')
    await mkdir(trap)
    await symlink(trap, join(folder, 'images'))
    const result = await call(ctx, name, ARGS[name]('ok.png', 'ok.png'))
    expect(result.isError).toBe(true)
    expect(toolText(result)).toContain('is outside this chat\'s Workspace; image tools write files only inside it.')
    expectWorkspaceRelative(toolText(result), root)
    expect(await readdir(trap)).toEqual([])
    expect(warnings).toEqual([])
  })

  it.each(READERS)('%s refuses an image path that is a file link or a linked folder out of the Workspace', async (name) => {
    const { ctx, root, folder, outside, calls } = await setup()
    await symlink(join(outside, 'secret.png'), join(folder, 'link.png'))
    await symlink(outside, join(folder, 'linkdir'))
    for (const image of ['link.png', 'linkdir/secret.png']) {
      const result = await call(ctx, name, ARGS[name](image, 'ok.png'))
      expect(result.isError).toBe(true)
      expect(toolText(result)).toContain(`"${image}" is outside this chat's Workspace`)
      expectWorkspaceRelative(toolText(result), root)
    }
    expect(calls).toEqual([])
  })

  it('image_describe reads an image file of the Workspace and writes nothing into it', async () => {
    const { ctx, root, folder, calls } = await setup()
    const result = await call(ctx, 'image_describe', ARGS.image_describe('ok.png', 'ok.png'))
    expect(result.isError).toBe(false)
    expect(toolText(result)).toBe('A red square.')
    expect(calls).toEqual(['describe'])
    expect((await readdir(folder)).sort()).toEqual(['ok.png'])
    expectWorkspaceRelative(toolText(result), root)
  })

  it('image_inpaint refuses a mask path that is a link out of the Workspace', async () => {
    const { ctx, root, folder, outside, calls } = await setup()
    await symlink(join(outside, 'secret.png'), join(folder, 'link.png'))
    const result = await call(ctx, 'image_inpaint', ARGS.image_inpaint('ok.png', 'link.png'))
    expect(result.isError).toBe(true)
    expect(toolText(result)).toContain('"link.png" is outside this chat\'s Workspace')
    expectWorkspaceRelative(toolText(result), root)
    expect(calls).toEqual([])
  })

  it('image_transform refuses a combine_with path that is a link out of the Workspace and writes nothing', async () => {
    const { ctx, root, folder, outside } = await setup()
    await symlink(join(outside, 'secret.png'), join(folder, 'link.png'))
    const result = await call(ctx, 'image_transform', ARGS.image_transform('ok.png', 'link.png'))
    expect(result.isError).toBe(true)
    expect(toolText(result)).toContain('"link.png" is outside this chat\'s Workspace')
    expectWorkspaceRelative(toolText(result), root)
    expect((await readdir(folder)).sort()).toEqual(['link.png', 'ok.png'])
  })

  it.each(READERS)('%s names a missing file, a folder and an unknown image id in the Workspace\'s own words', async (name) => {
    const { ctx, root, folder, calls } = await setup()
    await mkdir(join(folder, 'charts'))
    const missing = toolText(await call(ctx, name, ARGS[name]('nope.png', 'ok.png')))
    expect(missing).toBe('Error: "nope.png" was not found in this chat\'s Workspace.')
    const directory = toolText(await call(ctx, name, ARGS[name]('charts', 'ok.png')))
    expect(directory).toBe('Error: "charts" is a folder or a special file, not an image file.')
    const absolute = toolText(await call(ctx, name, ARGS[name](join(root, 'outside', 'secret.png'), 'ok.png')))
    expect(absolute).toContain('"…/secret.png" is outside this chat\'s Workspace')
    const unknown = toolText(await call(ctx, name, ARGS[name]('sha256:abcd1234', 'ok.png')))
    expect(unknown).toBe('Error: No image with id sha256:abcd1234 is in this conversation. The conversation has no images yet.')
    for (const text of [missing, directory, absolute, unknown]) expectWorkspaceRelative(text, root)
    expect(calls).toEqual([])
  })
})
