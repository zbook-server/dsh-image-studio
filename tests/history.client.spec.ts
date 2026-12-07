/**
 * Versions form a tree per image: pushes add children, undo and redo walk
 * one branch, select shows any version, remove deletes one version and
 * re-parents its children, and a push beyond the limit deletes the oldest
 * version after the original. Deleted versions' URLs are revoked.
 */
import { describe, expect, it, vi } from 'vitest'
import { canDelete, canRedo, canUndo, EditHistories, shownVersion } from '../src/client/history.ts'
import type { EditHistoryState } from '../src/client/history.ts'

function fixture(limit = 30) {
  let made = 0
  const urls = {
    url: vi.fn((_png: Blob) => { made += 1; return `blob:v${made}` }),
    revoke: vi.fn((_url: string) => {}),
  }
  return { urls, histories: new EditHistories(urls, limit) }
}

function version(label: string) {
  return { png: new Blob([label], { type: 'image/png' }), width: 64, height: 32, label }
}

/** Each version as [number, parent], in creation order. */
function shape(state: EditHistoryState): readonly (readonly [number, number | null])[] {
  return state.versions.map(each => [each.number, each.parent] as const)
}

/** Original → Crop → Rotate, then Upscale branched from the original; Upscale (4) is shown. */
function branched(limit = 30) {
  const made = fixture(limit)
  const { actions } = made.histories
  actions.start('img', version('Original'))
  actions.push('img', version('Crop'))
  actions.push('img', version('Rotate'))
  actions.undo('img')
  actions.undo('img')
  actions.push('img', version('Upscale'))
  return { ...made, actions, source: made.histories.source('img') }
}

describe('EditHistories', () => {
  it('starts once from the original and keeps one source per image', () => {
    const { histories } = fixture()
    const source = histories.source('img-1')
    expect(source.getSnapshot()).toEqual({ versions: [], shown: null, forward: new Map(), made: 0, limit: 30 })
    expect(shownVersion(source.getSnapshot())).toBeUndefined()
    histories.actions.start('img-1', version('Original'))
    histories.actions.start('img-1', version('Other'))
    expect(source.getSnapshot()).toMatchObject({
      shown: 1,
      made: 1,
      versions: [{ number: 1, label: 'Original', url: 'blob:v1', width: 64, height: 32, parent: null }],
    })
    expect(source.getSnapshot().versions).toHaveLength(1)
    expect(histories.source('img-1')).toBe(source)
  })

  it('ignores undo, redo, select and remove on an empty history', () => {
    const { histories } = fixture()
    const source = histories.source('img-1')
    const before = source.getSnapshot()
    histories.actions.undo('img-1')
    histories.actions.redo('img-1')
    histories.actions.select('img-1', 1)
    histories.actions.remove('img-1', 1)
    expect(source.getSnapshot()).toBe(before)
    expect([canUndo(before), canRedo(before), canDelete(before, 1)]).toEqual([false, false, false])
  })

  it('undoes and redoes along one branch and notifies subscribers', () => {
    const { histories } = fixture()
    const source = histories.source('img-1')
    const listener = vi.fn()
    source.subscribe(listener)
    histories.actions.start('img-1', version('Original'))
    histories.actions.push('img-1', version('Crop'))
    expect([canUndo(source.getSnapshot()), canRedo(source.getSnapshot())]).toEqual([true, false])
    histories.actions.undo('img-1')
    expect(source.getSnapshot().shown).toBe(1)
    expect([canUndo(source.getSnapshot()), canRedo(source.getSnapshot())]).toEqual([false, true])
    histories.actions.undo('img-1')
    expect(source.getSnapshot().shown).toBe(1)
    histories.actions.redo('img-1')
    histories.actions.redo('img-1')
    expect(source.getSnapshot().shown).toBe(2)
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('starts a branch when a version is pushed after undo, keeping the later versions and their URLs', () => {
    const { urls, actions, source } = branched()
    expect(urls.revoke).not.toHaveBeenCalled()
    expect(source.getSnapshot().shown).toBe(4)
    expect(shape(source.getSnapshot())).toEqual([[1, null], [2, 1], [3, 2], [4, 1]])
    actions.undo('img')
    actions.redo('img')
    expect(source.getSnapshot().shown).toBe(4)
  })

  it('shows any version by select, and redo then retraces the path to it', () => {
    const { actions, source } = branched()
    const listener = vi.fn()
    source.subscribe(listener)
    actions.select('img', 3)
    expect(source.getSnapshot().shown).toBe(3)
    actions.select('img', 3)
    actions.select('img', 9)
    expect(listener).toHaveBeenCalledTimes(1)
    actions.undo('img')
    actions.undo('img')
    actions.redo('img')
    actions.redo('img')
    expect(source.getSnapshot().shown).toBe(3)
    expect(canRedo(source.getSnapshot())).toBe(false)
  })

  it('deletes a hidden middle version, re-parents its child, and keeps redo pointing through it', () => {
    const { urls, actions, source } = branched()
    actions.select('img', 3)
    actions.select('img', 1)
    actions.remove('img', 2)
    expect(urls.revoke.mock.calls).toEqual([['blob:v2']])
    expect(shape(source.getSnapshot())).toEqual([[1, null], [3, 1], [4, 1]])
    expect(source.getSnapshot().shown).toBe(1)
    actions.redo('img')
    expect(source.getSnapshot().shown).toBe(3)
  })

  it('deletes the shown version and shows its parent, dropping redo to a deleted leaf', () => {
    const { actions, source } = branched()
    actions.remove('img', 4)
    expect(shape(source.getSnapshot())).toEqual([[1, null], [2, 1], [3, 2]])
    expect(source.getSnapshot().shown).toBe(1)
    expect(canRedo(source.getSnapshot())).toBe(false)
  })

  it('deletes the original only while it has one child, which becomes the original', () => {
    const { urls, actions, source } = branched()
    expect(canDelete(source.getSnapshot(), 1)).toBe(false)
    actions.remove('img', 1)
    actions.remove('img', 9)
    expect(source.getSnapshot().versions).toHaveLength(4)
    actions.remove('img', 4)
    actions.select('img', 1)
    expect(canDelete(source.getSnapshot(), 1)).toBe(true)
    actions.remove('img', 1)
    expect(urls.revoke.mock.calls).toEqual([['blob:v4'], ['blob:v1']])
    expect(shape(source.getSnapshot())).toEqual([[2, null], [3, 2]])
    expect(source.getSnapshot().shown).toBe(2)
    expect([canUndo(source.getSnapshot()), canRedo(source.getSnapshot())]).toEqual([false, true])
    actions.remove('img', 3)
    expect(canDelete(source.getSnapshot(), 2)).toBe(false)
  })

  it('deletes the oldest version after the original when a push goes beyond the limit', () => {
    const { urls, actions, source } = branched(4)
    actions.push('img', version('Recolor'))
    expect(urls.revoke.mock.calls).toEqual([['blob:v2']])
    expect(shape(source.getSnapshot())).toEqual([[1, null], [3, 1], [4, 1], [5, 4]])
    expect(source.getSnapshot().made).toBe(5)
    actions.undo('img')
    actions.undo('img')
    actions.redo('img')
    expect(source.getSnapshot().shown).toBe(4)
  })

  it('keeps separate histories per image and revokes every kept URL on clear', () => {
    const { histories, urls } = fixture()
    histories.actions.start('img-1', version('Original'))
    histories.actions.push('img-1', version('Crop'))
    histories.actions.undo('img-1')
    histories.actions.push('img-1', version('Rotate'))
    histories.actions.start('img-2', version('Original'))
    expect(histories.source('img-2').getSnapshot().versions[0]?.url).toBe('blob:v4')
    histories.clear()
    expect(urls.revoke.mock.calls).toEqual([['blob:v1'], ['blob:v2'], ['blob:v3'], ['blob:v4']])
  })
})
