import { brandString } from '@deepseek-ai/dsh-brand'
import { beforeAll, describe, expect, it } from 'vitest'
import { GpuLeaseError, SdError } from '../src/backend.ts'
import type { SdLeaseId } from '../src/backend.ts'
import type { FetchLike } from '../src/http.ts'
import { encodeBase64, pngSize } from '../src/raster.ts'
import { SdCppBackend } from '../src/sdcpp-backend.ts'
import type { SdCppBackendOptions } from '../src/sdcpp-backend.ts'
import { FakeClock, SD_CONTROL_URL, fakeSdControl, solidPng } from './support.ts'
import type { SdJobHandler } from './support.ts'

const TOKEN = 'tok-9c1e5a7b3d2f4e6a8c0b1d2e3f4a5b6c7d8e9f0'
const LEASE = brandString<SdLeaseId>('c0ffee00a1b2c3d4e5f60718293a4b5c')
const never = new AbortController().signal

const UNAVAILABLE = 'The image server is not reachable right now. Try again later, and tell the user if it keeps failing.'
const SETUP = 'The image tools are not set up correctly on this machine; tell the user.'
const LOST = 'The image server took the GPU back before the image job finished. Try again.'
const CRASHED = 'it probably ran out of memory and is restarting.'

let png: Uint8Array
let mask: Uint8Array

beforeAll(async () => {
  png = await solidPng(64, 48)
  mask = await solidPng(64, 48)
})

type Stack = ReturnType<typeof fakeSdControl>

function setup(handler: SdJobHandler = () => png) {
  const stack = fakeSdControl({ token: TOKEN, lease: LEASE }, handler)
  const warnings: string[] = []
  const backend = (overrides: Partial<SdCppBackendOptions> = {}) => new SdCppBackend({
    controlURL: SD_CONTROL_URL,
    token: TOKEN,
    lease: LEASE,
    fetch: stack.fetch,
    clock: new FakeClock(),
    loadTimeoutMs: 5000,
    jobTimeoutMs: 10_000,
    pollIntervalMs: 500,
    requestTimeoutMs: 5000,
    turboSteps: 8,
    kleinSteps: 4,
    upscaler: 'RealESRGAN_x4plus',
    warn: (message) => { warnings.push(message) },
    ...overrides,
  })
  return { stack, warnings, backend }
}

function jobBodies(stack: Stack) {
  return stack.requests.filter(request => request.url.endsWith('/sdcpp/v1/img_gen')).map(({ url, body }) => ({ url, body }))
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  return error as Error
}

/**
 * Model-visible text names no address, port, errno code, token, lease id or
 * shell command; log lines never carry the token.
 */
function expectSafe(message: string, warnings: readonly string[]): void {
  for (const forbidden of [SD_CONTROL_URL, '7860', 'ENOTFOUND', 'Check:', TOKEN, LEASE.slice(0, 8), 'POST /model']) {
    expect(message).not.toContain(forbidden)
  }
  for (const warning of warnings) {
    expect(warning).not.toContain(TOKEN)
    expect(warning).not.toContain(LEASE)
  }
}

describe('SdCppBackend activation', () => {
  it('asks dsh-sd to load the needed model set with the bearer token and the lease', async () => {
    const { stack, backend } = setup()
    await backend().activate('turbo', never)
    expect(stack.controlCalls).toEqual(['model turbo'])
    expect(stack.requests).toEqual([{
      method: 'POST', url: `${SD_CONTROL_URL}/model`, body: { name: 'turbo' }, authorization: `Bearer ${TOKEN}`, lease: LEASE,
    }])
  })

  it('switches sets with one POST /model each; dsh-sd stops the other child itself', async () => {
    const { stack, backend } = setup()
    const bound = backend()
    await bound.activate('klein', never)
    await bound.activate('turbo', never)
    expect(stack.controlCalls).toEqual(['model klein', 'model turbo'])
    expect(stack.loaded()).toBe('turbo')
  })

  it('keeps whichever set is loaded for an `any` job, and loads Turbo when none is', async () => {
    const loadedKlein = setup()
    loadedKlein.stack.setLoaded('klein')
    await loadedKlein.backend().activate('any', never)
    expect(loadedKlein.stack.controlCalls).toEqual(['health'])
    expect(loadedKlein.stack.requests[0]).toMatchObject({ method: 'GET', authorization: `Bearer ${TOKEN}`, lease: null })
    const empty = setup()
    await empty.backend().activate('any', never)
    expect(empty.stack.controlCalls).toEqual(['health', 'model turbo'])
  })

  it('logs dsh-sd\'s reason when a model cannot load and tells the model only that it could not load', async () => {
    const { stack, warnings, backend } = setup()
    stack.failLoadsWith('sd-server (turbo) exited with status 1 while loading; last output: fatal: CUDA error: out of memory')
    const error = await failure(backend().activate('turbo', never))
    expect(error).toBeInstanceOf(SdError)
    expect(error).toMatchObject({
      kind: 'down',
      message: 'The image server (dsh-sd) could not load the turbo model. Try again later, and tell the user if it keeps failing.',
    })
    expect(warnings).toEqual([
      'dsh-sd answered HTTP 502 to POST /model turbo: sd-server (turbo) exited with status 1 while loading; last output: fatal: CUDA error: out of memory. Check: the logs of the image server',
    ])
    expectSafe(error.message, warnings)
  })

  it('says the image server is not reachable when dsh-sd cannot be reached, and logs where and why', async () => {
    const { stack, warnings, backend } = setup()
    stack.setReachable(false)
    const error = await failure(backend().activate('turbo', never))
    expect(error).toMatchObject({ kind: 'down', message: UNAVAILABLE })
    expect(warnings).toEqual([
      'dsh-sd at http://dsh-sd:7860 could not be reached for POST /model turbo: fetch failed (ENOTFOUND). Check: that the image server is running',
    ])
    expectSafe(error.message, warnings)
  })

  it('gives up on a load that outlives the load timeout', async () => {
    const { stack, warnings, backend } = setup()
    stack.hangLoads()
    const error = await failure(backend({ loadTimeoutMs: 1000 }).activate('klein', never))
    expect(error).toMatchObject({
      kind: 'down',
      message: 'The image server (dsh-sd) did not load the klein model within 1 s. Try again later, and tell the user if it keeps failing.',
    })
    expect(warnings).toEqual(['dsh-sd did not answer POST /model klein within 1 s. Check: the logs of the image server'])
  })

  it('rejects with the caller\'s reason when cancelled during a load or a health check', async () => {
    const { stack, backend } = setup()
    stack.hangLoads()
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    const loading = backend().activate('turbo', controller.signal)
    controller.abort(reason)
    await expect(loading).rejects.toBe(reason)
    await expect(backend().activate('any', controller.signal)).rejects.toBe(reason)
  })

  it('refuses a load answer that does not confirm the requested set', async () => {
    const { stack, warnings, backend } = setup()
    stack.answer('/model', () => Response.json({ loaded: 'klein' }))
    const error = await failure(backend().activate('turbo', never))
    expect(error).toMatchObject({
      kind: 'down',
      message: 'The image server (dsh-sd) did not confirm loading the turbo model. Try again later, and tell the user if it keeps failing.',
    })
    expect(warnings).toEqual(['dsh-sd answered POST /model turbo without confirming that turbo is loaded. Check: the logs of the image server'])
  })

  it('reports a /health that answers non-OK or without a loaded field as down', async () => {
    const failing = setup()
    failing.stack.answer('/health', () => new Response('starting', { status: 503 }))
    const error = await failure(failing.backend().activate('any', never))
    expect(error).toMatchObject({
      kind: 'down',
      message: 'The image server (dsh-sd) did not report which model is loaded. Try again later, and tell the user if it keeps failing.',
    })
    expect(failing.warnings).toEqual(['dsh-sd answered GET /health with HTTP 503 and no loaded model set. Check: the logs of the image server'])
    const odd = setup()
    odd.stack.answer('/health', () => Response.json({ status: 'ok' }))
    await expect(odd.backend().activate('any', never)).rejects.toMatchObject({ kind: 'down' })
    const unreachable = setup()
    unreachable.stack.setReachable(false)
    await expect(unreachable.backend().activate('any', never)).rejects.toMatchObject({ kind: 'down', message: UNAVAILABLE })
  })

  it('maps a refused token to a setup failure whose log names the token file, never the token', async () => {
    const { warnings, backend } = setup()
    const error = await failure(backend({ token: 'wrong-token' }).activate('turbo', never))
    expect(error).toBeInstanceOf(GpuLeaseError)
    expect(error).toMatchObject({ code: 'setup', message: SETUP })
    expect(warnings).toEqual([
      'dsh-sd answered HTTP 401 to POST /model turbo: missing or wrong bearer token. Check: the configured sdTokenFile holds the image server\'s bearer token',
    ])
    expectSafe(error.message, warnings)
  })

  it('maps a 410 to a lost lease and logs the lease id shortened', async () => {
    const { stack, warnings, backend } = setup()
    stack.endLease()
    const error = await failure(backend().activate('turbo', never))
    expect(error).toBeInstanceOf(GpuLeaseError)
    expect(error).toMatchObject({ code: 'lost', message: LOST })
    expect(warnings).toEqual([
      `dsh-sd answered HTTP 410 to POST /model turbo: lease ${LEASE.slice(0, 8)} is unknown, released or expired. Check: the logs of the image server`,
    ])
    expectSafe(error.message, warnings)
  })

  it('activate(\'none\') unloads dsh-sd under the lease, without a health check or a load', async () => {
    const { stack, backend } = setup()
    stack.setLoaded('klein')
    await backend().activate('none', never)
    expect(stack.controlCalls).toEqual(['unload'])
    expect(stack.requests).toEqual([{
      method: 'POST', url: `${SD_CONTROL_URL}/unload`, body: {}, authorization: `Bearer ${TOKEN}`, lease: LEASE,
    }])
    expect(stack.loaded()).toBeNull()
  })

  it('activate(\'none\') reports a lost lease as a POST /model does', async () => {
    const { stack, warnings, backend } = setup()
    stack.endLease()
    const error = await failure(backend().activate('none', never))
    expect(error).toBeInstanceOf(GpuLeaseError)
    expect(error).toMatchObject({ code: 'lost', message: LOST })
    expect(warnings).toEqual([
      `dsh-sd answered HTTP 410 to POST /unload: lease ${LEASE.slice(0, 8)} is unknown, released or expired. Check: the logs of the image server`,
    ])
    expectSafe(error.message, warnings)
  })

  it('activate(\'none\') reports an unload that dsh-sd refuses, does not confirm, or does not answer in time', async () => {
    const refused = setup()
    refused.stack.answer('/unload', () => Response.json({ error: 'sd-server did not stop' }, { status: 500 }))
    await expect(refused.backend().activate('none', never)).rejects.toMatchObject({
      kind: 'down', message: 'The image server (dsh-sd) could not free the GPU. Try again later, and tell the user if it keeps failing.',
    })
    const unconfirmed = setup()
    unconfirmed.stack.answer('/unload', () => Response.json({ loaded: 'turbo' }))
    await expect(unconfirmed.backend().activate('none', never)).rejects.toMatchObject({
      kind: 'down', message: 'The image server (dsh-sd) did not confirm freeing the GPU. Try again later, and tell the user if it keeps failing.',
    })
    expect(unconfirmed.warnings).toEqual(['dsh-sd answered POST /unload without confirming that no model is loaded. Check: the logs of the image server'])
    const hanging = setup()
    const slow: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) })
    })
    await expect(hanging.backend({ fetch: slow, loadTimeoutMs: 20 }).activate('none', never)).rejects.toMatchObject({
      kind: 'down', message: 'The image server (dsh-sd) did not free the GPU within 0 s. Try again later, and tell the user if it keeps failing.',
    })
    expect(hanging.warnings).toEqual(['dsh-sd did not answer POST /unload within 0 s. Check: the logs of the image server'])
  })

  it('maps a 409 to a refusal while dsh-sd is busy', async () => {
    const { stack, warnings, backend } = setup()
    stack.answer('/model', () => Response.json({ error: 'another model switch is in progress' }, { status: 409 }))
    const error = await failure(backend().activate('klein', never))
    expect(error).toMatchObject({
      kind: 'rejected',
      message: 'The image server (dsh-sd) refused the request because it was busy with another one. Try again.',
    })
    expect(warnings).toEqual(['dsh-sd answered HTTP 409 to POST /model klein: another model switch is in progress. Check: the logs of the image server'])
  })
})

describe('SdCppBackend jobs', () => {
  it('sends a Turbo job with integer steps, the token and the lease, and returns its PNG', async () => {
    const { stack, backend } = setup()
    const bound = backend()
    await bound.activate('turbo', never)
    const result = await bound.generate({ prompt: 'a fox', width: 1024, height: 768, seed: 42 }, never)
    expect(result).toEqual(png)
    expect(jobBodies(stack)).toEqual([{
      url: `${SD_CONTROL_URL}/sdcpp/v1/img_gen`,
      body: { prompt: 'a fox', negative_prompt: '', seed: 42, width: 1024, height: 768, sample_params: { sample_steps: 8 }, output_format: 'png' },
    }])
    expect(stack.requests.map(request => `${request.method} ${request.url.slice(SD_CONTROL_URL.length)}`)).toEqual([
      'POST /model', 'POST /sdcpp/v1/img_gen', 'GET /sdcpp/v1/jobs/job-1', 'GET /sdcpp/v1/jobs/job-1',
    ])
    for (const request of stack.requests) expect(request).toMatchObject({ authorization: `Bearer ${TOKEN}`, lease: LEASE })
  })

  it('sends Turbo inpainting as init image, mask and strength', async () => {
    const { stack, backend } = setup()
    const bound = backend()
    await bound.activate('turbo', never)
    await bound.generate({ prompt: 'a red balloon floating in a clear sky', width: 64, height: 48, seed: 7, init: { image: png, strength: 0.8 }, mask }, never)
    expect(jobBodies(stack)[0]?.body).toMatchObject({ init_image: encodeBase64(png), mask_image: encodeBase64(mask), strength: 0.8 })
  })

  it('sends a klein edit through img_gen as a reference image, and a masked klein edit with the same image as init', async () => {
    const { stack, backend } = setup()
    const bound = backend()
    await bound.activate('klein', never)
    await bound.edit({ instruction: 'make it a snowy night', image: png, width: 64, height: 48, seed: 3 }, never)
    await bound.edit({ instruction: 'a balloon', image: png, width: 64, height: 48, seed: 3, mask: { image: mask, strength: 0.75 } }, never)
    const [plain, masked] = jobBodies(stack)
    expect(plain).toEqual({
      url: `${SD_CONTROL_URL}/sdcpp/v1/img_gen`,
      body: {
        prompt: 'make it a snowy night', negative_prompt: '', seed: 3, width: 64, height: 48, ref_images: [encodeBase64(png)],
        sample_params: { sample_steps: 4 }, output_format: 'png',
      },
    })
    expect(masked?.body).toMatchObject({
      ref_images: [encodeBase64(png)], init_image: encodeBase64(png), mask_image: encodeBase64(mask), strength: 0.75,
    })
  })

  it('reports a failed job as a failure the studio may retry smaller, with sd-server\'s reason', async () => {
    const { backend } = setup(() => new Error('generate_image returned no results'))
    const bound = backend()
    await bound.activate('turbo', never)
    const error = await failure(bound.generate({ prompt: 'x', width: 1024, height: 1024, seed: 1 }, never))
    expect(error).toBeInstanceOf(SdError)
    expect(error).toMatchObject({ kind: 'failed', message: 'The image server (dsh-sd, turbo) could not make the image: generate_image returned no results' })
  })

  it('reports a failed job without a reason, a cancelled job and a completed job without an image as failed', async () => {
    const statuses = [
      [{ status: 'failed' }, 'The image server (dsh-sd, turbo) could not make the image: no reason given'],
      [{ status: 'cancelled' }, 'The image server (dsh-sd, turbo) cancelled the job.'],
      [{ status: 'completed', result: { images: [] } }, 'The image server (dsh-sd, turbo) finished the job without an image.'],
      [{ status: 'completed' }, 'The image server (dsh-sd, turbo) finished the job without an image.'],
    ] as const
    for (const [body, message] of statuses) {
      const { stack, backend } = setup()
      stack.answer('/sdcpp/v1/jobs/job-1', () => Response.json(body))
      const bound = backend()
      await bound.activate('turbo', never)
      await expect(bound.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({ kind: 'failed', message })
    }
  })

  it('rejects a job status body it cannot read, and a submit answer without a job id', async () => {
    const odd = setup()
    odd.stack.answer('/sdcpp/v1/jobs/job-1', () => new Response('<html>proxy error</html>', { status: 200 }))
    const first = odd.backend()
    await first.activate('turbo', never)
    await expect(first.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({
      kind: 'rejected', message: 'The image server (dsh-sd, turbo) answered the job status with an unexpected body.',
    })
    expect(odd.warnings).toEqual(['dsh-sd answered GET /sdcpp/v1/jobs/job-1 with an unexpected body'])
    const noId = setup()
    noId.stack.answer('/sdcpp/v1/img_gen', () => Response.json({ status: 'queued' }, { status: 202 }))
    const second = noId.backend()
    await second.activate('turbo', never)
    await expect(second.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({
      kind: 'rejected', message: 'The image server (dsh-sd, turbo) accepted the job without a job id.',
    })
    expect(noId.warnings).toEqual(['dsh-sd answered POST /sdcpp/v1/img_gen (turbo) without a job id'])
  })

  it('reports an sd-server child that died during the job as failed and logs dsh-sd\'s answer', async () => {
    const harness = setup(() => { harness.stack.crashChild(); return png })
    const bound = harness.backend()
    await bound.activate('turbo', never)
    const error = await failure(bound.generate({ prompt: 'x', width: 1024, height: 1024, seed: 1 }, never))
    expect(error).toMatchObject({ kind: 'failed', message: `The image server (dsh-sd, turbo) could not run the job (HTTP 503); ${CRASHED}` })
    expect(harness.warnings).toEqual([
      'dsh-sd answered HTTP 503 to GET /sdcpp/v1/jobs/job-1: no model is loaded; POST /model {"name": ...} first. Check: the logs of the image server',
    ])
    expectSafe(error.message, harness.warnings)
  })

  it('reports a control server that stopped answering during the job', async () => {
    const harness = setup(() => { harness.stack.setReachable(false); return png })
    const bound = harness.backend()
    await bound.activate('turbo', never)
    const error = await failure(bound.generate({ prompt: 'x', width: 1024, height: 1024, seed: 1 }, never))
    expect(error).toMatchObject({ kind: 'failed', message: `The image server (dsh-sd, turbo) stopped responding during the job; ${CRASHED}` })
    expect(harness.warnings).toEqual([
      'dsh-sd at http://dsh-sd:7860 stopped responding to GET /sdcpp/v1/jobs/job-1: fetch failed (ENOTFOUND). Check: the logs of the image server',
    ])
    expectSafe(error.message, harness.warnings)
  })

  it('quotes sd-server\'s reason for a refused request, as JSON or plain text, without the lease id', async () => {
    const cases = [
      [400, { error: 'width must be a multiple of 16' }, 'width must be a multiple of 16', 'width must be a multiple of 16'],
      [400, 'invalid request body', 'invalid request body', 'invalid request body'],
      [422, { detail: 'nope' }, '{"detail":"nope"}', '{"detail":"nope"}'],
      [400, { error: `lease ${LEASE} is still waiting` }, 'lease its lease is still waiting', `lease ${LEASE.slice(0, 8)} is still waiting`],
    ] as const
    for (const [status, body, shown, logged] of cases) {
      const { stack, warnings, backend } = setup()
      stack.answer('/sdcpp/v1/img_gen', () => typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }))
      const bound = backend()
      await bound.activate('turbo', never)
      const error = await failure(bound.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never))
      expect(error).toMatchObject({ kind: 'rejected', message: `The image server (dsh-sd, turbo) refused the request (HTTP ${status}): ${shown}` })
      expect(warnings).toEqual([`dsh-sd answered HTTP ${status} to POST /sdcpp/v1/img_gen (turbo): ${logged}. Check: the logs of the image server`])
      expectSafe(error.message, warnings)
    }
  })

  it('maps a 410 or a 401 during a job to the lease errors', async () => {
    const lost = setup()
    const first = lost.backend()
    await first.activate('turbo', never)
    lost.stack.endLease()
    await expect(first.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({ code: 'lost', message: LOST })
    const refused = setup()
    refused.stack.answer('/sdcpp/v1/img_gen', () => Response.json({ error: 'missing or wrong bearer token' }, { status: 401 }))
    const second = refused.backend()
    await second.activate('turbo', never)
    await expect(second.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({ code: 'setup', message: SETUP })
  })

  it('rejects a result image that is not a PNG', async () => {
    const { warnings, backend } = setup(() => new Uint8Array([1, 2, 3, 4]))
    const bound = backend()
    await bound.activate('turbo', never)
    await expect(bound.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({
      kind: 'rejected', message: 'The image server (dsh-sd, turbo) returned an image that is not a PNG.',
    })
    expect(warnings).toEqual(['dsh-sd returned 4 bytes that are not a PNG'])
  })

  it('times out a job that never finishes and asks the server to cancel it with the lease', async () => {
    const { stack, warnings, backend } = setup()
    stack.stallJobs()
    const bound = backend({ jobTimeoutMs: 1000 })
    await bound.activate('turbo', never)
    await expect(bound.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({
      kind: 'timeout',
      message: 'The image server (dsh-sd, turbo) did not finish the image within 1 s.',
    })
    expect(stack.requests.at(-1)).toMatchObject({
      method: 'POST', url: `${SD_CONTROL_URL}/sdcpp/v1/jobs/job-1/cancel`, authorization: `Bearer ${TOKEN}`, lease: LEASE,
    })
    expect(warnings).toEqual([])
  })

  it('logs a cancel request that fails and still reports the timeout', async () => {
    const { stack, warnings, backend } = setup()
    stack.stallJobs()
    const fetch: FetchLike = (url, init) => url.endsWith('/cancel')
      ? Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))
      : stack.fetch(url, init)
    const bound = backend({ jobTimeoutMs: 1000, fetch })
    await bound.activate('turbo', never)
    await expect(bound.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, never)).rejects.toMatchObject({ kind: 'timeout' })
    expect(warnings).toEqual(['dsh-sd did not take POST /sdcpp/v1/jobs/job-1/cancel: fetch failed (ECONNRESET)'])
  })

  it('cancels the job and rejects with the signal\'s reason when the caller aborts', async () => {
    const { stack, backend } = setup()
    stack.stallJobs()
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    const clock = new FakeClock()
    const bound = backend({ clock })
    await bound.activate('turbo', never)
    stack.answer('/sdcpp/v1/jobs/job-1', () => {
      controller.abort(reason)
      return Response.json({ status: 'generating' })
    })
    await expect(bound.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, controller.signal)).rejects.toBe(reason)
    expect(stack.requests.at(-1)?.url).toBe(`${SD_CONTROL_URL}/sdcpp/v1/jobs/job-1/cancel`)
    const late = backend()
    await late.activate('turbo', never)
    await expect(late.generate({ prompt: 'x', width: 64, height: 64, seed: 1 }, controller.signal)).rejects.toBe(reason)
  })
})

describe('SdCppBackend upscale', () => {
  it('upscales ×4 on the loaded set with the lease and returns exactly twice the input size', async () => {
    const big = await solidPng(256, 192)
    const { stack, backend } = setup(() => big)
    const bound = backend()
    await bound.activate('klein', never)
    const result = await bound.upscale(png, never)
    expect(await pngSize(result)).toEqual({ width: 128, height: 96 })
    expect(stack.requests.at(-1)).toEqual({
      method: 'POST',
      url: `${SD_CONTROL_URL}/sdcpp/v1/upscale`,
      body: { image: encodeBase64(png), upscaler: 'RealESRGAN_x4plus', repeats: 1, output_format: 'png' },
      authorization: `Bearer ${TOKEN}`,
      lease: LEASE,
    })
  })

  it('quotes an upscale refusal and rejects an answer without an image', async () => {
    const refused = setup(() => new Error('no RGB ESRGAN upscaler models are available'))
    const first = refused.backend()
    await first.activate('turbo', never)
    await expect(first.upscale(png, never)).rejects.toMatchObject({
      kind: 'rejected', message: 'The image server (dsh-sd, turbo) refused the request (HTTP 400): no RGB ESRGAN upscaler models are available',
    })
    const empty = setup()
    empty.stack.answer('/sdcpp/v1/upscale', () => Response.json({ images: [] }))
    const second = empty.backend()
    await second.activate('klein', never)
    await expect(second.upscale(png, never)).rejects.toMatchObject({
      kind: 'rejected', message: 'The image server (dsh-sd, klein) answered the upscale without an image.',
    })
    expect(empty.warnings).toEqual(['dsh-sd answered POST /sdcpp/v1/upscale without an image'])
    const odd = setup()
    odd.stack.answer('/sdcpp/v1/upscale', () => Response.json({ scale: 4 }))
    const third = odd.backend()
    await third.activate('klein', never)
    await expect(third.upscale(png, never)).rejects.toMatchObject({ kind: 'rejected' })
  })

  it('names no model set before any activation', async () => {
    const { stack, backend } = setup(() => new Uint8Array([1, 2, 3]))
    stack.setLoaded('turbo')
    await expect(backend().upscale(png, never)).rejects.toMatchObject({
      kind: 'rejected', message: 'The image server (dsh-sd) returned an image that is not a PNG.',
    })
  })
})
