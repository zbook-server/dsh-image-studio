/**
 * HTTP helpers shared by the Ollama, dsh-sd lease and sd-server clients.
 * @module dsh-image-studio/http
 */

/**
 * The part of `fetch` the clients call; the global `fetch` satisfies it.
 * @param url - absolute URL.
 * @param init - method, headers, body and signal.
 * @returns the response.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Combine the caller's cancellation with a per-request deadline.
 * @param signal - caller cancellation.
 * @param timeoutMs - deadline for this request.
 * @returns a signal that aborts on either.
 */
export function requestSignal(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
}

/**
 * Readable text of a thrown value for logs, including a Node errno code carried as `cause.code`.
 * @param error - caught value.
 * @returns one line of text.
 */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause: unknown = error.cause
  const code = typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? ` (${cause.code})`
    : ''
  return `${error.message}${code}`
}

/**
 * Whether a fetch rejection came from an `AbortSignal.timeout` deadline rather than the caller's cancellation.
 * @param error - caught value.
 * @returns true for a `TimeoutError`.
 */
export function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError'
}

/**
 * Whole seconds for messages.
 * @param ms - duration in milliseconds.
 * @returns the rounded number of seconds as text.
 */
export function seconds(ms: number): string {
  return String(Math.round(ms / 1000))
}
