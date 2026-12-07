import { beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_DESCRIBE_QUESTION, describeImage, describeQuestion } from '../src/describe.ts'
import type { DescribeOptions } from '../src/describe.ts'
import { pngSize } from '../src/raster.ts'
import { failureDetail, StudioError } from '../src/studio-error.ts'
import { fakeVision, solidPng } from './support.ts'

const never = new AbortController().signal
const THINKING = 'The user wants a description. I see a red field; let me check the corners before I answer.'
let small: Uint8Array
let big: Uint8Array

beforeAll(async () => {
  small = await solidPng(64, 48)
  big = await solidPng(3000, 1500)
})

function options(fetch: DescribeOptions['fetch'], warnings: string[] = [], overrides: Partial<DescribeOptions> = {}): DescribeOptions {
  return {
    fetch, baseURL: 'http://ollama:11434', model: 'qwen3-vl:4b', numCtx: 8192, keepAliveS: 0,
    maxTokens: 1536, maxEdge: 1024, timeoutMs: 120_000, warn: (message) => { warnings.push(message) },
    ...overrides,
  }
}

/** Model-visible text never names the address, the endpoint, a pull command or the model's thinking. */
function expectModelSafe(message: string): void {
  for (const word of ['http://', 'ollama:11434', '11434', '/api/generate', 'ollama pull', 'let me check']) expect(message).not.toContain(word)
}

/** The rejection of `promise`, checked to be a model-safe StudioError. */
async function studioFailure(promise: Promise<unknown>): Promise<StudioError> {
  const error = await promise.then(() => { throw new Error('expected a rejection') }, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(StudioError)
  expectModelSafe((error as StudioError).message)
  return error as StudioError
}

describe('describeImage', () => {
  it('sends one non-streaming /api/generate request with the image, the question, num_ctx, num_predict and keep_alive', async () => {
    const vision = fakeVision({ response: '  A red square on a white table.  ', thinking: THINKING })
    const text = await describeImage(small, 'What is on the table?', options(vision.fetch), never)
    expect(text).toBe('A red square on a white table.')
    expect(vision.requests).toHaveLength(1)
    const { path, body } = vision.requests[0]!
    expect(path).toBe('/api/generate')
    expect(body).toMatchObject({
      model: 'qwen3-vl:4b', stream: false, think: false, keep_alive: 0,
      options: { num_ctx: 8192, num_predict: 1536 },
      prompt: 'What is on the table?',
    })
    const images = body.images as string[]
    expect(images).toHaveLength(1)
    expect(await pngSize(Buffer.from(images[0]!, 'base64'))).toEqual({ width: 64, height: 48 })
  })

  it('returns only the answer, never the thinking the model did first', async () => {
    const warnings: string[] = []
    const vision = fakeVision({ response: 'A red field.', thinking: THINKING, evalCount: 326, doneReason: 'stop' })
    expect(await describeImage(small, 'q', options(vision.fetch, warnings), never)).toBe('A red field.')
    expect(warnings).toEqual([])
  })

  it('returns an answer cut short by the token limit and logs one line without its text', async () => {
    const warnings: string[] = []
    const vision = fakeVision({ response: 'A red fie', thinking: THINKING, evalCount: 1536, doneReason: 'length' })
    expect(await describeImage(small, 'q', options(vision.fetch, warnings), never)).toBe('A red fie')
    expect(warnings).toEqual(['image_describe: the answer reached describeMaxTokens 1536 and is cut short'])
  })

  it('asks the default question when none is given, and fits a large image to maxEdge', async () => {
    const vision = fakeVision({ response: 'A wide red field.' })
    await describeImage(big, '   ', options(vision.fetch, [], { baseURL: 'http://ollama:11434/' }), never)
    const { path, body } = vision.requests[0]!
    expect(path).toBe('/api/generate')
    expect(body.prompt).toBe(DEFAULT_DESCRIBE_QUESTION)
    expect(await pngSize(Buffer.from((body.images as string[])[0]!, 'base64'))).toEqual({ width: 1024, height: 512 })
  })

  it('passes a configured keep_alive in seconds', async () => {
    const vision = fakeVision({ response: 'x' })
    await describeImage(small, 'q', options(vision.fetch, [], { keepAliveS: 30 }), never)
    expect(vision.requests[0]!.body.keep_alive).toBe(30)
  })

  it('says the description ran out of room when thinking used up the answer budget', async () => {
    const warnings: string[] = []
    const byReason = fakeVision({ response: '', thinking: THINKING, doneReason: 'length', evalCount: 900 })
    const failure = await studioFailure(describeImage(small, 'q', options(byReason.fetch, warnings), never))
    expect(failure.message).toBe('The description ran out of room before the answer; ask a shorter or simpler question.')
    expect(failure.reason).toBe('failed')
    const byCount = fakeVision({ response: '  ', thinking: THINKING, evalCount: 1536 })
    await expect(describeImage(small, 'q', options(byCount.fetch), never)).rejects.toThrow(failure.message)
    expect(warnings).toEqual([])
  })

  it('reports another empty answer as no description and logs no thinking', async () => {
    const warnings: string[] = []
    const vision = fakeVision({ response: '   ', thinking: THINKING, doneReason: 'stop', evalCount: 40 })
    const failure = await studioFailure(describeImage(small, 'q', options(vision.fetch, warnings), never))
    expect(failure.message).toBe('The vision model returned no description; try again with a different question.')
    expect(failure.reason).toBe('failed')
    expect(warnings).toEqual(['image_describe: http://ollama:11434/api/generate answered an empty response (done_reason stop, eval_count 40)'])
  })

  it('names a missing vision model as a setup failure, with the address and Ollama\'s text only in its cause', async () => {
    const warnings: string[] = []
    const vision = fakeVision({ status: 404, error: 'model "qwen3-vl:4b" not found, try pulling it first' })
    const failure = await studioFailure(describeImage(small, 'q', options(vision.fetch, warnings), never))
    expect(failure.message).toBe('The vision model is not installed on this server; tell the user.')
    expect(failure.reason).toBe('setup')
    expect(failureDetail(failure)).toContain('(cause: Error: image_describe: http://ollama:11434/api/generate answered 404: {"error":"model \\"qwen3-vl:4b\\" not found, try pulling it first"})')
    expect(warnings).toEqual([])
  })

  it('reports an unreachable Ollama as unavailable, with the address only in its cause', async () => {
    const warnings: string[] = []
    const failure = await studioFailure(describeImage(small, 'q', options(fakeVision('unreachable').fetch, warnings), never))
    expect(failure.message).toBe('The vision model is not reachable right now; tell the user.')
    expect(failure.reason).toBe('failed')
    expect(failureDetail(failure)).toContain('(cause: Error: image_describe: Ollama at http://ollama:11434 is not reachable: fetch failed (ECONNREFUSED)')
    expect(warnings).toEqual([])
  })

  it('reports another error answer generically, with Ollama\'s text only in its cause', async () => {
    const warnings: string[] = []
    const vision = fakeVision({ status: 500, error: 'llama runner process has terminated: CUDA error: out of memory' })
    const failure = await studioFailure(describeImage(small, 'q', options(vision.fetch, warnings), never))
    expect(failure.message).toBe('The vision model failed to describe the image; try again.')
    expect(failureDetail(failure)).toContain('answered 500: {"error":"llama runner process has terminated: CUDA error: out of memory"}')
    expect(warnings).toEqual([])
  })

  it('reports a 200 answer without a response text generically, without logging the body', async () => {
    const warnings: string[] = []
    for (const raw of ['<html>gateway</html>', '{"thinking":"let me check","done":true}']) {
      const failure = await studioFailure(describeImage(small, 'q', options(fakeVision({ raw }).fetch, warnings), never))
      expect(failure.message).toBe('The vision model failed to describe the image; try again.')
    }
    expect(warnings).toEqual([
      'image_describe: http://ollama:11434/api/generate answered 200 without a response text',
      'image_describe: http://ollama:11434/api/generate answered 200 without a response text',
    ])
  })

  it('times out with the configured seconds', async () => {
    const hanging: DescribeOptions['fetch'] = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) })
    })
    const failure = await studioFailure(describeImage(small, 'q', options(hanging, [], { timeoutMs: 20 }), never))
    expect(failure.message).toBe('Describing the image did not finish within 0 s; try a simpler question, or try again later.')
  })

  it('rethrows the caller\'s abort reason while the request runs, and sends nothing once cancelled', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<undefined>()
    const hanging: DescribeOptions['fetch'] = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) })
      started.resolve(undefined)
    })
    const reason = new Error('user cancelled')
    const pending = describeImage(small, 'q', options(hanging), controller.signal)
    await started.promise
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    const vision = fakeVision({ response: 'x' })
    await expect(describeImage(small, 'q', options(vision.fetch), controller.signal)).rejects.toBe(reason)
    expect(vision.requests).toEqual([])
  })

  it('refuses bytes that are not an image as an invalid request', async () => {
    const vision = fakeVision({ response: 'x' })
    const failure = await studioFailure(describeImage(new Uint8Array([1, 2, 3]), 'q', options(vision.fetch), never))
    expect(failure.message).toBe('The image could not be read; give a PNG, JPEG, WebP or GIF image.')
    expect(failure.reason).toBe('invalid')
    expect(vision.requests).toEqual([])
  })
})

describe('describeQuestion', () => {
  it('trims the question, asks the default one for a blank or absent question, and refuses one above 2000 characters', () => {
    expect(describeQuestion('  What colour is it? ')).toBe('What colour is it?')
    expect(describeQuestion(undefined)).toBe(DEFAULT_DESCRIBE_QUESTION)
    expect(describeQuestion(' ')).toBe(DEFAULT_DESCRIBE_QUESTION)
    expect(describeQuestion('x'.repeat(2000))).toHaveLength(2000)
    expect(() => describeQuestion('x'.repeat(2001))).toThrow(expect.objectContaining({
      name: 'StudioError', message: 'question must be at most 2000 characters', reason: 'invalid',
    }) as Error)
  })

  it('refuses a question that is too long before sending anything', async () => {
    const vision = fakeVision({ response: 'x' })
    await expect(describeImage(small, 'x'.repeat(2001), options(vision.fetch), never)).rejects.toThrow('question must be at most 2000 characters')
    expect(vision.requests).toEqual([])
  })
})
