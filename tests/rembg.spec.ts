import { beforeAll, describe, expect, it } from 'vitest'
import type { RembgOutcome, RembgRun } from '../src/rembg.ts'
import { removeBackground } from '../src/rembg.ts'
import { StudioError } from '../src/studio-error.ts'
import { solidPng } from './support.ts'

const never = new AbortController().signal
const STDERR = 'PIL.UnidentifiedImageError: cannot identify image file /tmp/dsh-convert-x/in at /usr/local/lib/dsh-rembg/rembg.py'
let png: Uint8Array

beforeAll(async () => { png = await solidPng(16, 16) })

const outcome = (over: Partial<RembgOutcome> = {}): RembgOutcome => ({
  stdout: new Uint8Array(), overflowed: false, timedOut: false, outOfMemory: false, exitCode: 0, signal: null, stderr: '', ...over,
})

/** A fake converter that records each run, its stdin bytes included. */
function setup(result: RembgOutcome | Error) {
  const runs: RembgRun[] = []
  const stdin: Uint8Array[][] = []
  const warnings: string[] = []
  const options = {
    timeoutMs: 120_000,
    maxOutputBytes: 1234,
    warn: (message: string) => { warnings.push(message) },
    convert: async (run: RembgRun): Promise<RembgOutcome> => {
      runs.push(run)
      const chunks: Uint8Array[] = []
      for await (const chunk of run.input) chunks.push(chunk)
      stdin.push(chunks)
      if (result instanceof Error) throw result
      return result
    },
  }
  return { runs, stdin, warnings, options }
}

/** The error `removeBackground` rejects with. */
async function failure(result: RembgOutcome | Error, signal = never): Promise<{ error: unknown; warnings: string[] }> {
  const { options, warnings } = setup(result)
  const error = await removeBackground(png, options, signal).then(() => undefined, (reason: unknown) => reason)
  return { error, warnings }
}

/** What a StudioError tells the model; asserts the type. */
function modelText(error: unknown): string {
  expect(error).toBeInstanceOf(StudioError)
  return (error as StudioError).message
}

describe('removeBackground', () => {
  it('sends the image on stdin with no arguments and the configured bounds, and returns the cut-out', async () => {
    const { options, runs, stdin } = setup(outcome({ stdout: png }))
    const controller = new AbortController()
    const result = await removeBackground(png, options, controller.signal)
    expect(result).toEqual(png)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ args: [], maxOutputBytes: 1234, timeoutMs: 120_000, signal: controller.signal })
    expect(stdin).toEqual([[png]])
  })

  it('reports a memory-limit overrun without naming the process', async () => {
    const { error, warnings } = await failure(outcome({ outOfMemory: true, exitCode: 4, stderr: 'MemoryError: the converter exceeded its memory limit' }))
    expect(modelText(error)).toBe('The image is too large for background removal: it does not fit the memory limit. Try a smaller image.')
    expect((error as StudioError).reason).toBe('failed')
    expect(warnings).toEqual(['local-image-studio: background removal ran out of memory'])
  })

  it('reports a timeout in seconds', async () => {
    const { error } = await failure(outcome({ timedOut: true, exitCode: null, signal: 'SIGTERM' }))
    expect(modelText(error)).toBe('Background removal did not finish within 120 s.')
  })

  it('reports output above the cap as no image', async () => {
    const { error, warnings } = await failure(outcome({ overflowed: true, exitCode: null, signal: 'SIGTERM', stdout: png }))
    expect(modelText(error)).toBe('Background removal returned no image.')
    expect(warnings).toEqual(['local-image-studio: background removal wrote more than 1234 bytes'])
  })

  it('reports exit 2 as an unreadable image and logs the script diagnostics', async () => {
    const { error, warnings } = await failure(outcome({ exitCode: 2, stderr: STDERR }))
    expect(modelText(error)).toBe('The file is not an image background removal can read; use a PNG or JPEG image.')
    expect((error as StudioError).reason).toBe('invalid')
    expect(warnings).toEqual([`local-image-studio: background removal refused the image: ${STDERR}`])
  })

  it.each([
    ['exit 3 with diagnostics', outcome({ exitCode: 3, stderr: 'FileNotFoundError: the u2net model file is missing from U2NET_HOME' }), 'FileNotFoundError: the u2net model file is missing from U2NET_HOME'],
    ['another exit code', outcome({ exitCode: 1, stderr: 'Traceback' }), 'Traceback'],
    ['a signal without stderr', outcome({ exitCode: null, signal: 'SIGKILL' }), 'exit SIGKILL'],
    ['an exit code without stderr', outcome({ exitCode: 5 }), 'exit 5'],
  ])('reports %s as not set up and logs the detail', async (_name, result, detail) => {
    const { error, warnings } = await failure(result)
    expect(modelText(error)).toBe('Background removal is not set up on this machine; tell the user.')
    expect((error as StudioError).reason).toBe('setup')
    expect(warnings).toEqual([`local-image-studio: background removal failed: ${detail}`])
  })

  it('reports a runner that cannot start (for example an unavailable sandbox) as not set up', async () => {
    const { error, warnings } = await failure(new Error('Landlock is not enforced: /usr/local/bin/landlock-run denied'))
    expect(modelText(error)).toBe('Background removal is not set up on this machine; tell the user.')
    expect((error as StudioError).reason).toBe('setup')
    expect(warnings).toEqual(['local-image-studio: background removal could not run: Landlock is not enforced: /usr/local/bin/landlock-run denied'])
  })

  it.each([
    ['empty output', new Uint8Array()],
    ['output that is not a PNG', new TextEncoder().encode('oops')],
  ])('reports %s on exit 0 as no image', async (_name, stdout) => {
    const { error, warnings } = await failure(outcome({ stdout }))
    expect(modelText(error)).toBe('Background removal returned no image.')
    expect(warnings).toHaveLength(1)
  })

  it('never puts a path, a binary name or process output in a model-visible text', async () => {
    const results = [
      outcome({ outOfMemory: true, stderr: STDERR }),
      outcome({ timedOut: true, stderr: STDERR }),
      outcome({ overflowed: true, stderr: STDERR }),
      outcome({ exitCode: 2, stderr: STDERR }),
      outcome({ exitCode: 3, stderr: STDERR }),
      outcome({ stdout: new TextEncoder().encode('oops'), stderr: STDERR }),
      new Error(STDERR),
    ]
    for (const result of results) {
      const { error } = await failure(result)
      expect(modelText(error)).not.toMatch(/\/|rembg\.py|rebuild|python|landlock|stderr|traceback|PIL\./iu)
    }
  })

  it('rethrows the cancellation reason when the runner rejects after an abort', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    controller.abort(reason)
    const { error, warnings } = await failure(new Error('terminated'), controller.signal)
    expect(error).toBe(reason)
    expect(warnings).toEqual([])
  })

  it('rethrows the cancellation reason when the run finished but the call was aborted meanwhile', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled by the user')
    const { options } = setup(outcome({ stdout: png }))
    const convert = options.convert
    options.convert = async (run) => {
      const result = await convert(run)
      controller.abort(reason)
      return result
    }
    await expect(removeBackground(png, options, controller.signal)).rejects.toBe(reason)
  })
})
