import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { SdBackend, SdEditRequest, SdGenerateRequest, SdLeaseId, SdTarget } from '../src/backend.ts'
import { GpuLeaseError, SdError } from '../src/backend.ts'
import type { GpuLease, LeaseRunOptions } from '../src/lease.ts'
import { StudioJobKey } from '../src/names.ts'
import { pngSize } from '../src/raster.ts'
import type { RembgOutcome } from '../src/rembg.ts'
import { SD_LOST_MESSAGE, SD_SETUP_MESSAGE, SD_UNAVAILABLE_MESSAGE } from '../src/sd-lease.ts'
import { Studio } from '../src/studio.ts'
import type { StudioJob, StudioOptions } from '../src/studio.ts'
import { FAILURE_TEXT, StudioError, failureDetail, failureReason, modelFailureText, otherFailureReason } from '../src/studio-error.ts'
import type { StudioJobView } from '../src/types.ts'
import { solidPng } from './support.ts'

const TOKEN = 'secret-token-0123456789abcdefghijklmnopqrstu'
const job: StudioJob = { key: StudioJobKey('call-7'), signal: new AbortController().signal }
const OOM = new SdError('failed', 'The image server could not make the image: generate_image returned no results')
const DOWN = new SdError('down', 'The image server is not running; tell the user')
let png: Uint8Array
let big: Uint8Array

/** Every StudioError message the suite saw; checked for internal details after each test. */
const studioMessages: string[] = []
/** Lease ids the fake lease granted during the current test. */
const granted: string[] = []

beforeAll(async () => {
  png = await solidPng(64, 64)
  big = await solidPng(2048, 1536)
})

afterEach(() => {
  const messages = studioMessages.splice(0)
  const internals = ['http://', 'dsh-sd:', ':7860', 'compose', TOKEN, ...granted.splice(0)]
  for (const message of messages) {
    for (const internal of internals) expect(message).not.toContain(internal)
  }
})

/** The rejection of `promise`; a StudioError's message is recorded for the internal-detail check. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.then(() => { throw new Error('expected a rejection') }, (reason: unknown) => reason)
  if (error instanceof StudioError) studioMessages.push(error.message)
  return error
}

/** A GPU request the fake backend received, with the lease its backend was bound to. */
interface Call {
  readonly lease: string
  readonly kind: 'generate' | 'edit' | 'upscale'
  readonly request: SdGenerateRequest | SdEditRequest | undefined
}

/** Harness knobs beyond the Studio options. */
interface HarnessOptions extends Partial<StudioOptions> {
  /** The lease fails after `queued` with this error instead of running the job. */
  readonly leaseFailure?: GpuLeaseError
  /** Runs inside each backend job call before its scripted answer. */
  readonly onJob?: () => void
  /** What the rembg converter reports. */
  readonly rembgOutcome?: Partial<RembgOutcome>
}

/**
 * A Studio over a fake GPU lease that mirrors `GpuLease.run`: it reports
 * queued, freeing and loading, binds a fresh backend to a new lease id,
 * activates the target on it, reports running, and runs the job with it.
 * The backend answers job calls with `results` in order (the last repeats).
 */
function harness(results: readonly (Uint8Array | Error)[], overrides: HarnessOptions = {}) {
  const calls: Call[] = []
  const activations: { lease: string; target: SdTarget }[] = []
  const targets: SdTarget[] = []
  const views: StudioJobView[] = []
  const removed: string[] = []
  const converted: Uint8Array[] = []
  const described: { image: Uint8Array; question: string; signal: AbortSignal }[] = []
  let next = 0
  const answer = (): Promise<Uint8Array> => {
    overrides.onJob?.()
    const result = results[Math.min(next, results.length - 1)] as Uint8Array | Error
    next += 1
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result)
  }
  const bind = (lease: SdLeaseId): SdBackend => ({
    activate: (target) => { activations.push({ lease, target }); return Promise.resolve() },
    generate: (request) => { calls.push({ lease, kind: 'generate', request }); return answer() },
    edit: (request) => { calls.push({ lease, kind: 'edit', request }); return answer() },
    upscale: (image) => { calls.push({ lease, kind: 'upscale', request: undefined }); return Promise.resolve(image) },
  })
  const lease: Pick<GpuLease, 'run'> = {
    run: async (target, work, options: LeaseRunOptions) => {
      targets.push(target)
      options.onState?.('queued')
      if (overrides.leaseFailure !== undefined) throw overrides.leaseFailure
      options.onState?.('freeing')
      const id = `f00dfeed${String(granted.length + 1).padStart(24, '0')}` as SdLeaseId
      granted.push(id)
      const backend = bind(id)
      options.onState?.('loading')
      await backend.activate(target, options.signal)
      options.onState?.('running')
      return await work(options.signal, backend)
    },
  }
  const studio = new Studio({
    lease,
    progress: { set: (view) => { views.push(view) }, delete: (key) => { removed.push(key) } },
    rembg: {
      timeoutMs: 120_000,
      maxOutputBytes: 1_000_000,
      warn: () => {},
      convert: async (run) => {
        for await (const chunk of run.input) converted.push(chunk)
        return { stdout: png, overflowed: false, timedOut: false, outOfMemory: false, exitCode: 0, signal: null, stderr: '', ...overrides.rembgOutcome }
      },
    },
    randomSeed: () => 1000,
    defaultSize: 1024,
    retrySize: 768,
    inpaintModel: 'turbo',
    inpaintStrength: 0.8,
    maxVariations: 4,
    describe: (image, question, signal) => {
      described.push({ image, question, signal })
      return Promise.resolve('A lighthouse.')
    },
    ...overrides,
  })
  return { studio, calls, activations, targets, views, removed, converted, described }
}

/** `phase:index/total` of each published view. */
function phases(views: readonly StudioJobView[]): string[] {
  return views.map(view => `${view.phase}:${view.index}/${view.total}`)
}

describe('Studio', () => {
  it('generates on Turbo and publishes the job through every lease phase', async () => {
    const { studio, calls, targets, views, removed } = harness([png])
    const result = await studio.generate(job, { prompt: 'a lighthouse', width: 1024, height: 768, seed: undefined })
    expect(result).toEqual({ images: [{ png, width: 1024, height: 768, seed: 1000 }], note: '' })
    expect(targets).toEqual(['turbo'])
    expect(calls).toEqual([{ lease: granted[0], kind: 'generate', request: { prompt: 'a lighthouse', width: 1024, height: 768, seed: 1000 } }])
    expect(views.every(view => view.key === 'call-7' && view.operation === 'generate')).toBe(true)
    expect(phases(views)).toEqual(['waiting:0/1', 'waiting:0/1', 'unloading:0/1', 'loading:0/1', 'running:1/1'])
    expect(removed).toEqual(['call-7'])
  })

  it('snaps a requested size down to 16 px', async () => {
    const { studio, calls } = harness([png])
    const result = await studio.generate(job, { prompt: 'x', width: 1000, height: 650, seed: 3 })
    expect(calls[0]?.request).toMatchObject({ width: 992, height: 640 })
    expect(result.images[0]).toMatchObject({ width: 992, height: 640, seed: 3 })
  })

  it('retries a failed job once at 768 px through the same lease-bound backend, and says so', async () => {
    const { studio, calls, activations, views } = harness([OOM, png])
    const result = await studio.generate(job, { prompt: 'x', width: 1024, height: 1024, seed: 5 })
    expect(calls.map(call => `${call.request?.width}x${call.request?.height}`)).toEqual(['1024x1024', '768x768'])
    expect(granted).toHaveLength(1)
    expect(calls.map(call => call.lease)).toEqual([granted[0], granted[0]])
    expect(activations).toEqual([{ lease: granted[0], target: 'turbo' }, { lease: granted[0], target: 'turbo' }])
    expect(result.images[0]).toMatchObject({ width: 768, height: 768, seed: 5 })
    expect(result.note).toBe('Made at 768x768 because 1024x1024 ran out of GPU memory.')
    expect(phases(views).at(-1)).toBe('running:1/1')
  })

  it('fails clearly when the smaller retry fails too, and still ends the job', async () => {
    const { studio, views, removed } = harness([OOM, OOM])
    const error = await rejection(studio.generate(job, { prompt: 'x', width: 1024, height: 1024, seed: 5 }))
    expect(error).toBeInstanceOf(StudioError)
    expect((error as StudioError).message).toBe(
      'Image generation failed at 1024x1024 and again at 768x768, probably because the GPU ran out of memory. Try again later.',
    )
    expect((error as StudioError).cause).toBe(OOM)
    expect(failureReason(error)).toBe('failed')
    expect(phases(views)).toEqual(['waiting:0/1', 'waiting:0/1', 'unloading:0/1', 'loading:0/1', 'running:1/1'])
    expect(removed).toEqual(['call-7'])
  })

  it('does not retry when the job already ran at the retry size', async () => {
    const { studio, calls, activations } = harness([OOM])
    const error = await rejection(studio.edit(job, { image: png, instruction: 'make it night' }))
    expect((error as StudioError).message).toBe('Image generation failed at 64x64, probably because the GPU ran out of memory. Try again later.')
    expect((error as StudioError).cause).toBe(OOM)
    expect(calls).toHaveLength(1)
    expect(activations).toHaveLength(1)
  })

  it('does not retry an image server that is not running', async () => {
    const { studio, calls } = harness([DOWN])
    await expect(studio.generate(job, { prompt: 'x', width: 1024, height: 1024, seed: 5 })).rejects.toBe(DOWN)
    expect(calls).toHaveLength(1)
    expect(failureReason(DOWN)).toBe('down')
  })

  it('passes on a retry that fails for another reason unchanged', async () => {
    const timeout = new SdError('timeout', 'The image server did not finish the image within 600 s.')
    const { studio, calls } = harness([OOM, timeout])
    await expect(studio.generate(job, { prompt: 'x', width: 1024, height: 1024, seed: 5 })).rejects.toBe(timeout)
    expect(calls).toHaveLength(2)
  })

  it('does not retry after the lease was lost: the lease is gone', async () => {
    const lost = new GpuLeaseError('lost', SD_LOST_MESSAGE)
    const { studio, calls, activations, removed } = harness([lost])
    await expect(studio.generate(job, { prompt: 'x', width: 1024, height: 1024, seed: 5 })).rejects.toBe(lost)
    expect(calls).toHaveLength(1)
    expect(activations).toHaveLength(1)
    expect(failureReason(lost)).toBe('failed')
    expect(removed).toEqual(['call-7'])
  })

  it('does not retry a failed job after cancellation', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    const { studio, calls } = harness([OOM], { onJob: () => { controller.abort(reason) } })
    await expect(studio.generate({ key: job.key, signal: controller.signal }, { prompt: 'x', width: 1024, height: 1024, seed: 5 })).rejects.toBe(reason)
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['busy', 'The image server is busy with other image jobs. Try again in a few minutes.', 'gpu-busy'],
    ['setup', SD_SETUP_MESSAGE, 'setup'],
    ['unavailable', SD_UNAVAILABLE_MESSAGE, 'down'],
  ] as const)('passes on a %s lease failure before any GPU work and classifies it', async (code, message, reason) => {
    const failure = new GpuLeaseError(code, message)
    const { studio, calls, activations, views, removed } = harness([png], { leaseFailure: failure })
    await expect(studio.generate(job, { prompt: 'x', width: 1024, height: 1024, seed: 5 })).rejects.toBe(failure)
    expect(calls).toEqual([])
    expect(activations).toEqual([])
    expect(phases(views)).toEqual(['waiting:0/1', 'waiting:0/1'])
    expect(removed).toEqual(['call-7'])
    expect(failureReason(failure)).toBe(reason)
  })

  it('edits on klein with a large input fitted to 1024 px', async () => {
    const { studio, calls, targets, views } = harness([png])
    const result = await studio.edit(job, { image: big, instruction: 'make it night' })
    expect(targets).toEqual(['klein'])
    const request = calls[0]?.request as SdEditRequest
    expect(request).toMatchObject({ instruction: 'make it night', width: 1024, height: 768, seed: 1000 })
    expect(request.mask).toBeUndefined()
    expect(await pngSize(request.image)).toEqual({ width: 1024, height: 768 })
    expect(result).toEqual({ images: [{ png, width: 1024, height: 768, seed: 1000 }], note: '' })
    expect(views.every(view => view.operation === 'edit')).toBe(true)
  })

  it('retries an edit with the input resized to the smaller size', async () => {
    const { studio, calls, activations } = harness([OOM, png])
    const result = await studio.edit(job, { image: big, instruction: 'make it night' })
    const retry = calls[1]?.request as SdEditRequest
    expect(retry).toMatchObject({ width: 768, height: 576 })
    expect(await pngSize(retry.image)).toEqual({ width: 768, height: 576 })
    expect(activations.map(activation => activation.target)).toEqual(['klein', 'klein'])
    expect(result.note).toBe('Made at 768x576 because 1024x768 ran out of GPU memory.')
  })

  it('inpaints on Turbo by default with the init image, the mask and strength 0.8', async () => {
    const { studio, calls, targets, views } = harness([png])
    const result = await studio.inpaint(job, { image: big, mask: big, prompt: 'a red balloon in the sky' })
    expect(targets).toEqual(['turbo'])
    expect(calls[0]).toMatchObject({ kind: 'generate', request: { prompt: 'a red balloon in the sky', width: 1024, height: 768, seed: 1000, init: { strength: 0.8 } } })
    const request = calls[0]?.request as SdGenerateRequest
    expect(await pngSize(request.init?.image as Uint8Array)).toEqual({ width: 1024, height: 768 })
    expect(await pngSize(request.mask as Uint8Array)).toEqual({ width: 1024, height: 768 })
    expect(result.images[0]).toMatchObject({ width: 1024, height: 768, seed: 1000 })
    expect(views.every(view => view.operation === 'inpaint')).toBe(true)
  })

  it('inpaints as a klein edit with a mask when Config names klein', async () => {
    const { studio, calls, targets } = harness([png], { inpaintModel: 'klein', inpaintStrength: 0.75 })
    await studio.inpaint(job, { image: png, mask: png, prompt: 'a balloon' })
    expect(targets).toEqual(['klein'])
    expect(calls[0]).toMatchObject({ kind: 'edit', request: { instruction: 'a balloon', width: 64, height: 64, mask: { strength: 0.75 } } })
    expect((calls[0]?.request as SdEditRequest).mask?.image).toBeInstanceOf(Uint8Array)
  })

  it('makes prompt variations on Turbo one after another with consecutive seeds and counts them', async () => {
    const { studio, calls, targets, views } = harness([png])
    const result = await studio.variations(job, { image: undefined, prompt: ' a cat ', n: 4, seed: 50 })
    expect(targets).toEqual(['turbo'])
    expect(calls.map(call => call.kind)).toEqual(['generate', 'generate', 'generate', 'generate'])
    expect(calls[0]?.request).toEqual({ prompt: 'a cat', width: 1024, height: 1024, seed: 50 })
    expect(calls.map(call => call.request?.seed)).toEqual([50, 51, 52, 53])
    expect(result.images.map(image => image.seed)).toEqual([50, 51, 52, 53])
    expect(result.note).toBe('')
    expect(phases(views)).toEqual([
      'waiting:0/4', 'waiting:0/4', 'unloading:0/4', 'loading:0/4', 'running:1/4', 'running:1/4', 'running:2/4', 'running:3/4', 'running:4/4',
    ])
  })

  it('makes image variations on klein with the default instruction and a random first seed', async () => {
    const { studio, calls, targets } = harness([png])
    const result = await studio.variations(job, { image: big, prompt: undefined, n: 2, seed: undefined })
    expect(targets).toEqual(['klein'])
    expect(calls.map(call => call.kind)).toEqual(['edit', 'edit'])
    const request = calls[0]?.request as SdEditRequest
    expect(request).toMatchObject({
      instruction: 'Create a variation of this image: same subject, composition and style, different details.', width: 1024, height: 768, seed: 1000,
    })
    expect(await pngSize(request.image)).toEqual({ width: 1024, height: 768 })
    expect(result.images.map(image => image.seed)).toEqual([1000, 1001])
  })

  it('uses the prompt as the instruction for variations of an image', async () => {
    const { studio, calls } = harness([png])
    await studio.variations(job, { image: png, prompt: 'in watercolor', n: 1, seed: 9 })
    expect(calls[0]).toMatchObject({ kind: 'edit', request: { instruction: 'in watercolor', width: 64, height: 64, seed: 9 } })
  })

  it('keeps the smaller size for the remaining variations after a retry', async () => {
    const { studio, calls, activations } = harness([OOM, png, png])
    const result = await studio.variations(job, { image: undefined, prompt: 'a cat', n: 2, seed: 1 })
    expect(calls.map(call => `${call.request?.width}x${call.request?.height}`)).toEqual(['1024x1024', '768x768', '768x768'])
    expect(new Set(calls.map(call => call.lease)).size).toBe(1)
    expect(activations).toHaveLength(2)
    expect(result.images.map(image => `${image.width}x${image.height}`)).toEqual(['768x768', '768x768'])
    expect(result.note).toBe('Made at 768x768 because 1024x1024 ran out of GPU memory.')
  })

  it('caps n to maxVariations and runs at least one', async () => {
    const capped = harness([png])
    await capped.studio.variations(job, { image: undefined, prompt: 'x', n: 9, seed: 1 })
    expect(capped.calls).toHaveLength(4)
    const one = harness([png])
    await one.studio.variations(job, { image: undefined, prompt: 'x', n: 0, seed: 1 })
    expect(one.calls).toHaveLength(1)
  })

  it('refuses variations without a prompt or an image before taking the lease', async () => {
    const { studio, targets, views } = harness([png])
    const error = await rejection(studio.variations(job, { image: undefined, prompt: '  ', n: 2, seed: 1 }))
    expect(error).toBeInstanceOf(StudioError)
    expect((error as StudioError).message).toBe('Variations need a prompt, an image, or both.')
    expect(failureReason(error)).toBe('invalid')
    expect(targets).toEqual([])
    expect(views).toEqual([])
    await expect(studio.variations(job, { image: undefined, prompt: undefined, n: 2, seed: 1 })).rejects.toThrow('Variations need a prompt, an image, or both.')
  })

  it('refuses to upscale past 2048 px on the long edge', async () => {
    const wide = await solidPng(2100, 16)
    const { studio, targets } = harness([png])
    const error = await rejection(studio.upscale(job, { image: wide }))
    expect((error as StudioError).message).toBe('The image is already 2100x16; upscaling works up to 2048 px on the long edge.')
    expect(failureReason(error)).toBe('invalid')
    expect(targets).toEqual([])
  })

  it('upscales ×2 on whichever image server is loaded', async () => {
    const { studio, targets, calls, activations, views } = harness([png])
    const result = await studio.upscale(job, { image: png })
    expect(targets).toEqual(['any'])
    expect(activations).toEqual([{ lease: granted[0], target: 'any' }])
    expect(calls).toEqual([{ lease: granted[0], kind: 'upscale', request: undefined }])
    expect(result).toEqual({ images: [{ png, width: 128, height: 128, seed: undefined }], note: '' })
    expect(phases(views).at(-1)).toBe('running:1/1')
    expect(views.every(view => view.operation === 'upscale')).toBe(true)
  })

  it('removes the background on the CPU without taking the GPU lease', async () => {
    const { studio, targets, views, removed, converted } = harness([png])
    const result = await studio.removeBackground(job, { image: big })
    expect(result).toEqual({ images: [{ png, width: 64, height: 64, seed: undefined }], note: '' })
    expect(converted).toEqual([big])
    expect(targets).toEqual([])
    expect(views).toEqual([{ key: 'call-7', operation: 'remove-background', phase: 'running', index: 1, total: 1 }])
    expect(removed).toEqual(['call-7'])
  })

  it('ends a failed background removal with its model-safe reason', async () => {
    const { studio, removed } = harness([png], { rembgOutcome: { exitCode: 2, stderr: 'cannot identify image file /tmp/x' } })
    const error = await rejection(studio.removeBackground(job, { image: png }))
    expect((error as StudioError).message).toBe('The file is not an image background removal can read; use a PNG or JPEG image.')
    expect(failureReason(error)).toBe('invalid')
    expect(removed).toEqual(['call-7'])
  })

  it('describes under the lease with no sd model and reports the phases', async () => {
    const { studio, targets, activations, calls, views, removed, described } = harness([png])
    const result = await studio.describe(job, { image: png, question: 'Is there a boat?' })
    expect(result).toEqual({ text: 'A lighthouse.' })
    expect(targets).toEqual(['none'])
    expect(activations).toEqual([{ lease: granted[0], target: 'none' }])
    expect(described).toEqual([{ image: png, question: 'Is there a boat?', signal: job.signal }])
    expect(calls).toEqual([])
    expect(views.every(view => view.key === 'call-7' && view.operation === 'describe')).toBe(true)
    expect(phases(views)).toEqual(['waiting:0/1', 'waiting:0/1', 'unloading:0/1', 'unloading:0/1', 'running:1/1'])
    expect(removed).toEqual(['call-7'])
  })

  it('does not retry a failed description and releases its progress view', async () => {
    const failed = new StudioError('The vision model failed to describe the image; try again.')
    let attempts = 0
    const { studio, removed, activations } = harness([png], {
      describe: () => {
        attempts += 1
        return Promise.reject(failed)
      },
    })
    await expect(studio.describe(job, { image: png, question: 'q' })).rejects.toBe(failed)
    expect(attempts).toBe(1)
    expect(activations).toHaveLength(1)
    expect(removed).toEqual(['call-7'])
  })
})

describe('failureReason', () => {
  it('keeps the kind of an SdError and calls anything unclassified internal', () => {
    expect(failureReason(new SdError('rejected', 'refused'))).toBe('rejected')
    expect(failureReason(new SdError('timeout', 'too slow'))).toBe('timeout')
    expect(failureReason(new StudioError('failed'))).toBe('failed')
    expect(failureReason(new StudioError('not set up', { reason: 'setup' }))).toBe('setup')
    expect(failureReason(new Error('boom'))).toBe('internal')
    expect(failureReason('boom')).toBe('internal')
  })

  it('classifies an error that is not a StudioError without the invalid class, and logs a cause beside its message', () => {
    expect(otherFailureReason(new GpuLeaseError('lost', 'gone'))).toBe('failed')
    expect(otherFailureReason(DOWN)).toBe('down')
    expect(otherFailureReason(new Error('boom'))).toBe('internal')
    expect(failureDetail(new StudioError('Image generation failed.', { cause: OOM }))).toBe(`StudioError: Image generation failed. (cause: SdError: ${OOM.message})`)
    expect(failureDetail('boom')).toBe('boom')
  })

  it('shows a model a StudioError\'s own text and the fixed text of any other failure class', () => {
    expect(modelFailureText(new StudioError('The image is too small.', { reason: 'invalid' }))).toBe('The image is too small.')
    expect(modelFailureText(new GpuLeaseError('busy', 'dsh-sd queue full'))).toBe(FAILURE_TEXT['gpu-busy'])
    expect(modelFailureText(new Error('boom http://dsh-sd:7860'))).toBe('The image job failed unexpectedly; tell the user.')
  })
})
