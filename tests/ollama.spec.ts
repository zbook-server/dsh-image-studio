import { describe, expect, it } from 'vitest'
import { GpuLeaseError } from '../src/backend.ts'
import { OllamaGpu } from '../src/ollama.ts'
import { FakeClock, fakeOllama } from './support.ts'
import type { OllamaModelSpec } from './support.ts'

const never = new AbortController().signal
const CHAT = { name: 'qwen3.5:4b-dsh', sizeVram: 3_400_000_000 }
const VISION = { name: 'qwen3-vl:4b', sizeVram: 4_100_000_000 }
const PS = { method: 'GET', path: '/api/ps', body: undefined }
const unload = (model: string) => ({ method: 'POST', path: '/api/generate', body: { model, keep_alive: 0 } })

function setup(models: readonly OllamaModelSpec[], timeoutMs = 60_000, repeatMs = 2000) {
  const clock = new FakeClock()
  const ollama = fakeOllama(models)
  const warnings: string[] = []
  const gpu = new OllamaGpu({
    baseURL: 'http://ollama:11434', fetch: ollama.fetch, clock, timeoutMs, repeatMs,
    pollIntervalMs: 500, requestTimeoutMs: 10_000, warn: (message) => { warnings.push(message) },
  })
  return { clock, ollama, gpu, warnings }
}

async function failure(promise: Promise<unknown>): Promise<GpuLeaseError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(GpuLeaseError)
  return error as GpuLeaseError
}

describe('OllamaGpu.free', () => {
  it('asks only for keep_alive 0 and waits while a chat reply is still streaming', async () => {
    const { gpu, ollama, clock } = setup([{ ...CHAT, busyPolls: 2 }])
    await gpu.free(never)
    expect(ollama.requests).toEqual([PS, unload(CHAT.name), PS, PS, PS])
    expect(clock.now()).toBe(1500)
  })

  it('unloads every GPU model, whoever loaded it, and leaves CPU-only models alone', async () => {
    const { gpu, ollama } = setup([CHAT, VISION, { name: 'qwen3-embedding:0.6b', sizeVram: 0 }])
    await gpu.free(never)
    expect(ollama.requests).toEqual([PS, unload(CHAT.name), unload(VISION.name), PS])
  })

  it('counts a model without size_vram as on the GPU', async () => {
    const { gpu, ollama } = setup([{ name: 'old-ollama-model' }])
    await gpu.free(never)
    expect(ollama.requests).toEqual([PS, unload('old-ollama-model'), PS])
  })

  it('asks again for a model that was unloaded and then loaded again during the wait', async () => {
    const { gpu, ollama } = setup([{ ...CHAT, busyPolls: 3 }, VISION])
    // Poll 2 no longer lists the vision model; another person's request loads it again before poll 3.
    ollama.onPoll((poll) => { if (poll === 2) ollama.load(VISION) })
    await gpu.free(never)
    const unloads = ollama.requests.filter(request => request.path === '/api/generate')
    expect(unloads).toEqual([unload(CHAT.name), unload(VISION.name), unload(VISION.name)])
  })

  it('asks again, at most once per repeat interval, for a model that stays listed (another request reset its keep_alive)', async () => {
    const { gpu, ollama, clock } = setup([{ ...CHAT, busyPolls: 2 }])
    // Another person's chat arrives right after our unload request, so Ollama keeps the model loaded.
    ollama.onPoll((poll) => { if (poll === 2) ollama.touch(CHAT.name) })
    await gpu.free(never)
    const unloads = ollama.requests.filter(request => request.path === '/api/generate')
    expect(unloads).toEqual([unload(CHAT.name), unload(CHAT.name)])
    // Polls at 500, 1000 and 1500 send nothing; the poll at 2000 asks again; the model leaves at 3500.
    expect(clock.now()).toBe(3500)
  })

  it('asks again on the next poll after a refused unload, and the GPU becomes free', async () => {
    const { gpu, ollama, clock, warnings } = setup([CHAT])
    ollama.setGenerateStatus(500)
    ollama.onPoll((poll) => { if (poll === 2) ollama.setGenerateStatus(200) })
    await gpu.free(never)
    expect(ollama.requests).toEqual([PS, unload(CHAT.name), PS, unload(CHAT.name), PS])
    expect(clock.now()).toBe(1000)
    expect(warnings).toEqual(['Ollama refused to unload qwen3.5:4b-dsh (HTTP 500); still waiting for it'])
  })

  it('never sends an unload for a model that the current /api/ps does not list', async () => {
    const { gpu, ollama } = setup([{ ...CHAT, busyPolls: 8 }, VISION], 60_000, 500)
    ollama.onPoll((poll) => { if (poll === 4) ollama.load(VISION) })
    await gpu.free(never)
    const model = (body: unknown): string => (body as { model: string }).model
    let listing: readonly string[] = []
    let polls = 0
    for (const request of ollama.requests) {
      if (request.path === '/api/ps') listing = ollama.listings[polls++] ?? []
      else expect(listing).toContain(model(request.body))
    }
    const unloads = ollama.requests.filter(request => request.path === '/api/generate')
    expect(unloads.filter(request => model(request.body) === VISION.name)).toHaveLength(2)
    expect(unloads.filter(request => model(request.body) === CHAT.name).length).toBeGreaterThan(2)
  })

  it('times out with a readable message that names the model and no address', async () => {
    const { gpu, clock } = setup([{ ...CHAT, busyPolls: Number.POSITIVE_INFINITY }], 1000)
    const error = await failure(gpu.free(never))
    expect(error.code).toBe('busy')
    expect(error.message).toBe(
      'Timed out after 1 s waiting for the GPU: the chat model qwen3.5:4b-dsh is still loaded'
      + ' (a chat reply may still be streaming). Try again when it finishes.',
    )
    expect(clock.now()).toBe(1000)
  })

  it('names every model that is still loaded when it times out', async () => {
    const forever = Number.POSITIVE_INFINITY
    const { gpu } = setup([{ ...CHAT, busyPolls: forever }, { ...VISION, busyPolls: forever }], 500)
    const error = await failure(gpu.free(never))
    expect(error.message).toBe(
      'Timed out after 1 s waiting for the GPU: the chat models qwen3.5:4b-dsh, qwen3-vl:4b are still loaded'
      + ' (a chat reply may still be streaming). Try again when it finishes.',
    )
  })

  it('treats an unreachable Ollama as a free GPU and logs the address', async () => {
    const { gpu, ollama, warnings } = setup([CHAT])
    ollama.setReachable(false)
    await gpu.free(never)
    expect(warnings).toEqual([
      'Ollama is not reachable at http://ollama:11434 (fetch failed (ECONNREFUSED)); treating the GPU as free',
    ])
  })

  it('reports an Ollama error answer as unavailable without the address, and logs the detail', async () => {
    const { gpu, ollama, warnings } = setup([CHAT])
    ollama.setPsStatus(403)
    const error = await failure(gpu.free(never))
    expect(error.code).toBe('unavailable')
    expect(error.message).toBe('The GPU could not be freed for the image job: the chat model server gave an unexpected answer. Try again later.')
    expect(error.message).not.toContain('ollama:11434')
    expect(warnings).toEqual(['Ollama http://ollama:11434/api/ps answered HTTP 403'])
  })

  it('reports an unexpected /api/ps body as unavailable', async () => {
    const { gpu, ollama, warnings } = setup([CHAT])
    ollama.setPsBody({ loaded: [] })
    const error = await failure(gpu.free(never))
    expect(error.code).toBe('unavailable')
    expect(warnings).toEqual(['Ollama http://ollama:11434/api/ps answered an unexpected body'])
  })

  it('reports a /api/ps answer that is not JSON as unavailable', async () => {
    const warnings: string[] = []
    const gpu = new OllamaGpu({
      baseURL: 'http://ollama:11434', fetch: () => Promise.resolve(new Response('<html>')), clock: new FakeClock(),
      timeoutMs: 1000, repeatMs: 2000, pollIntervalMs: 500, requestTimeoutMs: 10_000, warn: (message) => { warnings.push(message) },
    })
    expect((await failure(gpu.free(never))).code).toBe('unavailable')
    expect(warnings).toEqual(['Ollama http://ollama:11434/api/ps answered an unexpected body'])
  })

  it('keeps waiting when an unload request is refused or fails, and logs it', async () => {
    const { gpu, ollama, warnings } = setup([{ ...CHAT, busyPolls: Number.POSITIVE_INFINITY }], 500)
    ollama.setGenerateStatus(500)
    await failure(gpu.free(never))
    expect(warnings).toEqual([
      'Ollama refused to unload qwen3.5:4b-dsh (HTTP 500); still waiting for it',
      'Ollama refused to unload qwen3.5:4b-dsh (HTTP 500); still waiting for it',
    ])

    const second = setup([{ ...CHAT, busyPolls: Number.POSITIVE_INFINITY }], 500)
    let calls = 0
    const original = second.ollama.fetch
    const flaky: typeof original = (url, init) => {
      calls += 1
      return calls === 2 ? Promise.reject(new Error('socket hang up')) : original(url, init)
    }
    const gpu2 = new OllamaGpu({
      baseURL: 'http://ollama:11434', fetch: flaky, clock: second.clock, timeoutMs: 500, repeatMs: 2000,
      pollIntervalMs: 500, requestTimeoutMs: 10_000, warn: (message) => { second.warnings.push(message) },
    })
    await failure(gpu2.free(never))
    expect(second.warnings).toEqual(['Ollama unload request for qwen3.5:4b-dsh failed (socket hang up); still waiting for it'])
    expect(calls).toBe(4)
  })

  it('stops at once with the abort reason when cancelled, during a request or a poll wait', async () => {
    const { gpu } = setup([{ ...CHAT, busyPolls: Number.POSITIVE_INFINITY }])
    const before = new AbortController()
    const reason = new Error('user closed the editor')
    before.abort(reason)
    await expect(gpu.free(before.signal)).rejects.toBe(reason)

    const during = setup([{ ...CHAT, busyPolls: Number.POSITIVE_INFINITY }])
    const controller = new AbortController()
    during.clock.setTimer(() => { controller.abort(reason) }, 1200)
    await expect(during.gpu.free(controller.signal)).rejects.toBe(reason)
    expect(during.clock.now()).toBeLessThan(2000)
  })

  it('stops with the abort reason when the unload request is aborted', async () => {
    const { ollama, clock } = setup([CHAT])
    const controller = new AbortController()
    const reason = new Error('job cancelled')
    const aborting: typeof ollama.fetch = (url, init) => {
      if (url.endsWith('/api/generate')) controller.abort(reason)
      return ollama.fetch(url, init)
    }
    const gpu = new OllamaGpu({
      baseURL: 'http://ollama:11434', fetch: aborting, clock, timeoutMs: 60_000, repeatMs: 2000,
      pollIntervalMs: 500, requestTimeoutMs: 10_000, warn: () => undefined,
    })
    await expect(gpu.free(controller.signal)).rejects.toBe(reason)
  })
})
