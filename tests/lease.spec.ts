import { describe, expect, it, vi } from 'vitest'
import type { SdLeaseId, SdTarget } from '../src/backend.ts'
import { GpuLeaseError } from '../src/backend.ts'
import { GpuLease } from '../src/lease.ts'
import type { LeaseState } from '../src/lease.ts'
import { OllamaGpu } from '../src/ollama.ts'
import { SdLeaseClient } from '../src/sd-lease.ts'
import { FakeClock, fakeOllama, fakeSdLease, settle } from './support.ts'
import type { FakeSdLeaseOptions, OllamaModelSpec } from './support.ts'

const TOKEN = 'tok-9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0'
const never = new AbortController().signal
const CHAT = { name: 'qwen3.5:4b-dsh', sizeVram: 3_400_000_000 }

/** A lease-bound backend as Task 8's sd.cpp backend provides it: it knows its lease id. */
interface BoundBackend {
  readonly lease: SdLeaseId
  readonly activate: (target: SdTarget, signal: AbortSignal) => Promise<void>
}

type FakeSd = ReturnType<typeof fakeSdLease>
type FakeOllama = ReturnType<typeof fakeOllama>

function harness(clock: FakeClock, server: FakeSd, ollama: FakeOllama, ollamaTimeoutMs = 60_000) {
  const warnings: string[] = []
  const warn = (message: string): void => { warnings.push(message) }
  const activations: { lease: SdLeaseId; target: SdTarget }[] = []
  const sd = new SdLeaseClient({
    baseURL: 'http://dsh-sd:7860', token: TOKEN, fetch: server.fetch, clock,
    waitTimeoutMs: 120_000, heartbeatMs: 20_000, requestTimeoutMs: 15_000, warn,
  })
  const gpu = new OllamaGpu({
    baseURL: 'http://ollama:11434', fetch: ollama.fetch, clock, timeoutMs: ollamaTimeoutMs, repeatMs: 5000,
    pollIntervalMs: 500, requestTimeoutMs: 10_000, warn,
  })
  const lease = new GpuLease<BoundBackend>({
    ollama: gpu, sd, warn,
    bind: lease => ({
      lease,
      activate: (target) => {
        activations.push({ lease, target })
        return Promise.resolve()
      },
    }),
  })
  return { lease, warnings, activations }
}

function setup(models: readonly OllamaModelSpec[] = [], options: { ollamaTimeoutMs?: number } & Partial<FakeSdLeaseOptions> = {}) {
  const clock = new FakeClock()
  const server = fakeSdLease({ token: TOKEN, clock, ...options })
  const ollama = fakeOllama(models)
  return { clock, server, ollama, ...harness(clock, server, ollama, options.ollamaTimeoutMs) }
}

async function failure(promise: Promise<unknown>): Promise<GpuLeaseError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(GpuLeaseError)
  return error as GpuLeaseError
}

/** A job that waits until `gate` resolves or its signal aborts. */
function gated(gate: Promise<void>, log?: string[], name = 'job') {
  return async (signal: AbortSignal): Promise<string> => {
    log?.push(`${name}:start`)
    const aborted = Promise.withResolvers<never>()
    signal.addEventListener('abort', () => { aborted.reject(new Error(`${name} saw the abort`)) }, { once: true })
    await Promise.race([gate, aborted.promise])
    log?.push(`${name}:end`)
    return name
  }
}

describe('GPU lease', () => {
  it('takes the dsh-sd lease, frees Ollama, activates with the lease-bound backend, runs, then releases', async () => {
    const { lease, server, ollama, activations } = setup([{ ...CHAT, busyPolls: 1 }])
    const states: LeaseState[] = []
    let seen: { lease: SdLeaseId; holder: string | undefined; ollama: number } | undefined
    const value = await lease.run('turbo', (_signal, backend) => {
      seen = { lease: backend.lease, holder: server.holder, ollama: ollama.requests.length }
      return Promise.resolve('png')
    }, { signal: never, onState: (state) => { states.push(state) } })
    expect(value).toBe('png')
    expect(states).toEqual(['queued', 'freeing', 'loading', 'running'])
    expect(seen?.holder).toBe(seen?.lease)
    expect(activations).toEqual([{ lease: seen?.lease, target: 'turbo' }])
    expect(ollama.requests.map(request => request.path)).toEqual(['/api/ps', '/api/generate', '/api/ps', '/api/ps'])
    expect(seen?.ollama).toBe(4)
    expect(server.requests.map(request => request.method)).toEqual(['POST', 'DELETE'])
    expect(server.tickets).toEqual([])
    expect(lease.queued).toBe(0)
  })

  it('passes the none target to activate after freeing Ollama', async () => {
    const { lease, ollama, activations } = setup([CHAT])
    const states: LeaseState[] = []
    const value = await lease.run('none', (_signal, backend) => Promise.resolve(backend.lease), {
      signal: never, onState: (state) => { states.push(state) },
    })
    expect(states).toEqual(['queued', 'freeing', 'loading', 'running'])
    expect(activations).toEqual([{ lease: value, target: 'none' }])
    expect(ollama.requests.filter(request => request.path === '/api/generate').map(request => request.body)).toEqual([{ model: CHAT.name, keep_alive: 0 }])
  })

  it('runs one harness\'s jobs one at a time in arrival order, with one dsh-sd ticket at a time', async () => {
    const { lease, server, activations } = setup()
    const order: string[] = []
    const gate = Promise.withResolvers<undefined>()
    const tickets: number[] = []
    const track = <T>(job: (signal: AbortSignal) => Promise<T>) => (signal: AbortSignal): Promise<T> => {
      tickets.push(server.tickets.length)
      return job(signal)
    }
    const first = lease.run('turbo', track(gated(gate.promise, order, 'first')), { signal: never })
    const second = lease.run('klein', track(() => { order.push('second'); return Promise.resolve('second') }), { signal: never })
    const third = lease.run('any', track(() => { order.push('third'); return Promise.resolve('third') }), { signal: never })
    await vi.waitFor(() => { expect(order).toEqual(['first:start']) })
    expect(lease.queued).toBe(3)
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(1)
    gate.resolve(undefined)
    await expect(Promise.all([first, second, third])).resolves.toEqual(['first', 'second', 'third'])
    expect(order).toEqual(['first:start', 'first:end', 'second', 'third'])
    expect(activations.map(activation => activation.target)).toEqual(['turbo', 'klein', 'any'])
    expect(new Set(activations.map(activation => activation.lease)).size).toBe(3)
    expect(tickets).toEqual([1, 1, 1])
  })

  it('serializes two harnesses through dsh-sd: the second job starts only after the first released', async () => {
    const { clock, server, ollama, lease: alice } = setup()
    const { lease: bob } = harness(clock, server, ollama)
    const order: string[] = []
    const gate = Promise.withResolvers<undefined>()
    const first = alice.run('klein', gated(gate.promise, order, 'alice'), { signal: never })
    await vi.waitFor(() => { expect(order).toEqual(['alice:start']) })
    const states: LeaseState[] = []
    const second = bob.run('turbo', () => { order.push('bob'); return Promise.resolve('x') }, {
      signal: never, onState: (state) => { states.push(state) },
    })
    await vi.waitFor(() => { expect(server.waiting).toHaveLength(1) })
    await settle()
    expect(order).toEqual(['alice:start'])
    expect(states).toEqual(['queued'])
    gate.resolve(undefined)
    await Promise.all([first, second])
    expect(order).toEqual(['alice:start', 'alice:end', 'bob'])
    expect(states).toEqual(['queued', 'freeing', 'loading', 'running'])
    expect(server.tickets).toEqual([])
  })

  it('renews the lease while Ollama is still releasing and while the job runs, and stops after', async () => {
    const { lease, server, clock } = setup([{ ...CHAT, busyPolls: 90 }])
    const gate = Promise.withResolvers<undefined>()
    let beatsBeforeJob = -1
    const running = lease.run('turbo', async (signal) => {
      beatsBeforeJob = server.requests.filter(request => request.method === 'GET').length
      return await gated(gate.promise)(signal)
    }, { signal: never })
    await vi.waitFor(() => { expect(beatsBeforeJob).toBeGreaterThanOrEqual(0) })
    expect(clock.now()).toBe(45_500)
    expect(beatsBeforeJob).toBe(2)
    await clock.advance(20_000)
    await clock.advance(20_000)
    gate.resolve(undefined)
    await running
    const beats = server.requests.filter(request => request.method === 'GET')
    expect(beats).toHaveLength(4)
    expect(beats.every(request => request.waitS === '0')).toBe(true)
    expect(clock.pending).toBe(0)
  })

  it('releases the lease when the job throws, and the next job runs', async () => {
    const { lease, server } = setup()
    await expect(lease.run('turbo', () => Promise.reject(new Error('sd-server crashed')), { signal: never })).rejects.toThrow('sd-server crashed')
    expect(server.tickets).toEqual([])
    await expect(lease.run('turbo', () => Promise.resolve('after'), { signal: never })).resolves.toBe('after')
    expect(lease.queued).toBe(0)
  })

  it('releases the lease when the job is cancelled', async () => {
    const { lease, server } = setup()
    const controller = new AbortController()
    const running = lease.run('turbo', gated(new Promise<void>(() => undefined)), { signal: controller.signal })
    await vi.waitFor(() => { expect(server.holder).toBeDefined() })
    controller.abort(new Error('user closed the editor'))
    await expect(running).rejects.toThrow('job saw the abort')
    expect(server.tickets).toEqual([])
    expect(server.requests.at(-1)?.method).toBe('DELETE')
  })

  it('withdraws its ticket when cancelled while another harness holds the GPU', async () => {
    const { clock, server, ollama, lease } = setup()
    const other = harness(clock, server, ollama)
    const gate = Promise.withResolvers<undefined>()
    const holding = other.lease.run('turbo', gated(gate.promise), { signal: never })
    await vi.waitFor(() => { expect(server.holder).toBeDefined() })
    const controller = new AbortController()
    const reason = new Error('user closed the editor')
    const job = vi.fn(() => Promise.resolve())
    const waiting = lease.run('turbo', job, { signal: controller.signal })
    await vi.waitFor(() => { expect(server.waiting).toHaveLength(1) })
    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
    expect(server.waiting).toEqual([])
    expect(job).not.toHaveBeenCalled()
    gate.resolve(undefined)
    await holding
  })

  it('an aborted local waiter does not let the next job overtake the running one, and never takes a ticket', async () => {
    const { lease, server } = setup()
    const order: string[] = []
    const gate = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const first = lease.run('turbo', gated(gate.promise, order, 'first'), { signal: never })
    const aborted = lease.run('turbo', () => { order.push('aborted'); return Promise.resolve() }, { signal: controller.signal })
    const third = lease.run('turbo', () => { order.push('third'); return Promise.resolve() }, { signal: never })
    await vi.waitFor(() => { expect(order).toEqual(['first:start']) })
    controller.abort(new Error('user closed the editor'))
    await expect(aborted).rejects.toThrow('user closed the editor')
    await settle()
    expect(order).toEqual(['first:start'])
    gate.resolve(undefined)
    await Promise.all([first, third])
    expect(order).toEqual(['first:start', 'first:end', 'third'])
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(2)
  })

  it('reports a lease that dsh-sd expired mid-job as lost, not as the job\'s own error', async () => {
    const { lease, server, clock } = setup()
    const running = lease.run('turbo', gated(new Promise<void>(() => undefined)), { signal: never })
    await vi.waitFor(() => { expect(server.holder).toBeDefined() })
    const outcome = failure(running)
    server.drop(server.holder as string)
    await clock.advance(20_000)
    const error = await outcome
    expect(error.code).toBe('lost')
    expect(lease.queued).toBe(0)
  })

  it('gives up as busy when Ollama keeps the GPU, runs nothing, and releases the lease', async () => {
    const { lease, server, ollama } = setup([{ ...CHAT, busyPolls: Number.POSITIVE_INFINITY }], { ollamaTimeoutMs: 1000 })
    const job = vi.fn(() => Promise.resolve())
    const error = await failure(lease.run('turbo', job, { signal: never }))
    expect(error.code).toBe('busy')
    expect(job).not.toHaveBeenCalled()
    expect(server.tickets).toEqual([])
    ollama.forget(CHAT.name)
    await expect(lease.run('turbo', () => Promise.resolve('next'), { signal: never })).resolves.toBe('next')
  })

  it('gives up as busy when dsh-sd does not grant the lease in time, before freeing anything', async () => {
    const { clock, server, ollama, lease } = setup([CHAT], { pollMode: 'advance' })
    const other = harness(clock, server, ollama)
    const gate = Promise.withResolvers<undefined>()
    const log: string[] = []
    const holding = other.lease.run('turbo', gated(gate.promise, log), { signal: never })
    await vi.waitFor(() => { expect(log).toEqual(['job:start']) })
    const states: LeaseState[] = []
    const freedBefore = ollama.requests.length
    const error = await failure(lease.run('turbo', () => Promise.resolve(), { signal: never, onState: (state) => { states.push(state) } }))
    expect(error.code).toBe('busy')
    expect(states).toEqual(['queued'])
    expect(ollama.requests).toHaveLength(freedBefore)
    gate.resolve(undefined)
    await holding
  })

  it('surfaces a wrong dsh-sd token as a setup error', async () => {
    const { lease, server } = setup()
    server.force(401)
    expect((await failure(lease.run('turbo', () => Promise.resolve(), { signal: never }))).code).toBe('setup')
  })

  it('contains a throwing state observer and logs it', async () => {
    const { lease, warnings } = setup()
    const value = await lease.run('turbo', () => Promise.resolve('ok'), {
      signal: never, onState: (state) => { if (state === 'loading') throw new Error('observer broke') },
    })
    expect(value).toBe('ok')
    expect(warnings).toEqual(['image job state observer failed at loading: observer broke'])
  })

  it('rejects at once for a signal that is already aborted', async () => {
    const { lease, server } = setup()
    const controller = new AbortController()
    controller.abort(new Error('too late'))
    await expect(lease.run('turbo', () => Promise.resolve(), { signal: controller.signal })).rejects.toThrow('too late')
    expect(server.requests).toEqual([])
    expect(lease.queued).toBe(0)
  })

  it('dispose waits for the running job, releases only its own lease, and refuses new jobs', async () => {
    const { clock, server, ollama, lease } = setup()
    const other = harness(clock, server, ollama)
    const gate = Promise.withResolvers<undefined>()
    const running = lease.run('turbo', gated(gate.promise), { signal: never })
    await vi.waitFor(() => { expect(server.holder).toBeDefined() })
    const otherJob = other.lease.run('turbo', () => Promise.resolve('other'), { signal: never })
    await vi.waitFor(() => { expect(server.waiting).toHaveLength(1) })
    let disposed = false
    const disposing = lease.dispose().then(() => { disposed = true })
    await settle()
    expect(disposed).toBe(false)
    const refused = await failure(lease.run('turbo', () => Promise.resolve(), { signal: never }))
    expect([refused.code, refused.message]).toEqual(['unavailable', 'The image tools are shutting down. Try again in a moment.'])
    gate.resolve(undefined)
    await running
    await disposing
    await expect(otherJob).resolves.toBe('other')
    expect(server.tickets).toEqual([])
  })
})
