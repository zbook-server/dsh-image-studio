/** Shared fakes for the image-studio suites. */
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId, AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ToolExecutionInput, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { SdModelSet } from '../src/backend.ts'
import type { Clock } from '../src/clock.ts'
import type { FetchLike } from '../src/http.ts'
import { pngSize } from '../src/raster.ts'
import { requireSharp } from '../src/sharp.ts'

/** Let every queued promise reaction run, including reactions they queue. */
export function settle(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

/** One timer of {@link FakeClock}. */
export interface FakeTimer {
  readonly at: number
  readonly callback: () => void
  cancelled: boolean
}

/**
 * Deterministic clock. Time moves only through `advance` and `sleep`; both run
 * the timers that fall due, earliest first, each at its due time.
 */
export class FakeClock implements Clock {
  time = 0
  readonly timers: FakeTimer[] = []

  now(): number {
    return this.time
  }

  /** Advance by `ms` at once; rejects with the signal's reason when it aborts before the advance settles. */
  async sleep(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    await this.advance(ms)
    signal.throwIfAborted()
  }

  setTimer(callback: () => void, ms: number): () => void {
    const timer: FakeTimer = { at: this.time + ms, callback, cancelled: false }
    this.timers.push(timer)
    return () => { timer.cancelled = true }
  }

  /** Timers that are neither fired nor cancelled. */
  get pending(): number {
    return this.timers.filter(timer => !timer.cancelled).length
  }

  /**
   * Move time forward by `ms`, firing each due timer at its due time in due
   * order (ties in creation order) and settling promise work after each.
   * @param ms - distance to move.
   */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms
    for (;;) {
      const due = this.timers.filter(timer => !timer.cancelled && timer.at <= target)
      if (due.length === 0) break
      const next = due.reduce((earliest, timer) => timer.at < earliest.at ? timer : earliest)
      this.timers.splice(this.timers.indexOf(next), 1)
      this.time = Math.max(this.time, next.at)
      next.callback()
      await settle()
    }
    this.time = Math.max(this.time, target)
    await settle()
  }
}

/** The signal of a fetch call, if any. */
function signalOf(init: RequestInit | undefined): AbortSignal | undefined {
  return init?.signal ?? undefined
}

/** One model Ollama reports as loaded. */
export interface OllamaModelSpec {
  readonly name: string
  /** Bytes in VRAM; 0 = a CPU-only model (for example the embedder with num_gpu 0). */
  readonly sizeVram?: number | undefined
  /** `/api/ps` polls after the unload request during which the model is still listed (a streaming reply). */
  readonly busyPolls?: number
}

/**
 * Fake Ollama: `/api/ps` lists models; `/api/generate {keep_alive: 0}` unloads a
 * model once it has been listed `busyPolls` more times, and `/api/generate`
 * with `images` answers as the vision model with the configured description.
 * @param models - initially loaded models.
 * @returns the fetch function, the request log, and controls.
 */
export function fakeOllama(models: readonly OllamaModelSpec[]) {
  const loaded = new Map<string, { spec: OllamaModelSpec; remaining: number | undefined }>()
  const load = (spec: OllamaModelSpec): void => { loaded.set(spec.name, { spec, remaining: undefined }) }
  models.forEach(load)
  const requests: { method: string; path: string; body: unknown }[] = []
  /** Model names each answered `/api/ps` listed, in request order. */
  const listings: string[][] = []
  let reachable = true
  let psStatus = 200
  let generateStatus = 200
  let psBody: unknown
  let polls = 0
  let afterPs: ((poll: number) => void) | undefined
  let description = 'A red square.'
  const fetch: FetchLike = (url, init) => {
    const { pathname } = new URL(url)
    const method = init?.method ?? 'GET'
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    requests.push({ method, path: pathname, body })
    const signal = signalOf(init)
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error)
    if (!reachable) return Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))
    if (method === 'GET' && pathname === '/api/ps') {
      if (psStatus !== 200) return Promise.resolve(new Response('upstream error', { status: psStatus }))
      if (psBody !== undefined) return Promise.resolve(Response.json(psBody))
      polls += 1
      for (const [name, entry] of loaded) {
        if (entry.remaining === undefined) continue
        if (entry.remaining <= 0) loaded.delete(name)
        else entry.remaining -= 1
      }
      const listed = [...loaded.values()].map(({ spec }) => ({
        name: spec.name, model: spec.name, ...(spec.sizeVram === undefined ? {} : { size_vram: spec.sizeVram }),
      }))
      listings.push(listed.map(model => model.name))
      afterPs?.(polls)
      return Promise.resolve(Response.json({ models: listed }))
    }
    if (method === 'POST' && pathname === '/api/generate') {
      if (generateStatus !== 200) return Promise.resolve(new Response('refused', { status: generateStatus }))
      const name = typeof body === 'object' && body !== null && 'model' in body && typeof body.model === 'string' ? body.model : ''
      if (typeof body === 'object' && body !== null && 'images' in body) {
        return Promise.resolve(Response.json({ model: name, response: description, thinking: 'Let me look.', done: true, done_reason: 'stop', eval_count: 12 }))
      }
      const entry = loaded.get(name)
      if (entry !== undefined && entry.remaining === undefined) entry.remaining = entry.spec.busyPolls ?? 0
      return Promise.resolve(Response.json({ model: name, done: true, done_reason: 'unload' }))
    }
    return Promise.resolve(new Response('not found', { status: 404 }))
  }
  return {
    fetch,
    requests,
    listings,
    setReachable(value: boolean): void { reachable = value },
    /** Another request used the model: Ollama now applies that request's keep_alive, so our unload is undone. */
    touch(name: string): void {
      const entry = loaded.get(name)
      if (entry !== undefined) entry.remaining = undefined
    },
    setPsStatus(status: number): void { psStatus = status },
    setPsBody(value: unknown): void { psBody = value },
    setGenerateStatus(status: number): void { generateStatus = status },
    /** The answer of the next vision requests. */
    setDescription(text: string): void { description = text },
    forget(name: string): void { loaded.delete(name) },
    load,
    onPoll(callback: (poll: number) => void): void { afterPs = callback },
  }
}

/** One request the fake dsh-sd received. */
export interface SdLeaseRequest {
  readonly method: string
  readonly path: string
  readonly waitS: string | null
  readonly authorization: string | null
}

interface FakeTicket {
  readonly id: string
  readonly created: number
  granted: boolean
}

/** Options of {@link fakeSdLease}. */
export interface FakeSdLeaseOptions {
  readonly token: string
  readonly clock: FakeClock
  /**
   * How a long poll of a waiting ticket behaves: `block` waits (in real time)
   * until the ticket is granted or dropped; `advance` moves the fake clock by
   * `wait_s` and answers at once.
   */
  readonly pollMode?: 'block' | 'advance'
  /** dsh-sd `lease_wait_max_s` in ms: a poll of a ticket that waited longer drops it and answers 410. */
  readonly waitMaxMs?: number
}

/**
 * Fake dsh-sd lease routes (the dsh-sd project's sd_control.py): FIFO tickets, long
 * polls, release, bearer token. Several clients may share one fake, as the
 * three harnesses share one dsh-sd.
 * @param options - token, clock and long-poll behavior.
 * @returns the fetch function, the request log, and controls.
 */
export function fakeSdLease(options: FakeSdLeaseOptions) {
  const { token, clock, pollMode = 'block', waitMaxMs = Number.POSITIVE_INFINITY } = options
  const tickets = new Map<string, FakeTicket>()
  const queue: string[] = []
  const requests: SdLeaseRequest[] = []
  let holder: string | undefined
  let created = 0
  let reachable = true
  let forcedStatus: number | undefined
  let forcedBody: unknown
  let changed = Promise.withResolvers<undefined>()

  const notify = (): void => {
    changed.resolve(undefined)
    changed = Promise.withResolvers<undefined>()
  }
  const grantNext = (): void => {
    if (holder === undefined && queue.length > 0) {
      const id = queue.shift() as string
      const ticket = tickets.get(id) as FakeTicket
      ticket.granted = true
      holder = id
    }
    notify()
  }
  const end = (id: string): void => {
    tickets.delete(id)
    if (holder === id) holder = undefined
    else queue.splice(queue.indexOf(id), 1)
    grantNext()
  }
  const body = (ticket: FakeTicket): Response => Response.json({
    id: ticket.id, granted: ticket.granted, position: ticket.granted ? 0 : queue.indexOf(ticket.id) + 1, ttl_s: 60,
  })
  const gone = (id: string): Response => Response.json({ error: `lease ${id} is unknown, released or expired` }, { status: 410 })

  const poll = async (id: string, waitS: number, signal: AbortSignal | undefined): Promise<Response> => {
    let ticket = tickets.get(id)
    if (ticket === undefined) return gone(id)
    if (!ticket.granted && clock.now() - ticket.created > waitMaxMs) {
      end(id)
      return gone(id)
    }
    if (!ticket.granted && waitS > 0) {
      if (pollMode === 'advance') {
        await clock.advance(waitS * 1000)
      } else {
        while (ticket !== undefined && !ticket.granted) {
          const aborted = Promise.withResolvers<never>()
          const onAbort = (): void => { aborted.reject(signal?.reason as Error) }
          signal?.addEventListener('abort', onAbort, { once: true })
          try {
            await Promise.race([changed.promise, aborted.promise])
          } finally {
            signal?.removeEventListener('abort', onAbort)
          }
          ticket = tickets.get(id)
        }
      }
      ticket = tickets.get(id)
      if (ticket === undefined) return gone(id)
    }
    return body(ticket)
  }

  const fetch: FetchLike = async (url, init) => {
    const parsed = new URL(url)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    requests.push({ method, path: parsed.pathname, waitS: parsed.searchParams.get('wait_s'), authorization: headers.get('authorization') })
    const signal = signalOf(init)
    if (signal?.aborted === true) throw signal.reason as Error
    if (!reachable) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    if (forcedStatus !== undefined) return Response.json(forcedBody ?? { error: 'forced' }, { status: forcedStatus })
    if (headers.get('authorization') !== `Bearer ${token}`) {
      return Response.json({ error: 'missing or wrong bearer token' }, { status: 401 })
    }
    const path = parsed.pathname
    if (method === 'POST' && path === '/lease') {
      created += 1
      const ticket: FakeTicket = { id: `f00dfeed${String(created).padStart(24, '0')}`, created: clock.now(), granted: false }
      tickets.set(ticket.id, ticket)
      queue.push(ticket.id)
      grantNext()
      return body(ticket)
    }
    if (path.startsWith('/lease/')) {
      const id = path.slice('/lease/'.length)
      if (method === 'GET') return await poll(id, Number(parsed.searchParams.get('wait_s') ?? '0'), signal)
      if (method === 'DELETE') {
        if (!tickets.has(id)) return gone(id)
        end(id)
        return Response.json({ id, released: true })
      }
    }
    return Response.json({ error: 'not found' }, { status: 404 })
  }

  return {
    fetch,
    requests,
    /** The granted ticket's id. */
    get holder(): string | undefined { return holder },
    /** Ids of tickets that wait, in grant order. */
    get waiting(): readonly string[] { return [...queue] },
    /** Every live ticket id. */
    get tickets(): readonly string[] { return [...tickets.keys()] },
    /** Expire or drop a ticket as dsh-sd's reaper does. */
    drop(id: string): void { end(id) },
    setReachable(value: boolean): void { reachable = value },
    /** Answer every request with `status` (and `body`), or stop doing so with `undefined`. */
    force(status: number | undefined, value?: unknown): void {
      forcedStatus = status
      forcedBody = value
    },
  }
}

/**
 * A solid-colour PNG fixture.
 * @param width - pixels.
 * @param height - pixels.
 * @returns PNG bytes.
 */
export async function solidPng(width: number, height: number): Promise<Uint8Array> {
  const sharp = requireSharp()
  return new Uint8Array(await sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer())
}

/** Base URL of the fake dsh-sd control server. */
export const SD_CONTROL_URL = 'http://dsh-sd:7860'

/** One request {@link fakeSdControl} received. */
export interface SdControlRequest {
  readonly method: string
  /** Origin and path, without the query. */
  readonly url: string
  readonly body: Record<string, unknown> | undefined
  readonly authorization: string | null
  readonly lease: string | null
}

/** Options of {@link fakeSdControl}. */
export interface FakeSdControlOptions {
  /** The bearer token every route except `GET /health` requires. */
  readonly token: string
  /** The granted lease `/model` and the forwarded routes require in `X-Dsh-Sd-Lease`. */
  readonly lease: string
}

/** Produces a job's PNG, or an Error for a failed job, from the loaded set, the path and the body. */
export type SdJobHandler = (set: SdModelSet, path: string, body: Record<string, unknown>) => Uint8Array | Error

/**
 * Fake dsh-sd (the dsh-sd project's sd_control.py) for one granted lease: `/health`
 * without a token; 401 for a wrong bearer token; 409 without the lease header
 * and 410 for another or an ended lease on `/model`, `/unload` and the forwarded sd-server routes, which the loaded set
 * serves (503 when none is).
 * An `img_gen` job answers `generating` on its first poll, then its handler's
 * result.
 * @param options - the accepted token and lease.
 * @param handler - produces each job's result.
 * @returns fetch, the request log, and controls.
 */
export function fakeSdControl(options: FakeSdControlOptions, handler: SdJobHandler) {
  let loaded: SdModelSet | null = null
  let reachable = true
  let leaseEnded = false
  let loadFailure: string | undefined
  let loadsHang = false
  let jobsStall = false
  let nextJob = 0
  const controlCalls: string[] = []
  const requests: SdControlRequest[] = []
  const answers = new Map<string, () => Response>()
  const jobs = new Map<string, { result: Uint8Array | Error; polls: number }>()
  const pngJson = (png: Uint8Array) => ({ index: 0, b64_json: Buffer.from(png).toString('base64') })

  const load = (body: Record<string, unknown> | undefined, signal: AbortSignal | undefined): Promise<Response> => {
    const name = body?.name
    controlCalls.push(`model ${String(name)}`)
    if (loadsHang) {
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
      })
    }
    if (loadFailure !== undefined) {
      loaded = null
      return Promise.resolve(Response.json({ error: loadFailure }, { status: 502 }))
    }
    if (name !== 'turbo' && name !== 'klein') return Promise.resolve(Response.json({ error: `unknown model '${String(name)}'` }, { status: 400 }))
    loaded = name
    return Promise.resolve(Response.json({ loaded }))
  }

  const forward = (set: SdModelSet, path: string, body: Record<string, unknown> | undefined): Response => {
    if (path === '/sdcpp/v1/img_gen' && body !== undefined) {
      nextJob += 1
      const id = `job-${nextJob}`
      jobs.set(id, { result: handler(set, path, body), polls: 0 })
      return Response.json({ id, kind: 'img_gen', status: 'queued', poll_url: `/sdcpp/v1/jobs/${id}` }, { status: 202 })
    }
    if (path === '/sdcpp/v1/upscale' && body !== undefined) {
      const result = handler(set, path, body)
      return result instanceof Error
        ? Response.json({ error: result.message }, { status: 400 })
        : Response.json({ images: [pngJson(result)], scale: 4 })
    }
    if (/^\/sdcpp\/v1\/jobs\/[^/]+\/cancel$/u.test(path)) return Response.json({ status: 'cancelled' })
    const jobId = /^\/sdcpp\/v1\/jobs\/([^/]+)$/u.exec(path)?.[1]
    const job = jobId === undefined ? undefined : jobs.get(jobId)
    if (job === undefined) return new Response('not found', { status: 404 })
    job.polls += 1
    if (jobsStall || job.polls === 1) return Response.json({ status: 'generating' })
    if (job.result instanceof Error) {
      return Response.json({ status: 'failed', error: { code: 'generation_failed', message: job.result.message } })
    }
    return Response.json({ status: 'completed', result: { output_format: 'png', images: [pngJson(job.result)] } })
  }

  const fetch: FetchLike = (url, init) => {
    const parsed = new URL(url)
    const path = parsed.pathname
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    const lease = headers.get('x-dsh-sd-lease')
    requests.push({ method, url: `${parsed.origin}${path}`, body, authorization: headers.get('authorization'), lease })
    const signal = signalOf(init)
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error)
    if (!reachable) {
      return Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND dsh-sd'), { code: 'ENOTFOUND' }) }))
    }
    const answer = answers.get(path)
    if (answer !== undefined) return Promise.resolve(answer())
    if (path === '/health') {
      controlCalls.push('health')
      return Promise.resolve(Response.json({ loaded, busy: false, pid: loaded === null ? null : 42, lease: { held: true, waiting: 0 } }))
    }
    if (headers.get('authorization') !== `Bearer ${options.token}`) {
      return Promise.resolve(Response.json({ error: 'missing or wrong bearer token' }, { status: 401 }))
    }
    if (lease === null) return Promise.resolve(Response.json({ error: 'this request needs the GPU lease' }, { status: 409 }))
    if (lease !== options.lease || leaseEnded) {
      return Promise.resolve(Response.json({ error: `lease ${lease} is unknown, released or expired` }, { status: 410 }))
    }
    if (path === '/model' && method === 'POST') return load(body, signal)
    if (path === '/unload' && method === 'POST') {
      controlCalls.push('unload')
      loaded = null
      return Promise.resolve(Response.json({ loaded: null }))
    }
    if (loaded === null) {
      return Promise.resolve(Response.json({ error: 'no model is loaded; POST /model {"name": ...} first' }, { status: 503 }))
    }
    return Promise.resolve(forward(loaded, path, body))
  }

  return {
    fetch,
    controlCalls,
    requests,
    loaded(): SdModelSet | null { return loaded },
    setLoaded(value: SdModelSet | null): void { loaded = value },
    setReachable(value: boolean): void { reachable = value },
    failLoadsWith(message: string): void { loadFailure = message },
    hangLoads(): void { loadsHang = true },
    stallJobs(): void { jobsStall = true },
    /** The sd-server child exits: forwarded routes answer 503. */
    crashChild(): void { loaded = null },
    /** dsh-sd ends the lease (expiry or release): leased routes answer 410. */
    endLease(): void { leaseEnded = true },
    /** Answer every request to `path` with `respond()`, before the token and lease checks. */
    answer(path: string, respond: () => Response): void { answers.set(path, respond) },
  }
}

/** Ollama base URL of {@link fakeImageHost}. */
export const OLLAMA_URL = 'http://ollama:11434'

/**
 * The dsh-sd lease routes, the dsh-sd control routes and Ollama behind one
 * fetch, routed by origin and path as the plugin's two base URLs reach them.
 * The control routes accept whichever lease the lease routes granted.
 * @param token - the bearer token dsh-sd accepts.
 * @param handler - produces each sd-server job's result.
 * @param models - models Ollama reports as loaded.
 * @returns the fetch function and the three fakes.
 */
export function fakeImageHost(token: string, handler: SdJobHandler, models: readonly OllamaModelSpec[] = []) {
  const lease = fakeSdLease({ token, clock: new FakeClock() })
  const control = fakeSdControl({ token, get lease() { return lease.holder ?? '' } }, handler)
  const ollama = fakeOllama(models)
  const fetch: FetchLike = (url, init) => {
    const { origin, pathname } = new URL(url)
    if (origin === OLLAMA_URL) return ollama.fetch(url, init)
    if (pathname === '/lease' || pathname.startsWith('/lease/')) return lease.fetch(url, init)
    return control.fetch(url, init)
  }
  return { fetch, lease, control, ollama }
}

/** One `/api/generate` request the fake vision model received. */
export interface VisionRequest {
  readonly path: string
  readonly body: Record<string, unknown>
}

/**
 * What the fake vision model answers: a 200 body (`response` plus Ollama's optional `thinking`, `done_reason` and
 * `eval_count`), an error status with Ollama's `{error}` body, a 200 body that is not JSON (`raw`), or no connection.
 */
export type VisionAnswer =
  | { readonly response: string; readonly thinking?: string; readonly doneReason?: string; readonly evalCount?: number }
  | { readonly status: number; readonly error: string }
  | { readonly raw: string }
  | 'unreachable'

/**
 * Fake Ollama `/api/generate` for the vision model.
 * @param answer - what every request is answered with.
 * @returns the fetch function and the requests it saw.
 */
export function fakeVision(answer: VisionAnswer) {
  const requests: VisionRequest[] = []
  const fetch: FetchLike = (url, init) => {
    requests.push({ path: new URL(url).pathname, body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown> })
    if (answer === 'unreachable') return Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))
    if ('raw' in answer) return Promise.resolve(new Response(answer.raw, { status: 200 }))
    if ('status' in answer) return Promise.resolve(Response.json({ error: answer.error }, { status: answer.status }))
    return Promise.resolve(Response.json({
      model: 'qwen3-vl:4b', response: answer.response, done: true,
      ...answer.thinking === undefined ? {} : { thinking: answer.thinking },
      ...answer.doneReason === undefined ? {} : { done_reason: answer.doneReason },
      ...answer.evalCount === undefined ? {} : { eval_count: answer.evalCount },
    }))
  }
  return { fetch, requests }
}

/** In-memory attachment store that keeps saved images by content digest; `failSaves` makes `saveImage` reject. */
export class MemoryStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1e8, maxImagesPerMessage: 20, maxMessageImageBytes: 1e9, maxImagePixels: 1e8, maxImageDimension: 8192,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
  }
  readonly saved: SaveImageAttachment[] = []
  /** The error the next `saveImage` calls reject with. */
  failSaves: Error | undefined
  private readonly bytes = new Map<string, Uint8Array>()

  validateImage(): Promise<void> {
    return Promise.resolve()
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    if (this.failSaves !== undefined) throw this.failSaves
    const { width, height } = await pngSize(input.data)
    const id = `sha256:${createHash('sha256').update(input.data).digest('hex')}`
    this.bytes.set(id, input.data)
    this.saved.push(input)
    return {
      attachmentId: AttachmentId(id), mediaType: input.mediaType, bytes: input.data.byteLength, width, height,
      ...input.name === undefined ? {} : { name: input.name },
    }
  }

  /** Keep `data` under `ref`, as if an earlier message had admitted it. */
  put(ref: ImageAttachmentRef, data: Uint8Array): void {
    this.bytes.set(String(ref.attachmentId), data)
  }

  readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error)
    const data = this.bytes.get(String(ref.attachmentId))
    return data === undefined
      ? Promise.reject(new Error(`ENOENT: no such file, open '/data/attachments/v1/images/${String(ref.attachmentId)}'`))
      : Promise.resolve({ ref, data })
  }
}

/**
 * Mount upstream's tool runtime with its prerequisites (session store and projections, system prompt, the native
 * root tool registry) on a test Context, plus an in-memory Session data provider for {@link chatAgent}.
 * @param ctx - the test Context.
 */
export async function mountToolRuntime(ctx: Context): Promise<void> {
  await mountAgentLoopTestDependencies(ctx)
}

/**
 * Mount upstream's file services the way the dsh web profile does: the sandbox policy and the sandboxed local
 * filesystem (`ctx.fs`).
 * @param ctx - the test Context.
 * @param root - the fallback workspace root and the filesystem's cwd.
 */
export async function mountFiles(ctx: Context, root: string): Promise<void> {
  if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: root })
  await ctx.plugin(SandboxedFileSystem, { cwd: root })
}

/** A Context with upstream's in-memory Session data provider, which {@link chatAgent} creates its Sessions from. */
let sessionContext: Promise<Context> | undefined
function memorySessions(): Promise<Context> {
  return sessionContext ??= (async () => {
    const holder = new Context()
    await holder.plugin(MemorySessionDataService)
    return holder
  })()
}

/**
 * A chat Agent test double over a real, unpublished Session (upstream's testkit).
 * @param ctx - the Context the Agent belongs to.
 * @param rawId - the chat's session id.
 * @returns an Agent carrying `id`, `session` and `ctx`, which is all the image tools read.
 */
export async function chatAgent(ctx: Context, rawId: string): Promise<Agent> {
  const id = SessionId(rawId)
  const session = await createUnpublishedSession(await memorySessions(), {
    id, header: { version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false },
  })
  return { id, session, ctx } as unknown as Agent
}

/**
 * Run one tool call through upstream's execution pipeline (`@deepseek-ai/dsh-tool-testkit`).
 * @param ctx - the Context the tools are registered on.
 * @param input - the call.
 * @returns the call's result.
 */
export function runTool(ctx: Context, input: ToolExecutionInput): Promise<ToolExecutionResult> {
  return executeToolFixture(ctx, input)
}

/**
 * The tool schemas the model would see.
 * @param ctx - the Context the tools are registered on.
 * @returns name, description and parameters of every registered tool.
 */
export function toolSchemas(ctx: Context): { name: string; description: string; parameters: Record<string, unknown> }[] {
  return ctx.tools.getAll().map(({ name, description, parameters }) => ({ name, description, parameters }))
}

/**
 * @param result - a tool result.
 * @returns its text blocks joined by newlines.
 */
export function toolText(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}
