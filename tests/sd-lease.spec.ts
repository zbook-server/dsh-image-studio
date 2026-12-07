import { afterEach, describe, expect, it, vi } from 'vitest'
import { GpuLeaseError } from '../src/backend.ts'
import type { SdLeaseId } from '../src/backend.ts'
import type { FetchLike } from '../src/http.ts'
import { SdLeaseClient } from '../src/sd-lease.ts'
import { FakeClock, fakeSdLease, settle } from './support.ts'
import type { FakeSdLeaseOptions } from './support.ts'

const TOKEN = 'tok-3f9a1c7e5b2d4c6a8e0f1a2b3c4d5e6f7a8b9c0'
const BASE = 'http://dsh-sd:7860'
const never = new AbortController().signal

const BUSY = 'The image server is busy with other image jobs. Try again in a few minutes.'
const SETUP = 'The image tools are not set up correctly on this machine; tell the user.'
const UNAVAILABLE = 'The image server is not reachable right now. Try again later, and tell the user if it keeps failing.'
const LOST = 'The image server took the GPU back before the image job finished. Try again.'

function setup(options: Partial<FakeSdLeaseOptions> & { waitTimeoutMs?: number; fetch?: (base: FetchLike) => FetchLike } = {}) {
  const clock = new FakeClock()
  const server = fakeSdLease({ token: TOKEN, clock, ...options })
  const warnings: string[] = []
  const client = (token = TOKEN) => new SdLeaseClient({
    baseURL: BASE, token, fetch: options.fetch?.(server.fetch) ?? server.fetch, clock,
    waitTimeoutMs: options.waitTimeoutMs ?? 300_000, heartbeatMs: 20_000, requestTimeoutMs: 15_000,
    warn: (message) => { warnings.push(message) },
  })
  return { clock, server, warnings, client }
}

async function failure(promise: Promise<unknown>): Promise<GpuLeaseError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(GpuLeaseError)
  return error as GpuLeaseError
}

/** Neither the token nor a full lease id may appear in model- or user-visible text, nor the token in logs. */
function expectSafe(texts: readonly string[], ids: readonly string[]): void {
  for (const text of texts) {
    expect(text).not.toContain(TOKEN)
    for (const id of ids) expect(text).not.toContain(id)
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe('SdLeaseClient.acquire', () => {
  it('takes a free GPU with one POST that carries the bearer token', async () => {
    const { client, server } = setup()
    const id = await client().acquire(never)
    expect(server.holder).toBe(id)
    expect(server.requests).toEqual([{ method: 'POST', path: '/lease', waitS: null, authorization: `Bearer ${TOKEN}` }])
  })

  it('grants two harnesses in arrival order: the second only after the first releases', async () => {
    const { client, server } = setup()
    const first = client()
    const second = client()
    const firstId = await first.acquire(never)
    let secondId: SdLeaseId | undefined
    const waiting = second.acquire(never).then((id) => { secondId = id })
    await vi.waitFor(() => { expect(server.waiting).toHaveLength(1) })
    await settle()
    expect(secondId).toBeUndefined()
    await first.release(firstId)
    await waiting
    expect(server.holder).toBe(secondId)
    expect(server.requests.map(request => `${request.method} ${request.waitS ?? ''}`)).toEqual([
      'POST ', 'POST ', 'GET 15', 'DELETE ',
    ])
  })

  it('gives each long poll a deadline of wait_s plus the request timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const { client, server } = setup({ pollMode: 'advance', waitTimeoutMs: 40_000 })
    server.fetch('http://dsh-sd:7860/lease', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => undefined)
    await settle()
    await failure(client().acquire(never))
    const polls = server.requests.filter(request => request.method === 'GET').map(request => request.waitS)
    expect(polls).toEqual(['15', '15', '10'])
    expect(timeout.mock.calls.map(call => call[0])).toEqual([15_000, 30_000, 30_000, 25_000, 15_000])
  })

  it('gives up after the wait timeout as busy and withdraws its ticket', async () => {
    const { client, server, warnings, clock } = setup({ pollMode: 'advance', waitTimeoutMs: 30_000 })
    const holder = await client().acquire(never)
    const error = await failure(client().acquire(never))
    expect([error.code, error.message]).toEqual(['busy', BUSY])
    expect(clock.now()).toBe(30_000)
    expect(server.tickets).toEqual([holder])
    expect(warnings).toEqual([expect.stringMatching(/^no dsh-sd lease within 30 s \(lease f00dfeed, position 1\)$/u)])
    expectSafe([error.message], [holder])
  })

  it('maps a waiter that dsh-sd dropped after lease_wait_max_s (410) to busy, not unavailable', async () => {
    const { client, server, warnings } = setup({ pollMode: 'advance', waitMaxMs: 20_000 })
    await client().acquire(never)
    const error = await failure(client().acquire(never))
    expect([error.code, error.message]).toEqual(['busy', BUSY])
    expect(server.waiting).toEqual([])
    expect(warnings).toEqual([expect.stringMatching(/^dsh-sd dropped lease f00dfeed while it waited \(410\)$/u)])
  })

  it('maps 401 to a setup error, never logging the token', async () => {
    const { client, warnings } = setup()
    const error = await failure(client('wrong-token').acquire(never))
    expect([error.code, error.message]).toEqual(['setup', SETUP])
    expect(warnings).toEqual([
      'dsh-sd at http://dsh-sd:7860 refused the bearer token read from the configured sdTokenFile (POST /lease answered 401)',
    ])
    expectSafe([error.message, ...warnings], [])
  })

  it('maps an unreachable dsh-sd to unavailable, with the address only in the log', async () => {
    const { client, server, warnings } = setup()
    server.setReachable(false)
    const error = await failure(client().acquire(never))
    expect([error.code, error.message]).toEqual(['unavailable', UNAVAILABLE])
    expect(error.message).not.toContain('dsh-sd:7860')
    expect(warnings).toEqual(['dsh-sd lease request POST /lease to http://dsh-sd:7860 failed: fetch failed (ECONNREFUSED)'])
  })

  it('maps an error status or an unexpected body to unavailable', async () => {
    const status = setup()
    status.server.force(503, { error: 'shutting down' })
    expect((await failure(status.client().acquire(never))).code).toBe('unavailable')
    expect(status.warnings).toEqual(['dsh-sd answered HTTP 503 to POST /lease'])

    const body = setup()
    body.server.force(200, { lease: 'x' })
    expect((await failure(body.client().acquire(never))).code).toBe('unavailable')
    expect(body.warnings).toEqual(['dsh-sd answered an unexpected body to POST /lease'])

    const text = setup({ fetch: () => () => Promise.resolve(new Response('<html>', { status: 200 })) })
    expect((await failure(text.client().acquire(never))).code).toBe('unavailable')

    const gone = setup()
    gone.server.force(410)
    expect((await failure(gone.client().acquire(never))).code).toBe('unavailable')
    expect(gone.warnings).toEqual(['dsh-sd answered 410 to POST /lease'])
  })

  it('withdraws its ticket when the poll fails after the ticket was created', async () => {
    let polls = 0
    const { client, server } = setup({
      fetch: base => (url, init) => {
        if ((init?.method ?? 'GET') === 'GET' && (polls += 1) === 1) return Promise.reject(new Error('connection reset'))
        return base(url, init)
      },
    })
    const holder = await client().acquire(never)
    expect((await failure(client().acquire(never))).code).toBe('unavailable')
    expect(server.tickets).toEqual([holder])
  })

  it('withdraws its ticket and rejects with the reason when cancelled while waiting', async () => {
    const { client, server } = setup()
    const holder = await client().acquire(never)
    const controller = new AbortController()
    const reason = new Error('user closed the editor')
    const waiting = client().acquire(controller.signal)
    await vi.waitFor(() => { expect(server.waiting).toHaveLength(1) })
    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
    await vi.waitFor(() => { expect(server.tickets).toEqual([holder]) })
  })
})

describe('SdLeaseClient.hold', () => {
  it('renews the lease every heartbeat interval until stopped', async () => {
    const { client, server, clock } = setup()
    const sd = client()
    const id = await sd.acquire(never)
    const held = sd.hold(id)
    await clock.advance(20_000)
    await clock.advance(20_000)
    const beats = server.requests.filter(request => request.method === 'GET')
    expect(beats).toEqual([
      { method: 'GET', path: `/lease/${id}`, waitS: '0', authorization: `Bearer ${TOKEN}` },
      { method: 'GET', path: `/lease/${id}`, waitS: '0', authorization: `Bearer ${TOKEN}` },
    ])
    await held.stop()
    await clock.advance(60_000)
    expect(server.requests.filter(request => request.method === 'GET')).toHaveLength(2)
    expect(clock.pending).toBe(0)
    expect(held.signal.aborted).toBe(false)
  })

  it('aborts its signal as lost when dsh-sd expired the lease (410), and stops beating', async () => {
    const { client, server, clock, warnings } = setup()
    const sd = client()
    const id = await sd.acquire(never)
    const held = sd.hold(id)
    server.drop(id)
    await clock.advance(20_000)
    expect(held.signal.aborted).toBe(true)
    const reason: unknown = held.signal.reason
    expect(reason).toBeInstanceOf(GpuLeaseError)
    expect([(reason as GpuLeaseError).code, (reason as GpuLeaseError).message]).toEqual(['lost', LOST])
    expect(warnings).toEqual(['dsh-sd ended lease f00dfeed before its job finished (410 on renewal)'])
    expect(clock.pending).toBe(0)
    await held.stop()
    expectSafe([LOST, ...warnings], [id])
  })

  it('aborts its signal as a setup error on 401', async () => {
    const { client, server, clock } = setup()
    const sd = client()
    const held = sd.hold(await sd.acquire(never))
    server.force(401)
    await clock.advance(20_000)
    expect((held.signal.reason as GpuLeaseError).code).toBe('setup')
  })

  it('keeps beating after a failed renewal and logs it', async () => {
    const { client, server, clock, warnings } = setup()
    const sd = client()
    const held = sd.hold(await sd.acquire(never))
    server.setReachable(false)
    await clock.advance(20_000)
    server.setReachable(true)
    await clock.advance(20_000)
    expect(held.signal.aborted).toBe(false)
    expect(server.requests.filter(request => request.method === 'GET')).toHaveLength(2)
    expect(warnings).toHaveLength(1)
    await held.stop()
  })

  it('stop aborts an in-flight renewal and waits for it to settle', async () => {
    let started = false
    const { client, clock, warnings } = setup({
      fetch: base => (url, init) => {
        if ((init?.method ?? 'GET') !== 'GET') return base(url, init)
        started = true
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('aborted renewal')) }, { once: true })
        })
      },
    })
    const sd = client()
    const held = sd.hold(await sd.acquire(never))
    await clock.advance(20_000)
    expect(started).toBe(true)
    await held.stop()
    expect(held.signal.aborted).toBe(false)
    expect(warnings).toEqual([])
    expect(clock.pending).toBe(0)
  })
  it('schedules no further renewal when one that was in flight at stop succeeds', async () => {
    const answer = Promise.withResolvers<Response>()
    const { client, clock } = setup({
      fetch: base => (url, init) => (init?.method ?? 'GET') === 'GET' ? answer.promise : base(url, init),
    })
    const sd = client()
    const id = await sd.acquire(never)
    const held = sd.hold(id)
    await clock.advance(20_000)
    const stopped = held.stop()
    answer.resolve(Response.json({ id, granted: true, position: 0, ttl_s: 60 }))
    await stopped
    expect(clock.pending).toBe(0)
    expect(held.signal.aborted).toBe(false)
  })
})

describe('SdLeaseClient.release', () => {
  it('releases the lease and treats an already ended lease as released', async () => {
    const { client, server, warnings } = setup()
    const sd = client()
    const id = await sd.acquire(never)
    await sd.release(id)
    expect(server.tickets).toEqual([])
    await sd.release(id)
    expect(warnings).toEqual([])
    expect(server.requests.at(-1)).toEqual({ method: 'DELETE', path: `/lease/${id}`, waitS: null, authorization: `Bearer ${TOKEN}` })
  })

  it('never throws; a failed release is logged and left to dsh-sd expiry', async () => {
    const { client, server, warnings } = setup()
    const sd = client()
    const id = await sd.acquire(never)
    server.setReachable(false)
    await expect(sd.release(id)).resolves.toBeUndefined()
    expect(warnings).toEqual([
      'dsh-sd lease request DELETE lease f00dfeed to http://dsh-sd:7860 failed: fetch failed (ECONNREFUSED)',
      'could not release dsh-sd lease f00dfeed; dsh-sd expires it after its lease_ttl_s',
    ])
    expectSafe(warnings, [id])
  })
})
