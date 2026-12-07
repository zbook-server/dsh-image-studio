import { describe, expect, it } from 'vitest'
import { GpuLeaseError, SdError } from '../src/backend.ts'
import { errorMessage, isTimeout, requestSignal, seconds } from '../src/http.ts'

describe('HTTP helpers', () => {
  it('requestSignal aborts with the caller signal', () => {
    const controller = new AbortController()
    const signal = requestSignal(controller.signal, 60_000)
    expect(signal.aborted).toBe(false)
    controller.abort(new Error('stop'))
    expect(signal.aborted).toBe(true)
  })

  it('requestSignal aborts at its deadline', async () => {
    const signal = requestSignal(new AbortController().signal, 1)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(signal.aborted).toBe(true)
  })

  it('errorMessage adds a Node errno code and stringifies non-errors', () => {
    expect(errorMessage(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))).toBe('fetch failed (ENOTFOUND)')
    expect(errorMessage(new Error('plain', { cause: 'text' }))).toBe('plain')
    expect(errorMessage('a string')).toBe('a string')
  })

  it('isTimeout tells a deadline from a cancellation', async () => {
    const deadline = requestSignal(new AbortController().signal, 1)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(isTimeout(deadline.reason)).toBe(true)
    expect(isTimeout(new Error('cancelled by the user'))).toBe(false)
    expect(isTimeout('TimeoutError')).toBe(false)
  })

  it('seconds rounds to whole seconds', () => {
    expect(seconds(1499)).toBe('1')
    expect(seconds(300_000)).toBe('300')
  })
})

describe('backend errors', () => {
  it('carry their class and code', () => {
    const sd = new SdError('down', 'The image server is not running.')
    expect([sd.name, sd.kind, sd.message]).toEqual(['SdError', 'down', 'The image server is not running.'])
    const cause = new Error('detail')
    const lease = new GpuLeaseError('busy', 'Busy.', { cause })
    expect([lease.name, lease.code, lease.message, lease.cause]).toEqual(['GpuLeaseError', 'busy', 'Busy.', cause])
  })
})
