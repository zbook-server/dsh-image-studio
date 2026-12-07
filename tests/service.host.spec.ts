import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import ImageStudio, { IMAGE_TOOL_NAMES, StudioJobKey } from '../src/index.ts'
import type { Config, StudioJobsFrame } from '../src/index.ts'
import { pngSize } from '../src/raster.ts'
import { SD_SETUP_MESSAGE } from '../src/sd-lease.ts'
import type { SdJobHandler } from './support.ts'
import { MemoryStore, OLLAMA_URL, SD_CONTROL_URL, chatAgent, fakeImageHost, mountToolRuntime, runTool, solidPng, toolSchemas, toolText } from './support.ts'

const TOKEN = 'spec-token-0123456789abcdefghijklmnopqrstuvw'
const never = new AbortController().signal
let png: Uint8Array
let base64: string

beforeAll(async () => {
  png = await solidPng(64, 48)
  base64 = Buffer.from(png).toString('base64')
})

afterEach(() => { vi.unstubAllGlobals() })

/** One background-removal process the service started: what it asked upstream's sandbox and subprocess seam for. */
interface ScriptRun {
  /** The argv given to `ctx.sandbox.confine`. */
  readonly argv: readonly string[]
  /** The policy given to `ctx.sandbox.confine`. */
  readonly policy: SandboxPolicy
  /** The spawn request (`ctx.subprocess.spawn`). */
  readonly spec: SubprocessSpawnSpec
  /** The bytes written to its stdin. */
  readonly input: Buffer
  /** The spawn's abort signal. */
  readonly signal: AbortSignal
}

/** How the stand-in process ends: its stdout, exit code and stderr. */
interface ScriptExit {
  readonly stdout: Uint8Array
  readonly exitCode?: number
  readonly stderr?: string
}

/** A process exit with `stdout` and exit 0, or the given changes. */
function outcome(stdout: Uint8Array, changes: Partial<ScriptExit> = {}): ScriptExit {
  return { stdout, exitCode: 0, stderr: '', ...changes }
}

interface MountOptions {
  /** Plugin settings over the spec's defaults. */
  readonly config?: Partial<Config>
  /** What the stand-in background-removal process does; the default echoes its input. */
  readonly convert?: (run: ScriptRun) => Promise<ScriptExit>
  /** Produces each sd-server job's result; the default returns a 32x32 PNG. */
  readonly handler?: SdJobHandler
  /** Models Ollama reports as loaded. */
  readonly models?: readonly { name: string; sizeVram?: number }[]
  /** The token file's content; `null` leaves the file out. */
  readonly token?: string | null
  /** Whether the rembg script exists. */
  readonly script?: boolean
}

/** A temporary folder for one test's token, script and Workspace, removed when the test ends. */
async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-image-studio-service-')))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** The Host plugins the service injects, the fixtures for its external services, and the global fetch stub. */
async function host(options: MountOptions) {
  const dir = await tempDir()
  if (options.token !== null) await writeFile(join(dir, 'token'), options.token ?? `${TOKEN}\n`, { mode: 0o600 })
  if (options.script !== false) await writeFile(join(dir, 'rembg.py'), '# stand-in; the fixture subprocess never runs it\n')
  await writeFile(join(dir, 'python3'), '# stand-in; the fixture subprocess never runs it\n')
  const result = await solidPng(32, 32)
  const fake = fakeImageHost(TOKEN, options.handler ?? (() => result), options.models)
  const fetch = vi.fn(fake.fetch)
  vi.stubGlobal('fetch', fetch)
  const runs: ScriptRun[] = []
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const warnings: string[] = []
  vi.spyOn(ctx.logger, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)) })
  await mountToolRuntime(ctx)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
  await ctx.plugin(SandboxedFileSystem, { cwd: dir })
  await ctx.plugin(MemoryStore)
  const store = ctx.get('attachments') as MemoryStore
  // Upstream's sandbox and subprocess seams: confine records the policy and keeps the argv; spawn runs a stand-in
  // process that reads stdin and ends as `convert` says.
  const confined = new Map<string, SandboxPolicy>()
  await ctx.plugin({
    name: 'fixture-sandbox-subprocess',
    apply: (inner: Context) => {
      inner.provide('sandbox', {
        confine: (argv: readonly string[], policy: SandboxPolicy) => {
          confined.set(argv.join('\0'), policy)
          return Promise.resolve({ argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] })
        },
      } as never)
      inner.provide('subprocess', {
        spawn: (spec: SubprocessSpawnSpec): SubprocessHandle => {
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          const chunks: Buffer[] = []
          let stderr = ''
          stdin.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          const signal = spec.signal ?? new AbortController().signal
          const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            stdin.on('finish', () => {
              const run: ScriptRun = { argv: spec.argv, policy: confined.get(spec.argv.join('\0'))!, spec, input: Buffer.concat(chunks), signal }
              runs.push(run)
              const exit = options.convert !== undefined ? options.convert(run) : Promise.resolve(outcome(run.input))
              exit.then((result) => {
                stderr = result.stderr ?? ''
                stdout.on('end', () => { resolve({ exitCode: result.exitCode ?? 0, signal: null }) })
                stdout.end(Buffer.from(result.stdout))
              }, () => {
                stdout.on('end', () => { resolve({ exitCode: null, signal: 'SIGTERM' }) })
                stdout.end()
              })
            })
          })
          return {
            stdin, stdout, stderr: undefined, control: undefined, done,
            collected: { stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) } },
            terminate: () => { stdin.destroy() },
            waitForExit: () => Promise.resolve(true),
          }
        },
      } as never)
    },
  })
  const config = ImageStudio.Config({
    sdControlURL: `${SD_CONTROL_URL}/`, ollamaBaseURL: OLLAMA_URL,
    sdTokenFile: join(dir, 'token'), rembgScript: join(dir, 'rembg.py'), rembgPython: join(dir, 'python3'), pollIntervalMs: 1,
    ...options.config,
  })
  return { ctx, dir, fake, fetch, runs, store, warnings, config }
}

/** {@link host} with the service mounted. */
async function mount(options: MountOptions = {}) {
  const parts = await host(options)
  const fiber = await parts.ctx.plugin(ImageStudio, parts.config)
  return { ...parts, fiber, studio: parts.ctx.imageStudio }
}

/** The rejection of `promise`. */
function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error('expected a rejection') }, (error: unknown) => error)
}

/** The Remote failure of `promise`, with its message. */
async function remoteFailure(promise: Promise<unknown>) {
  const error = await failure(promise)
  const remote = remoteErrorOf(error)
  if (remote === undefined) throw new Error(`not a Remote failure: ${String(error)}`)
  return { code: remote.code, details: remote.details, message: remote.message }
}

const key = StudioJobKey('editor-1')

describe('ImageStudio service', () => {
  it('injects the tool registry, the sandbox policy, the sandbox, the subprocess seam and the filesystem, and registers the eight tools until disposed', async () => {
    expect(ImageStudio.inject).toEqual(['tools', 'sandboxPolicy', 'sandbox', 'subprocess', 'fs'])
    const { ctx, fiber } = await mount()
    const names = (): string[] => toolSchemas(ctx).map(schema => schema.name)
    for (const name of IMAGE_TOOL_NAMES) expect(names()).toContain(name)
    await fiber.dispose()
    for (const name of IMAGE_TOOL_NAMES) expect(names()).not.toContain(name)
    expect(ctx.get('imageStudio')).toBeUndefined()
  })

  it('fails at load when the background-removal script is missing', async () => {
    const { ctx, config } = await host({ script: false })
    await expect(ctx.plugin(ImageStudio, config)).rejects.toThrow(`local-image-studio: rembgScript ${config.rembgScript} does not exist; fix the path or the image`)
    expect(toolSchemas(ctx).map(schema => schema.name)).not.toContain('image_generate')
  })

  it('fails at load when the background-removal Python is missing', async () => {
    const { ctx, config } = await host({})
    const missing = { ...config, rembgPython: '/nonexistent/python3' }
    await expect(ctx.plugin(ImageStudio, missing)).rejects.toThrow('local-image-studio: rembgPython /nonexistent/python3 does not exist; fix the path or the image')
  })

  it('fails at load when the token file is missing or empty, without showing a token', async () => {
    const missing = await host({ token: null })
    await expect(missing.ctx.plugin(ImageStudio, missing.config)).rejects.toThrow(`local-image-studio: sdTokenFile ${missing.config.sdTokenFile} cannot be read`)
    const empty = await host({ token: ' \n' })
    await expect(empty.ctx.plugin(ImageStudio, empty.config)).rejects.toThrow(`local-image-studio: sdTokenFile ${empty.config.sdTokenFile} is empty`)
  })

  it('streams the live job frame until the carrier or the service ends the stream', async () => {
    const { studio, fiber } = await mount()
    const controller = new AbortController()
    const frames: StudioJobsFrame[] = []
    for await (const frame of studio.jobs(controller.signal)) {
      frames.push(frame)
      controller.abort()
    }
    expect(frames).toEqual([{ jobs: [] }])
    const open = studio.jobs(never)[Symbol.asyncIterator]()
    expect(await open.next()).toEqual({ done: false, value: { jobs: [] } })
    const ended = open.next()
    await fiber.dispose()
    expect(await ended).toEqual({ done: true, value: undefined })
  })

  it('upscales an editor image under the dsh-sd lease with the token read from the file, after freeing Ollama', async () => {
    const { studio, fake } = await mount({ models: [{ name: 'chat-model', sizeVram: 1 }] })
    const result = await studio.upscale({ key, image: `data:image/png;base64,${base64}` }, never)
    expect(result.note).toBe('')
    expect(await pngSize(Buffer.from(result.images[0] ?? '', 'base64'))).toEqual({ width: 128, height: 96 })
    expect(fake.ollama.requests.filter(request => request.path === '/api/generate')).toEqual([
      { method: 'POST', path: '/api/generate', body: { model: 'chat-model', keep_alive: 0 } },
    ])
    expect(new Set(fake.lease.requests.map(request => request.authorization))).toEqual(new Set([`Bearer ${TOKEN}`]))
    expect(fake.lease.requests.map(request => `${request.method} ${request.path}`)).toEqual(expect.arrayContaining(['POST /lease', expect.stringMatching(/^DELETE \/lease\//u)]))
    expect(fake.lease.tickets).toEqual([])
    expect(fake.control.requests.every(request => request.url.startsWith(`${SD_CONTROL_URL}/`) && !request.url.includes('7860//'))).toBe(true)
  })

  it('runs edit, inpaint and variations from the editor on their model sets and returns base64 PNGs', async () => {
    const sets: string[] = []
    const { studio } = await mount({
      handler: (set, _path, body) => {
        sets.push(`${set} ${String(body.seed)}`)
        return png
      },
    })
    const edited = await studio.edit({ key, image: base64, instruction: ' make it night ' }, never)
    expect(edited.images).toHaveLength(1)
    const inpainted = await studio.inpaint({ key, image: base64, mask: base64, prompt: 'a red balloon' }, never)
    expect(inpainted.images).toHaveLength(1)
    const fromPrompt = await studio.variations({ key, image: null, prompt: ' a cat ', n: 2 }, never)
    expect(fromPrompt.images).toHaveLength(2)
    const fromImage = await studio.variations({ key, image: base64, prompt: null, n: 1 }, never)
    expect(fromImage.images).toHaveLength(1)
    const blank = await studio.variations({ key, image: base64, prompt: '  ', n: 1 }, never)
    expect(blank.images).toHaveLength(1)
    expect(sets.map(entry => entry.split(' ')[0])).toEqual(['klein', 'turbo', 'turbo', 'turbo', 'klein', 'klein'])
  })

  it('removes a background with the configured script, confined by upstream\'s sandbox in a private folder, outside the GPU lease', async () => {
    const cutout = await solidPng(16, 16)
    const { studio, runs, fake, config } = await mount({ convert: () => Promise.resolve(outcome(cutout)) })
    const result = await studio.removeBackground({ key, image: base64 }, never)
    expect(Buffer.from(result.images[0] ?? '', 'base64').equals(Buffer.from(cutout))).toBe(true)
    expect(runs).toHaveLength(1)
    const [run] = runs
    expect(run?.argv[0]).toBe(config.rembgPython)
    expect(run?.argv.slice(1, 3)).toEqual(['-I', '-c'])
    expect(run?.argv.slice(4)).toEqual([String(config.rembgMaxMemoryBytes), config.rembgScript])
    // The only writable place is the run's own folder, which is its cwd, HOME and TMPDIR.
    expect(run?.policy).toEqual({ mode: 'workspace-write', workspaceRoot: run?.spec.cwd })
    expect(run?.spec.env).toMatchObject({ U2NET_HOME: config.rembgModelDir, HOME: run?.spec.cwd, TMPDIR: run?.spec.cwd })
    expect(run?.input.equals(Buffer.from(png))).toBe(true)
    expect(fake.lease.requests).toEqual([])
  })

  it('refuses unusable editor requests as invalid before any GPU work', async () => {
    const { studio, fetch } = await mount({ config: { maxInputFileBytes: 4096 } })
    const cases: Array<[Promise<unknown>, string]> = [
      [studio.edit({ key, image: Buffer.from('not an image').toString('base64'), instruction: 'make it night' }, never),
        'image is not a PNG, JPEG, WebP or GIF image, the only formats image tools read.'],
      [studio.edit({ key, image: base64, instruction: ' ' }, never), 'instruction must be a non-empty string'],
      [studio.inpaint({ key, image: '', mask: base64, prompt: 'a balloon' }, never), 'image is empty.'],
      [studio.inpaint({ key, image: base64, mask: base64, prompt: ' ' }, never), 'prompt must be a non-empty string'],
      [studio.upscale({ key, image: Buffer.alloc(5000, 1).toString('base64') }, never), 'image is larger than 4096 bytes, the most an image tool reads.'],
      [studio.variations({ key, image: null, prompt: 'a cat', n: 12 }, never), 'n must be an integer from 1 to 4'],
      [studio.variations({ key, image: null, prompt: 'a cat', n: 1.5 }, never), 'n must be an integer from 1 to 4'],
      [studio.variations({ key, image: null, prompt: null, n: 1 }, never), 'Variations need a prompt, an image, or both.'],
      [studio.upscale({ key: StudioJobKey(''), image: base64 }, never), 'The job key must be 1 to 200 characters.'],
      [studio.upscale({ key: StudioJobKey('k'.repeat(201)), image: base64 }, never), 'The job key must be 1 to 200 characters.'],
    ]
    for (const [promise, message] of cases) {
      expect(await remoteFailure(promise)).toEqual({ code: 'image-studio/failed', details: { reason: 'invalid' }, message })
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('classifies GPU and backend failures with their own model-safe text and logs them', async () => {
    const lease = await mount()
    lease.fake.lease.force(401)
    expect(await remoteFailure(lease.studio.upscale({ key, image: base64 }, never)))
      .toEqual({ code: 'image-studio/failed', details: { reason: 'setup' }, message: SD_SETUP_MESSAGE })
    expect(lease.warnings).toContainEqual(expect.stringContaining('local-image-studio: setup image job "editor-1"'))

    const load = await mount()
    load.fake.control.failLoadsWith('CUDA out of memory')
    const down = await remoteFailure(load.studio.edit({ key, image: base64, instruction: 'night' }, never))
    expect(down).toEqual({ code: 'image-studio/failed', details: { reason: 'down' }, message: 'The image server (dsh-sd) could not load the klein model. Try again later, and tell the user if it keeps failing.' })
  })

  it('classifies a background removal that is not set up, and an unexpected error with a fixed text', async () => {
    const setup = await mount({ convert: () => Promise.resolve(outcome(new Uint8Array(), { exitCode: 3, stderr: 'no model at /usr/local/share' })) })
    expect(await remoteFailure(setup.studio.removeBackground({ key, image: base64 }, never)))
      .toEqual({ code: 'image-studio/failed', details: { reason: 'setup' }, message: 'Background removal is not set up on this machine; tell the user.' })

    const broken = new Uint8Array([...png.subarray(0, 8), 1, 2, 3])
    const internal = await mount({ convert: () => Promise.resolve(outcome(broken)) })
    const failed = await remoteFailure(internal.studio.removeBackground({ key, image: base64 }, never))
    expect(failed).toEqual({ code: 'image-studio/failed', details: { reason: 'internal' }, message: 'The image job failed unexpectedly.' })
    expect(internal.warnings).toContainEqual(expect.stringMatching(/^local-image-studio: internal image job "editor-1": /u))
  })

  it('rethrows the cancellation reason of the carrier and of the service shutdown, not a Remote failure', async () => {
    const hang = (run: ScriptRun): Promise<ScriptExit> => new Promise((_resolve, reject) => {
      run.signal.addEventListener('abort', () => { reject(run.signal.reason as Error) }, { once: true })
    })
    const { studio, fiber, runs, warnings } = await mount({ convert: hang })
    const controller = new AbortController()
    const reason = new Error('the editor closed')
    const cancelled = failure(studio.removeBackground({ key, image: base64 }, controller.signal))
    await vi.waitFor(() => { expect(runs).toHaveLength(1) })
    controller.abort(reason)
    expect(await cancelled).toBe(reason)

    const stopped = failure(studio.removeBackground({ key: StudioJobKey('editor-2'), image: base64 }, never))
    await vi.waitFor(() => { expect(runs).toHaveLength(2) })
    await fiber.dispose()
    const error = await stopped
    expect(remoteErrorOf(error)).toBeUndefined()
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(warnings).toEqual([])
  })

  it('ends a running tool job and one waiting for the GPU when the service is disposed, and releases the lease', async () => {
    const { ctx, fiber, fake } = await mount()
    fake.control.hangLoads()
    const agent = await chatAgent(ctx, 'chat-1')
    const call = (id: string) => runTool(ctx, {
      signal: never, callId: ToolCallId(id), name: 'image_generate', arguments: { prompt: 'a lighthouse' }, agent,
    })
    const running = call('call-running')
    const queued = call('call-queued')
    await vi.waitFor(() => { expect(fake.control.controlCalls).toEqual(['model turbo']) })
    const started = Date.now()
    await fiber.dispose()
    expect(Date.now() - started).toBeLessThan(2000)
    for (const result of await Promise.all([running, queued])) {
      expect(result.isError).toBe(true)
      expect(toolText(result)).toContain('aborted')
    }
    expect(fake.lease.requests.filter(request => request.method === 'POST')).toHaveLength(1)
    expect(fake.lease.tickets).toEqual([])
  })

  it('fails at load when retrySize exceeds defaultSize', async () => {
    const { ctx, config } = await host({ config: { defaultSize: 512 } })
    await expect(ctx.plugin(ImageStudio, config)).rejects.toThrow('local-image-studio: retrySize 768 must not exceed defaultSize 512')
  })

  it('serves the image tools from the chat\'s Workspace as the sandbox policy names it', async () => {
    const { ctx, dir, store } = await mount()
    await writeFile(join(dir, 'photo.png'), png)
    const result = await runTool(ctx, {
      signal: never, callId: ToolCallId('call-1'), name: 'image_upscale', arguments: { image: 'photo.png' }, agent: await chatAgent(ctx, 'chat-1'),
    })
    expect(toolText(result)).toMatch(/^Upscaled 1 image; .*saved as images\/\d{8}T\d{6}-[0-9a-f]{8}-upscaled-1\.png$/su)
    expect(await readdir(join(dir, 'images'))).toEqual([expect.stringMatching(/-upscaled-1\.png$/u)])
    expect(store.saved).toHaveLength(1)
  })

  it('describes a Workspace image with the configured vision model, holding the lease with dsh-sd emptied', async () => {
    const { ctx, dir, fake, store } = await mount({ models: [{ name: 'chat-model', sizeVram: 1 }], config: { describeKeepAliveS: 30 } })
    fake.control.setLoaded('turbo')
    fake.ollama.setDescription('A small red square.')
    await writeFile(join(dir, 'photo.png'), png)
    const result = await runTool(ctx, {
      signal: never, callId: ToolCallId('call-2'), name: 'image_describe', arguments: { image: 'photo.png', question: 'What colour?' },
      agent: await chatAgent(ctx, 'chat-1'),
    })
    expect(result.isError).toBe(false)
    expect(toolText(result)).toBe('A small red square.')
    expect(fake.control.controlCalls).toEqual(['unload'])
    expect(fake.control.loaded()).toBeNull()
    const generates = fake.ollama.requests.filter(request => request.path === '/api/generate').map(request => request.body as Record<string, unknown>)
    expect(generates).toHaveLength(2)
    expect(generates[0]).toEqual({ model: 'chat-model', keep_alive: 0 })
    expect(generates[1]).toMatchObject({
      model: 'qwen3-vl:4b', stream: false, think: false, keep_alive: 30, options: { num_ctx: 8192, num_predict: 1536 }, prompt: 'What colour?',
    })
    expect(fake.lease.tickets).toEqual([])
    expect(store.saved).toEqual([])
    expect(await readdir(dir)).not.toContain('images')
  })
})
