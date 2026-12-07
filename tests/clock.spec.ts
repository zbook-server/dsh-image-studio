import { describe, expect, it } from 'vitest'
import { systemClock } from '../src/clock.ts'

describe('systemClock', () => {
  it('reads the wall clock in epoch milliseconds', () => {
    const before = Date.now()
    const now = systemClock.now()
    expect(now).toBeGreaterThanOrEqual(before)
    expect(now).toBeLessThanOrEqual(Date.now())
  })

  it('resolves a sleep after its delay', async () => {
    await expect(systemClock.sleep(5, new AbortController().signal)).resolves.toBeUndefined()
  })

  it('rejects at once with the signal reason when the signal is already aborted', async () => {
    const controller = new AbortController()
    const reason = new Error('already stopped')
    controller.abort(reason)
    await expect(systemClock.sleep(60_000, controller.signal)).rejects.toBe(reason)
  })

  it('rejects with the signal reason when the signal aborts during the wait', async () => {
    const controller = new AbortController()
    const reason = new Error('stopped mid-wait')
    const pending = systemClock.sleep(60_000, controller.signal)
    setTimeout(() => { controller.abort(reason) }, 10)
    await expect(pending).rejects.toBe(reason)
  })

  it('runs a timer whose cancel was not called', async () => {
    let fired = false
    systemClock.setTimer(() => { fired = true }, 10)
    await systemClock.sleep(60, new AbortController().signal)
    expect(fired).toBe(true)
  })

  it('never runs a timer after its cancel', async () => {
    let fired = false
    const cancel = systemClock.setTimer(() => { fired = true }, 10)
    cancel()
    await systemClock.sleep(60, new AbortController().signal)
    expect(fired).toBe(false)
  })
})
