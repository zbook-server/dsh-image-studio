import { describe, expect, it } from 'vitest'
import { ProgressHub } from '../src/progress.ts'
import { StudioJobKey } from '../src/names.ts'
import type { StudioJobsFrame } from '../src/types.ts'

const key = StudioJobKey('call-1')

describe('ProgressHub', () => {
  it('keeps one view per job and removes it when the job ends', () => {
    const hub = new ProgressHub()
    hub.set({ key, operation: 'variations', phase: 'waiting', index: 0, total: 4 })
    hub.set({ key, operation: 'variations', phase: 'running', index: 3, total: 4 })
    expect(hub.snapshot()).toEqual({ jobs: [{ key, operation: 'variations', phase: 'running', index: 3, total: 4 }] })
    hub.delete(key)
    expect(hub.snapshot()).toEqual({ jobs: [] })
  })

  it('streams the current frame first, then changes, until aborted', async () => {
    const hub = new ProgressHub()
    const controller = new AbortController()
    const seen: StudioJobsFrame[] = []
    const reading = (async () => {
      for await (const frame of hub.watch(controller.signal)) {
        seen.push(frame)
        if (seen.length === 1) hub.set({ key, operation: 'generate', phase: 'running', index: 1, total: 1 })
        else if (seen.length === 2) hub.delete(key)
        else controller.abort()
      }
    })()
    await reading
    expect(seen).toEqual([
      { jobs: [] },
      { jobs: [{ key, operation: 'generate', phase: 'running', index: 1, total: 1 }] },
      { jobs: [] },
    ])
  })

  it('wakes a watcher that is waiting for the next change', async () => {
    const hub = new ProgressHub()
    const controller = new AbortController()
    const seen: StudioJobsFrame[] = []
    const reading = (async () => {
      for await (const frame of hub.watch(controller.signal)) {
        seen.push(frame)
        if (seen.length === 2) controller.abort()
      }
    })()
    await new Promise<void>(resolve => setTimeout(resolve, 5))
    hub.set({ key, operation: 'upscale', phase: 'running', index: 1, total: 1 })
    await reading
    expect(seen).toEqual([
      { jobs: [] },
      { jobs: [{ key, operation: 'upscale', phase: 'running', index: 1, total: 1 }] },
    ])
  })

  it('ends a watcher that is waiting when the signal aborts without a change', async () => {
    const hub = new ProgressHub()
    const controller = new AbortController()
    const reading = (async () => {
      const seen: StudioJobsFrame[] = []
      for await (const frame of hub.watch(controller.signal)) seen.push(frame)
      return seen
    })()
    await new Promise<void>(resolve => setTimeout(resolve, 5))
    controller.abort()
    await expect(reading).resolves.toEqual([{ jobs: [] }])
  })

  it('yields nothing when the signal is already aborted', async () => {
    const hub = new ProgressHub()
    const controller = new AbortController()
    controller.abort()
    const seen: StudioJobsFrame[] = []
    for await (const frame of hub.watch(controller.signal)) seen.push(frame)
    expect(seen).toEqual([])
  })

  it('ignores deleting a job that is not live', () => {
    const hub = new ProgressHub()
    const before = hub.snapshot()
    hub.delete(key)
    expect(hub.snapshot()).toBe(before)
  })
})
