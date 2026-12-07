/**
 * Image description by a vision model on Ollama, behind the `image_describe`
 * tool and usable by any other host of the image tools. One non-streaming
 * `POST /api/generate` carries the image, fitted to `maxEdge` and re-encoded
 * as PNG, and the question. The caller holds the dsh-sd GPU lease with no sd
 * model loaded, so the vision model has the GPU to itself, and `keep_alive`
 * lets Ollama unload it after the answer. `qwen3-vl:4b` on this Ollama thinks
 * before it answers even though the request sends `think: false`; only the
 * `response` text is used, and the thinking text is never returned or logged.
 * Imports no Cordis, Session, tool or Workspace API. Model-visible errors
 * never name an address or a command. The address and the reason of an
 * unreachable Ollama or an error status go to the `cause` of the thrown
 * error, which the caller logs; other detail goes to `warn`.
 * @module dsh-image-studio/describe
 */

import { z } from 'zod'
import { DESCRIBE_QUESTION_MAX_CHARS } from './config.ts'
import { errorMessage, isTimeout, requestSignal, seconds } from './http.ts'
import type { FetchLike } from './http.ts'
import { encodeBase64, fitSize, pngSize, resizePng, toPng } from './raster.ts'
import { StudioError } from './studio-error.ts'

/** The question asked when the caller gives none. */
export const DEFAULT_DESCRIBE_QUESTION = 'Describe this image in detail: the subject, the setting, colours, any text in it, and anything unusual.'

const GenerateResponse = z.object({
  response: z.string(),
  done_reason: z.string().optional(),
  eval_count: z.number().optional(),
})

const FAILED = 'The vision model failed to describe the image; try again.'

/** Model, limits and transport of one description; the Host service fills them from Config. */
export interface DescribeOptions {
  readonly fetch: FetchLike
  /** Ollama base URL; it appears only in log lines. */
  readonly baseURL: string
  /** Ollama model name of the vision model. */
  readonly model: string
  /** Context window of the request (`options.num_ctx`). */
  readonly numCtx: number
  /** Seconds Ollama keeps the model loaded after the answer; 0 unloads it at once. */
  readonly keepAliveS: number
  /** Longest output in tokens, thinking included (`options.num_predict`). */
  readonly maxTokens: number
  /** Long edge the image is fitted to before it is sent. */
  readonly maxEdge: number
  /** Deadline of the whole request, the model load included. */
  readonly timeoutMs: number
  /** Log sink for addresses and Ollama's error text. */
  readonly warn: (message: string) => void
}

/**
 * The question a description asks.
 * @param question - the caller's question; blank or absent asks {@link DEFAULT_DESCRIBE_QUESTION}.
 * @returns the trimmed question, or the default one.
 * @throws StudioError (`invalid`) when the trimmed question is longer than 2000 characters.
 */
export function describeQuestion(question: string | undefined): string {
  const trimmed = question?.trim() ?? ''
  if (trimmed.length > DESCRIBE_QUESTION_MAX_CHARS) {
    throw new StudioError(`question must be at most ${DESCRIBE_QUESTION_MAX_CHARS} characters`, { reason: 'invalid' })
  }
  return trimmed === '' ? DEFAULT_DESCRIBE_QUESTION : trimmed
}

/**
 * Describe one image.
 * @param image - PNG, JPEG, WebP or GIF bytes.
 * @param question - what to look for; blank asks {@link DEFAULT_DESCRIBE_QUESTION}.
 * @param options - model, limits and transport.
 * @param signal - the caller's cancellation; its reason is rethrown.
 * @returns the answer, trimmed.
 * @throws StudioError with model-safe text: `invalid` for a question that is too long or bytes that are not an image,
 *   `setup` when Ollama does not have the model, `failed` when the model cannot be reached, times out, fails, or
 *   answers nothing.
 */
export async function describeImage(image: Uint8Array, question: string, options: DescribeOptions, signal: AbortSignal): Promise<string> {
  const prompt = describeQuestion(question)
  const png = await fitted(image, options.maxEdge)
  signal.throwIfAborted()
  const url = `${options.baseURL.replace(/\/$/u, '')}/api/generate`
  const body = {
    model: options.model,
    stream: false,
    think: false,
    keep_alive: options.keepAliveS,
    options: { num_ctx: options.numCtx, num_predict: options.maxTokens },
    prompt,
    images: [encodeBase64(png)],
  }
  let response: Response
  let text: string
  try {
    response = await options.fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: requestSignal(signal, options.timeoutMs),
    })
    text = await response.text()
  } catch (error: unknown) {
    signal.throwIfAborted()
    if (isTimeout(error)) {
      throw new StudioError(`Describing the image did not finish within ${seconds(options.timeoutMs)} s; try a simpler question, or try again later.`, { cause: error })
    }
    const cause = new Error(`image_describe: Ollama at ${options.baseURL} is not reachable: ${errorMessage(error)}`, { cause: error })
    throw new StudioError('The vision model is not reachable right now; tell the user.', { cause })
  }
  if (!response.ok) {
    // The caller logs the error with its cause, so the status and Ollama's text are logged once.
    const cause = new Error(`image_describe: ${url} answered ${response.status}: ${text.slice(0, 500)}`)
    if (response.status === 404) throw new StudioError('The vision model is not installed on this server; tell the user.', { reason: 'setup', cause })
    throw new StudioError(FAILED, { cause })
  }
  const parsed = GenerateResponse.safeParse(parseJson(text))
  if (!parsed.success) {
    // The body is not logged: it may hold the model's thinking.
    options.warn(`image_describe: ${url} answered 200 without a response text`)
    throw new StudioError(FAILED)
  }
  const answer = parsed.data.response.trim()
  const { done_reason: reason, eval_count: count } = parsed.data
  if (answer !== '') {
    // The answer is not logged; the line tells the operator that describeMaxTokens cut it short.
    if (reason === 'length') options.warn(`image_describe: the answer reached describeMaxTokens ${options.maxTokens} and is cut short`)
    return answer
  }
  if (reason === 'length' || count === options.maxTokens) {
    throw new StudioError('The description ran out of room before the answer; ask a shorter or simpler question.')
  }
  options.warn(`image_describe: ${url} answered an empty response (done_reason ${String(reason)}, eval_count ${String(count)})`)
  throw new StudioError('The vision model returned no description; try again with a different question.')
}

/** Normalize the image to PNG and fit its long edge to `maxEdge`. */
async function fitted(image: Uint8Array, maxEdge: number): Promise<Uint8Array> {
  try {
    const png = await toPng(image)
    const size = await pngSize(png)
    const fit = fitSize(size, maxEdge, 1)
    return fit.width === size.width && fit.height === size.height ? png : await resizePng(png, fit)
  } catch (error: unknown) {
    throw new StudioError('The image could not be read; give a PNG, JPEG, WebP or GIF image.', { reason: 'invalid', cause: error })
  }
}

/** The parsed body, or the parse failure itself, which the response schema refuses. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error: unknown) {
    return error
  }
}
