/**
 * `SdBackend` over the dsh-sd container (the companion dsh-sd project's `sd_control.py`), bound to
 * one granted GPU lease. The control server loads one model set at a time
 * (`POST /model`, which answers once the set is ready; `POST /unload`, which
 * stops it for a job that needs no sd model; `GET /health`) and
 * forwards every `/sdcpp/v1/*` path to the loaded stable-diffusion.cpp
 * sd-server, so one base URL serves both. Every request carries
 * `Authorization: Bearer <token>`; every request except `GET /health` also
 * carries the lease in `X-Dsh-Sd-Lease`. Guidance and the sampler are not
 * sent: each model set's `--cfg-scale` and `--sampling-method` in
 * the companion dsh-sd project's `models.json` are the server defaults. Thrown messages are
 * model-safe and name only "the image server (dsh-sd)"; the address, HTTP
 * reasons, errno codes, hints and the shortened lease id go to `warn`, and the
 * token never does. A ComfyUI backend would replace only this file.
 * API: https://github.com/leejet/stable-diffusion.cpp/blob/master/examples/server/api.md
 * @module dsh-image-studio/sdcpp-backend
 */

import { z } from 'zod'
import type { SdBackend, SdEditRequest, SdGenerateRequest, SdLeaseId, SdModelSet, SdTarget } from './backend.ts'
import { GpuLeaseError, SdError } from './backend.ts'
import type { Clock } from './clock.ts'
import type { FetchLike } from './http.ts'
import { errorMessage, isTimeout, requestSignal, seconds } from './http.ts'
import { encodeBase64, isPng, pngSize, resizePng } from './raster.ts'
import { SD_LEASE_HEADER, SD_LOST_MESSAGE, SD_SETUP_MESSAGE, SD_UNAVAILABLE_MESSAGE } from './sd-lease.ts'

const ModelSetName = z.enum(['turbo', 'klein'])
const ModelResponse = z.object({ loaded: ModelSetName })
const HealthResponse = z.object({ loaded: ModelSetName.nullable() })
const UnloadResponse = z.object({ loaded: z.null() })
const ErrorBody = z.object({ error: z.string() })
const SubmitResponse = z.object({ id: z.string().min(1) })
const Images = z.array(z.object({ b64_json: z.string() }))
const JobResponse = z.object({
  status: z.string(),
  result: z.object({ images: Images }).nullish(),
  error: z.object({ message: z.string().optional() }).nullish(),
})
type JobResponse = z.infer<typeof JobResponse>
const UpscaleResponse = z.object({ images: Images })

const LOGS_HINT = 'Check: the logs of the image server'
const STATUS_HINT = 'Check: that the image server is running'
const TOKEN_HINT = 'Check: the configured sdTokenFile holds the image server\'s bearer token'
const TRY_LATER = 'Try again later, and tell the user if it keeps failing.'
const CRASHED = 'it probably ran out of memory and is restarting'
/** Longest part of a refusal body quoted in a message or log line. */
const MAX_QUOTED_CHARS = 300

/** Inputs of {@link SdCppBackend}. */
export interface SdCppBackendOptions {
  /** Base URL of the dsh-sd control server (Config `sdControlURL`); it appears only in log lines. */
  readonly controlURL: string
  /** dsh-sd bearer token (the content of Config `sdTokenFile`). */
  readonly token: string
  /** The granted lease every request except `GET /health` names. */
  readonly lease: SdLeaseId
  readonly fetch: FetchLike
  readonly clock: Clock
  /** Deadline for one `POST /model` (Config `sdLoadTimeoutMs`). */
  readonly loadTimeoutMs: number
  /** Longest time for one job from submit to result, and the deadline of one upscale request. */
  readonly jobTimeoutMs: number
  readonly pollIntervalMs: number
  /** Deadline for one other HTTP request. */
  readonly requestTimeoutMs: number
  readonly turboSteps: number
  readonly kleinSteps: number
  /** Upscaler file stem in the model sets' `--hires-upscalers-dir` (a ×4 model). */
  readonly upscaler: string
  /** Receives log detail. */
  readonly warn: (message: string) => void
}

/** One request to dsh-sd. */
interface SendOptions {
  readonly body?: Record<string, unknown> | undefined
  readonly signal: AbortSignal
  /** Whether the request names the lease; only `GET /health` does not. */
  readonly leased: boolean
}

/** stable-diffusion.cpp implementation of {@link SdBackend}, bound to one dsh-sd lease. */
export class SdCppBackend implements SdBackend {
  /** The set the last `activate` loaded or found loaded; upscaling runs on it. */
  private active: SdModelSet | undefined

  /** @param options - control URL, token, lease, transport, clock and model settings. */
  constructor(private readonly options: SdCppBackendOptions) {}

  async activate(target: SdTarget, signal: AbortSignal): Promise<void> {
    this.active = undefined
    if (target === 'none') {
      const body = await this.control('/unload', 'POST /unload', {}, 'free the GPU', signal)
      if (!UnloadResponse.safeParse(body).success) {
        this.options.warn(`dsh-sd answered POST /unload without confirming that no model is loaded. ${LOGS_HINT}`)
        throw new SdError('down', `The image server (dsh-sd) did not confirm freeing the GPU. ${TRY_LATER}`)
      }
      return
    }
    const loaded = target === 'any' ? await this.loadedSet(signal) : null
    if (loaded !== null) {
      this.active = loaded
      return
    }
    const set = target === 'any' ? 'turbo' : target
    const label = `POST /model ${set}`
    const parsed = ModelResponse.safeParse(await this.control('/model', label, { name: set }, `load the ${set} model`, signal))
    if (!parsed.success || parsed.data.loaded !== set) {
      this.options.warn(`dsh-sd answered ${label} without confirming that ${set} is loaded. ${LOGS_HINT}`)
      throw new SdError('down', `The image server (dsh-sd) did not confirm loading the ${set} model. ${TRY_LATER}`)
    }
    this.active = set
  }

  generate(request: SdGenerateRequest, signal: AbortSignal): Promise<Uint8Array> {
    return this.runJob('turbo', {
      prompt: request.prompt,
      negative_prompt: '',
      seed: request.seed,
      width: request.width,
      height: request.height,
      sample_params: { sample_steps: this.options.turboSteps },
      output_format: 'png',
      ...request.init === undefined ? {} : { init_image: encodeBase64(request.init.image), strength: request.init.strength },
      ...request.mask === undefined ? {} : { mask_image: encodeBase64(request.mask) },
    }, signal)
  }

  edit(request: SdEditRequest, signal: AbortSignal): Promise<Uint8Array> {
    const image = encodeBase64(request.image)
    return this.runJob('klein', {
      prompt: request.instruction,
      negative_prompt: '',
      seed: request.seed,
      width: request.width,
      height: request.height,
      ref_images: [image],
      sample_params: { sample_steps: this.options.kleinSteps },
      output_format: 'png',
      ...request.mask === undefined ? {} : {
        init_image: image, mask_image: encodeBase64(request.mask.image), strength: request.mask.strength,
      },
    }, signal)
  }

  async upscale(image: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    const set = this.active
    const source = await pngSize(image)
    const label = 'POST /sdcpp/v1/upscale'
    const response = await this.request(set, label, 'POST', '/sdcpp/v1/upscale', {
      image: encodeBase64(image), upscaler: this.options.upscaler, repeats: 1, output_format: 'png',
    }, signal, this.options.jobTimeoutMs)
    if (!response.ok) throw await this.jobRefusal(response, set, label)
    const parsed = UpscaleResponse.safeParse(await readJson(response))
    const first = parsed.success ? parsed.data.images[0] : undefined
    if (first === undefined) {
      this.options.warn(`dsh-sd answered ${label} without an image`)
      throw new SdError('rejected', `${server(set)} answered the upscale without an image.`)
    }
    return resizePng(this.decodePng(first.b64_json, set), { width: source.width * 2, height: source.height * 2 })
  }

  /**
   * One leased model switch (`POST /model` or `POST /unload`) under the load deadline; `what` names the step in
   * messages ("load the turbo model").
   */
  private async control(path: string, label: string, body: Record<string, unknown>, what: string, signal: AbortSignal): Promise<unknown> {
    const { loadTimeoutMs, warn } = this.options
    let response: Response
    try {
      response = await this.send('POST', path, { body, signal: requestSignal(signal, loadTimeoutMs), leased: true })
    } catch (error) {
      signal.throwIfAborted()
      if (isTimeout(error)) {
        warn(`dsh-sd did not answer ${label} within ${seconds(loadTimeoutMs)} s. ${LOGS_HINT}`)
        throw new SdError('down', `The image server (dsh-sd) did not ${what} within ${seconds(loadTimeoutMs)} s. ${TRY_LATER}`, { cause: error })
      }
      throw this.unreachable(label, error)
    }
    if (!response.ok) {
      throw await this.refusal(response, label, () => new SdError('down', `The image server (dsh-sd) could not ${what}. ${TRY_LATER}`))
    }
    return readJson(response)
  }

  /** The set dsh-sd reports as loaded, or null. */
  private async loadedSet(signal: AbortSignal): Promise<SdModelSet | null> {
    const label = 'GET /health'
    let response: Response
    try {
      response = await this.send('GET', '/health', { signal: requestSignal(signal, this.options.requestTimeoutMs), leased: false })
    } catch (error) {
      signal.throwIfAborted()
      throw this.unreachable(label, error)
    }
    const parsed = HealthResponse.safeParse(await (response.ok ? readJson(response) : discard(response)))
    if (!parsed.success) {
      this.options.warn(`dsh-sd answered ${label} with HTTP ${response.status} and no loaded model set. ${LOGS_HINT}`)
      throw new SdError('down', `The image server (dsh-sd) did not report which model is loaded. ${TRY_LATER}`)
    }
    return parsed.data.loaded
  }

  private async runJob(set: SdModelSet, body: Record<string, unknown>, signal: AbortSignal): Promise<Uint8Array> {
    const { clock, jobTimeoutMs, pollIntervalMs, requestTimeoutMs, warn } = this.options
    const label = `POST /sdcpp/v1/img_gen (${set})`
    const submit = await this.request(set, label, 'POST', '/sdcpp/v1/img_gen', body, signal, requestTimeoutMs)
    if (!submit.ok) throw await this.jobRefusal(submit, set, label)
    const submitted = SubmitResponse.safeParse(await readJson(submit))
    if (!submitted.success) {
      warn(`dsh-sd answered ${label} without a job id`)
      throw new SdError('rejected', `${server(set)} accepted the job without a job id.`)
    }
    const id = submitted.data.id
    const deadline = clock.now() + jobTimeoutMs
    try {
      for (;;) {
        await clock.sleep(pollIntervalMs, signal)
        const state = await this.poll(set, id, signal)
        if (state.status === 'completed') {
          const first = state.result?.images[0]
          if (first === undefined) throw new SdError('failed', `${server(set)} finished the job without an image.`)
          return this.decodePng(first.b64_json, set)
        }
        if (state.status === 'failed') {
          throw new SdError('failed', `${server(set)} could not make the image: ${state.error?.message ?? 'no reason given'}`)
        }
        if (state.status === 'cancelled') throw new SdError('failed', `${server(set)} cancelled the job.`)
        if (clock.now() >= deadline) {
          throw new SdError('timeout', `${server(set)} did not finish the image within ${seconds(jobTimeoutMs)} s.`)
        }
      }
    } catch (error) {
      if (signal.aborted || (error instanceof SdError && error.kind === 'timeout')) await this.cancel(id)
      throw error
    }
  }

  private async poll(set: SdModelSet, id: string, signal: AbortSignal): Promise<JobResponse> {
    const label = `GET /sdcpp/v1/jobs/${id}`
    const response = await this.request(set, label, 'GET', `/sdcpp/v1/jobs/${encodeURIComponent(id)}`, undefined, signal, this.options.requestTimeoutMs)
    if (!response.ok) throw await this.jobRefusal(response, set, label)
    const parsed = JobResponse.safeParse(await readJson(response))
    if (!parsed.success) {
      this.options.warn(`dsh-sd answered ${label} with an unexpected body`)
      throw new SdError('rejected', `${server(set)} answered the job status with an unexpected body.`)
    }
    return parsed.data
  }

  /** Ask sd-server to drop a job; sd-server cancels only queued jobs, and a running one finishes with its result dropped. */
  private async cancel(id: string): Promise<void> {
    const label = `POST /sdcpp/v1/jobs/${id}/cancel`
    try {
      const response = await this.send('POST', `/sdcpp/v1/jobs/${encodeURIComponent(id)}/cancel`, {
        signal: AbortSignal.timeout(this.options.requestTimeoutMs), leased: true,
      })
      await discard(response)
    } catch (error) {
      this.options.warn(`dsh-sd did not take ${label}: ${errorMessage(error)}`)
    }
  }

  /** A leased request during a job: a transport failure means dsh-sd or its sd-server died or hung. */
  private async request(
    set: SdModelSet | undefined, label: string, method: string, path: string,
    body: Record<string, unknown> | undefined, signal: AbortSignal, timeoutMs: number,
  ): Promise<Response> {
    try {
      return await this.send(method, path, { body, signal: requestSignal(signal, timeoutMs), leased: true })
    } catch (error) {
      signal.throwIfAborted()
      this.options.warn(`dsh-sd at ${this.options.controlURL} stopped responding to ${label}: ${errorMessage(error)}. ${LOGS_HINT}`)
      throw new SdError('failed', `${server(set)} stopped responding during the job; ${CRASHED}.`, { cause: error })
    }
  }

  private send(method: string, path: string, options: SendOptions): Promise<Response> {
    const { controlURL, token, lease, fetch } = this.options
    const headers: Record<string, string> = { authorization: `Bearer ${token}` }
    if (options.leased) headers[SD_LEASE_HEADER] = lease
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    return fetch(`${controlURL}${path}`, {
      method,
      headers,
      ...options.body === undefined ? {} : { body: JSON.stringify(options.body) },
      signal: options.signal,
    })
  }

  /** dsh-sd cannot be reached: the container is stopped, restarting, or not on the network. */
  private unreachable(label: string, error: unknown): SdError {
    this.options.warn(`dsh-sd at ${this.options.controlURL} could not be reached for ${label}: ${errorMessage(error)}. ${STATUS_HINT}`)
    return new SdError('down', SD_UNAVAILABLE_MESSAGE, { cause: error })
  }

  /** A refusal of a job request: 5xx means the forwarded server failed or died, any other status a refused request. */
  private jobRefusal(response: Response, set: SdModelSet | undefined, label: string): Promise<Error> {
    return this.refusal(response, label, (status, reason) => status >= 500
      ? new SdError('failed', `${server(set)} could not run the job (HTTP ${status}); ${CRASHED}.`)
      : new SdError('rejected', `${server(set)} refused the request (HTTP ${status}): ${reason}`))
  }

  /**
   * Log a non-OK answer with the lease id shortened and map it: 401 is a
   * `setup` lease error, 410 a `lost` one, 409 a refusal while the server is
   * busy, and `other` maps the rest from the status and the reason, whose
   * lease id is replaced by "its lease".
   */
  private async refusal(
    response: Response, label: string, other: (status: number, reason: string) => SdError,
  ): Promise<Error> {
    const { status } = response
    const { lease } = this.options
    const text = await reason(response)
    this.options.warn(`dsh-sd answered HTTP ${status} to ${label}: ${text.replaceAll(lease, short(lease))}. ${status === 401 ? TOKEN_HINT : LOGS_HINT}`)
    if (status === 401) return new GpuLeaseError('setup', SD_SETUP_MESSAGE)
    if (status === 410) return new GpuLeaseError('lost', SD_LOST_MESSAGE)
    if (status === 409) return new SdError('rejected', 'The image server (dsh-sd) refused the request because it was busy with another one. Try again.')
    return other(status, text.replaceAll(lease, 'its lease'))
  }

  /** Decode one result image and check that it is a PNG. */
  private decodePng(b64: string, set: SdModelSet | undefined): Uint8Array {
    const bytes = new Uint8Array(Buffer.from(b64, 'base64'))
    if (!isPng(bytes)) {
      this.options.warn(`dsh-sd returned ${bytes.byteLength} bytes that are not a PNG`)
      throw new SdError('rejected', `${server(set)} returned an image that is not a PNG.`)
    }
    return bytes
  }
}

/** `The image server (dsh-sd, turbo)`: the server and, when known, the model set, for messages. */
function server(set: SdModelSet | undefined): string {
  return set === undefined ? 'The image server (dsh-sd)' : `The image server (dsh-sd, ${set})`
}

/** First 8 characters of a lease id, as dsh-sd logs it. */
function short(id: SdLeaseId): string {
  return id.slice(0, 8)
}

/** The JSON body, or the parse failure itself, which no schema accepts. */
function readJson(response: Response): Promise<unknown> {
  return response.json().catch((error: unknown) => error)
}

/** Drop an unread body. */
async function discard(response: Response): Promise<null> {
  await response.body?.cancel()
  return null
}

/** The `error` field of a refusal body, or its first characters when it has none. */
async function reason(response: Response): Promise<string> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    // sd-server answers some refusals with plain text; it is quoted as is.
    return text.slice(0, MAX_QUOTED_CHARS)
  }
  const body = ErrorBody.safeParse(parsed)
  return body.success ? body.data.error.slice(0, MAX_QUOTED_CHARS) : text.slice(0, MAX_QUOTED_CHARS)
}
