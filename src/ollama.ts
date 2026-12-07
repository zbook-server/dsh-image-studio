/**
 * Frees Ollama's VRAM for an image job: every model with bytes on the GPU,
 * whoever loaded it, is asked to unload with `keep_alive: 0`, then `/api/ps`
 * is polled until none is listed. A model that is still answering a request
 * stays loaded until that request finishes, so the wait never interrupts a
 * streaming chat reply. Ollama applies the keep_alive of the last request
 * that used a model, so another person's request can undo the unload: a
 * model that stays listed is asked again once `repeatMs` has passed since
 * the last accepted request, and a model whose request failed, or that left
 * the list and came back, is asked on the next poll. Only models the
 * current poll lists are asked, so an unload request never loads a model.
 * @module dsh-image-studio/ollama
 */

import { z } from 'zod'
import { GpuLeaseError } from './backend.ts'
import type { Clock } from './clock.ts'
import type { FetchLike } from './http.ts'
import { errorMessage, requestSignal, seconds } from './http.ts'

const PsResponse = z.object({
  models: z.array(z.object({ name: z.string(), size_vram: z.number().optional() })),
})

const UNEXPECTED = 'The GPU could not be freed for the image job: the chat model server gave an unexpected answer. Try again later.'

/** Inputs of {@link OllamaGpu}. */
export interface OllamaGpuOptions {
  /** Ollama origin; it appears only in log messages. */
  readonly baseURL: string
  readonly fetch: FetchLike
  readonly clock: Clock
  /** Longest total wait for the GPU. */
  readonly timeoutMs: number
  /** Least time between two accepted unload requests for one model that stays listed. */
  readonly repeatMs: number
  readonly pollIntervalMs: number
  /** Deadline for one HTTP request. */
  readonly requestTimeoutMs: number
  /** Receives log detail (addresses, statuses, causes). */
  readonly warn: (message: string) => void
}

/** Ollama's side of the GPU lease. */
export class OllamaGpu {
  /** @param options - endpoint, transport, clock and limits. */
  constructor(private readonly options: OllamaGpuOptions) {}

  /**
   * List the models that hold VRAM; a model without `size_vram` counts as on the GPU.
   * @param signal - cancellation.
   * @returns model names, or null when Ollama cannot be reached (nothing of it holds the GPU then).
   * @throws GpuLeaseError `unavailable` when Ollama answers an error status or an unexpected body.
   */
  async gpuModels(signal: AbortSignal): Promise<string[] | null> {
    const { baseURL, fetch, requestTimeoutMs, warn } = this.options
    let response: Response
    try {
      response = await fetch(`${baseURL}/api/ps`, { signal: requestSignal(signal, requestTimeoutMs) })
    } catch (error) {
      signal.throwIfAborted()
      warn(`Ollama is not reachable at ${baseURL} (${errorMessage(error)}); treating the GPU as free`)
      return null
    }
    if (!response.ok) {
      await response.body?.cancel()
      warn(`Ollama ${baseURL}/api/ps answered HTTP ${response.status}`)
      throw new GpuLeaseError('unavailable', UNEXPECTED)
    }
    const parsed = PsResponse.safeParse(await response.json().catch((error: unknown) => error))
    if (!parsed.success) {
      warn(`Ollama ${baseURL}/api/ps answered an unexpected body`)
      throw new GpuLeaseError('unavailable', UNEXPECTED)
    }
    return parsed.data.models.filter(model => (model.size_vram ?? 1) > 0).map(model => model.name)
  }

  /**
   * Ask every GPU model to unload and wait until none is listed.
   * @param signal - cancellation.
   * @returns completion once `/api/ps` lists no GPU model.
   * @throws GpuLeaseError `busy` when GPU models remain after `timeoutMs`, `unavailable` as {@link OllamaGpu.gpuModels}.
   */
  async free(signal: AbortSignal): Promise<void> {
    const { clock, timeoutMs, pollIntervalMs, repeatMs } = this.options
    const deadline = clock.now() + timeoutMs
    /** When Ollama last accepted an unload request for each model still listed. */
    const accepted = new Map<string, number>()
    for (;;) {
      const loaded = await this.gpuModels(signal)
      if (loaded === null || loaded.length === 0) return
      for (const model of accepted.keys()) {
        if (!loaded.includes(model)) accepted.delete(model)
      }
      for (const model of loaded) {
        const at = accepted.get(model)
        if (at !== undefined && clock.now() - at < repeatMs) continue
        if (await this.unload(model, signal)) accepted.set(model, clock.now())
        else accepted.delete(model)
      }
      if (clock.now() >= deadline) {
        const still = loaded.length === 1 ? `the chat model ${loaded.join('')} is` : `the chat models ${loaded.join(', ')} are`
        throw new GpuLeaseError(
          'busy',
          `Timed out after ${seconds(timeoutMs)} s waiting for the GPU: ${still} still loaded`
          + ' (a chat reply may still be streaming). Try again when it finishes.',
        )
      }
      await clock.sleep(pollIntervalMs, signal)
    }
  }

  /** Request one unload; true when Ollama accepted it. A failed request is logged and the wait continues. */
  private async unload(model: string, signal: AbortSignal): Promise<boolean> {
    const { baseURL, fetch, requestTimeoutMs, warn } = this.options
    try {
      const response = await fetch(`${baseURL}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, keep_alive: 0 }),
        signal: requestSignal(signal, requestTimeoutMs),
      })
      await response.body?.cancel()
      if (response.ok) return true
      warn(`Ollama refused to unload ${model} (HTTP ${response.status}); still waiting for it`)
    } catch (error) {
      signal.throwIfAborted()
      warn(`Ollama unload request for ${model} failed (${errorMessage(error)}); still waiting for it`)
    }
    return false
  }
}
