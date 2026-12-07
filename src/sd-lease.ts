/**
 * Client of the GPU lease that dsh-sd (the companion dsh-sd project's `sd_control.py`) grants to
 * one holder at a time across every harness: `POST /lease` queues a ticket,
 * `GET /lease/<id>?wait_s=N` long-polls and renews it, `DELETE /lease/<id>`
 * releases it. Every request carries `Authorization: Bearer <token>`. A granted
 * lease that is not renewed for dsh-sd's `lease_ttl_s` expires; {@link SdLeaseClient.hold}
 * renews it while a job runs. Thrown errors are model-safe; addresses, statuses
 * and the first 8 characters of a lease id go to `warn`; the token never does.
 * @module dsh-image-studio/sd-lease
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import { z } from 'zod'
import type { SdLeaseId } from './backend.ts'
import { GpuLeaseError } from './backend.ts'
import type { Clock } from './clock.ts'
import type { FetchLike } from './http.ts'
import { errorMessage, requestSignal, seconds } from './http.ts'

/** The request header that names the granted lease on every dsh-sd GPU route. */
export const SD_LEASE_HEADER = 'X-Dsh-Sd-Lease'

/** dsh-sd's longest long poll (`POLL_WAIT_MAX_S` in sd_control.py). */
const POLL_WAIT_MAX_S = 15

const LeaseBody = z.object({ id: z.string().min(1), granted: z.boolean(), position: z.number() })
type LeaseBody = z.infer<typeof LeaseBody>

/** The signal of a request only its own deadline ends: a release runs even after the job was cancelled. */
const NEVER = new AbortController().signal

/** dsh-sd answered 410: the id is unknown, released, expired or dropped. */
const GONE = Symbol('gone')

const BUSY = 'The image server is busy with other image jobs. Try again in a few minutes.'
/** Model-safe text of a `setup` failure: dsh-sd refused the bearer token. */
export const SD_SETUP_MESSAGE = 'The image tools are not set up correctly on this machine; tell the user.'
/** Model-safe text of an `unavailable` failure: dsh-sd could not be reached or answered wrongly. */
export const SD_UNAVAILABLE_MESSAGE = 'The image server is not reachable right now. Try again later, and tell the user if it keeps failing.'
/** Model-safe text of a `lost` failure: dsh-sd ended the lease while a job held it. */
export const SD_LOST_MESSAGE = 'The image server took the GPU back before the image job finished. Try again.'

/** Inputs of {@link SdLeaseClient}. */
export interface SdLeaseClientOptions {
  /** dsh-sd control server origin (Config `sdControlURL`); it appears only in log messages. */
  readonly baseURL: string
  /** dsh-sd bearer token (the content of Config `sdTokenFile`). */
  readonly token: string
  readonly fetch: FetchLike
  readonly clock: Clock
  /** Longest wait for a ticket to be granted (Config `leaseWaitTimeoutMs`). */
  readonly waitTimeoutMs: number
  /** Interval between renewals of a held lease (Config `leaseHeartbeatMs`). */
  readonly heartbeatMs: number
  /** Deadline for one request; a long poll gets `wait_s` on top. */
  readonly requestTimeoutMs: number
  /** Receives log detail. */
  readonly warn: (message: string) => void
}

/** A granted lease that is renewed until {@link HeldSdLease.stop}. */
export interface HeldSdLease {
  /**
   * Aborts with a `GpuLeaseError` when dsh-sd ends the lease (`lost`) or
   * refuses the token (`setup`) during a renewal; a renewal that fails
   * otherwise is logged and tried again at the next interval.
   */
  readonly signal: AbortSignal
  /**
   * Stop renewing, aborting a renewal in flight.
   * @returns completion once no renewal runs.
   */
  stop(): Promise<void>
}

/** First 8 characters of a lease id, as dsh-sd logs it. */
function short(id: SdLeaseId): string {
  return id.slice(0, 8)
}

/** dsh-sd lease client; see the module comment. */
export class SdLeaseClient {
  /** @param options - endpoint, token, transport, clock and limits. */
  constructor(private readonly options: SdLeaseClientOptions) {}

  /**
   * Queue a ticket and wait until dsh-sd grants it. A ticket that is not
   * granted is withdrawn before this rejects.
   * @param signal - cancellation; rejects with its reason.
   * @returns the granted lease id.
   * @throws GpuLeaseError `busy` after `waitTimeoutMs` or when dsh-sd dropped the waiting ticket, `setup` on 401, `unavailable` otherwise.
   */
  async acquire(signal: AbortSignal): Promise<SdLeaseId> {
    const { clock, waitTimeoutMs, warn } = this.options
    const deadline = clock.now() + waitTimeoutMs
    let ticket = await this.ticket('POST', '/lease', 'POST /lease', signal, 0)
    if (ticket === GONE) {
      warn('dsh-sd answered 410 to POST /lease')
      throw new GpuLeaseError('unavailable', SD_UNAVAILABLE_MESSAGE)
    }
    const id = brandString<SdLeaseId>(ticket.id)
    try {
      while (!ticket.granted) {
        const remaining = deadline - clock.now()
        if (remaining <= 0) {
          warn(`no dsh-sd lease within ${seconds(waitTimeoutMs)} s (lease ${short(id)}, position ${ticket.position})`)
          throw new GpuLeaseError('busy', BUSY)
        }
        const waitS = Math.min(POLL_WAIT_MAX_S, Math.ceil(remaining / 1000))
        const next = await this.ticket('GET', `/lease/${id}?wait_s=${waitS}`, `GET lease ${short(id)}`, signal, waitS * 1000)
        if (next === GONE) {
          warn(`dsh-sd dropped lease ${short(id)} while it waited (410)`)
          throw new GpuLeaseError('busy', BUSY)
        }
        ticket = next
      }
      return id
    } catch (error) {
      await this.release(id)
      throw error
    }
  }

  /**
   * Renew a granted lease every `heartbeatMs` until stopped.
   * @param id - the granted lease.
   * @returns the renewal's signal and stop.
   */
  hold(id: SdLeaseId): HeldSdLease {
    const { clock, heartbeatMs } = this.options
    const ended = new AbortController()
    const stopping = new AbortController()
    let cancelTimer: (() => void) | undefined
    let renewal: Promise<void> | undefined
    const beat = (): void => {
      cancelTimer = undefined
      renewal = this.renew(id, stopping.signal).then(schedule, (error: unknown) => {
        if (stopping.signal.aborted) return
        if (error instanceof GpuLeaseError && error.code !== 'unavailable') {
          ended.abort(error)
          return
        }
        schedule()
      })
    }
    const schedule = (): void => {
      if (stopping.signal.aborted) return
      cancelTimer = clock.setTimer(beat, heartbeatMs)
    }
    schedule()
    return {
      signal: ended.signal,
      stop: async () => {
        stopping.abort()
        cancelTimer?.()
        await renewal
      },
    }
  }

  /**
   * Release a lease or withdraw a ticket. Never throws: a lease that cannot be
   * released is logged and left to dsh-sd's expiry.
   * @param id - the lease or ticket.
   * @returns completion.
   */
  async release(id: SdLeaseId): Promise<void> {
    try {
      const response = await this.send('DELETE', `/lease/${id}`, `DELETE lease ${short(id)}`, NEVER, 0)
      if (response !== GONE) await response.body?.cancel()
    } catch (_error) {
      // send() already logged the cause; the lease expires after dsh-sd's lease_ttl_s without renewals.
      this.options.warn(`could not release dsh-sd lease ${short(id)}; dsh-sd expires it after its lease_ttl_s`)
    }
  }

  /** One renewal: a poll that does not wait. */
  private async renew(id: SdLeaseId, signal: AbortSignal): Promise<void> {
    const body = await this.ticket('GET', `/lease/${id}?wait_s=0`, `GET lease ${short(id)}`, signal, 0)
    if (body === GONE) {
      this.options.warn(`dsh-sd ended lease ${short(id)} before its job finished (410 on renewal)`)
      throw new GpuLeaseError('lost', SD_LOST_MESSAGE)
    }
  }

  /**
   * One lease request whose answer is a ticket body. `label` names it in log
   * lines with the lease id shortened; `waitMs` is the server-side wait added
   * to the request deadline.
   */
  private async ticket(method: string, path: string, label: string, signal: AbortSignal, waitMs: number): Promise<LeaseBody | typeof GONE> {
    const response = await this.send(method, path, label, signal, waitMs)
    if (response === GONE) return GONE
    const parsed = LeaseBody.safeParse(await response.json().catch((error: unknown) => error))
    if (!parsed.success) {
      this.options.warn(`dsh-sd answered an unexpected body to ${label}`)
      throw new GpuLeaseError('unavailable', SD_UNAVAILABLE_MESSAGE)
    }
    return parsed.data
  }

  /** One lease request: the OK response, or GONE for 410; any other answer throws a `GpuLeaseError`. */
  private async send(method: string, path: string, label: string, signal: AbortSignal, waitMs: number): Promise<Response | typeof GONE> {
    const { baseURL, token, fetch, requestTimeoutMs, warn } = this.options
    let response: Response
    try {
      response = await fetch(`${baseURL}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        signal: requestSignal(signal, waitMs + requestTimeoutMs),
      })
    } catch (error) {
      signal.throwIfAborted()
      warn(`dsh-sd lease request ${label} to ${baseURL} failed: ${errorMessage(error)}`)
      throw new GpuLeaseError('unavailable', SD_UNAVAILABLE_MESSAGE, { cause: error })
    }
    if (response.ok) return response
    await response.body?.cancel()
    if (response.status === 410) return GONE
    if (response.status === 401) {
      warn(`dsh-sd at ${baseURL} refused the bearer token read from the configured sdTokenFile (${label} answered 401)`)
      throw new GpuLeaseError('setup', SD_SETUP_MESSAGE)
    }
    warn(`dsh-sd answered HTTP ${response.status} to ${label}`)
    throw new GpuLeaseError('unavailable', SD_UNAVAILABLE_MESSAGE)
  }
}
