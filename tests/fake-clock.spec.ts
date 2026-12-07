import { describe, expect, it } from 'vitest'
import { FakeClock } from './support.ts'

const never = new AbortController().signal

describe('FakeClock', () => {
  it('fires due timers in due order, each at its due time, and skips cancelled ones', async () => {
    const clock = new FakeClock()
    const fired: [string, number][] = []
    clock.setTimer(() => { fired.push(['late', clock.now()]) }, 300)
    clock.setTimer(() => { fired.push(['early', clock.now()]) }, 100)
    const cancel = clock.setTimer(() => { fired.push(['cancelled', clock.now()]) }, 200)
    clock.setTimer(() => { fired.push(['beyond', clock.now()]) }, 1000)
    cancel()
    await clock.advance(500)
    expect(fired).toEqual([['early', 100], ['late', 300]])
    expect(clock.now()).toBe(500)
    expect(clock.pending).toBe(1)
  })

  it('fires a timer that a firing timer schedules when it falls due in the same advance', async () => {
    const clock = new FakeClock()
    const fired: number[] = []
    const beat = (): void => {
      fired.push(clock.now())
      clock.setTimer(beat, 100)
    }
    clock.setTimer(beat, 100)
    await clock.advance(350)
    expect(fired).toEqual([100, 200, 300])
  })

  it('sleep advances time and fires the timers it passes', async () => {
    const clock = new FakeClock()
    let fired = -1
    clock.setTimer(() => { fired = clock.now() }, 40)
    await clock.sleep(100, never)
    expect(fired).toBe(40)
    expect(clock.now()).toBe(100)
  })

  it('sleep rejects with the reason of a signal that is already aborted', async () => {
    const controller = new AbortController()
    const reason = new Error('stopped')
    controller.abort(reason)
    await expect(new FakeClock().sleep(10, controller.signal)).rejects.toBe(reason)
  })

  it('sleep rejects when the signal aborts before the advance settles', async () => {
    const clock = new FakeClock()
    const controller = new AbortController()
    const reason = new Error('aborted by a timer')
    clock.setTimer(() => { controller.abort(reason) }, 50)
    await expect(clock.sleep(100, controller.signal)).rejects.toBe(reason)
  })
})
