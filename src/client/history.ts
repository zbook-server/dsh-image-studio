/**
 * Per-image version tree of the editor. Every applied change (model edit,
 * repaint, crop, rotation, resize, background removal, upscale, picked
 * variation) is one version whose parent is the version it was made from.
 * A change made from a version that already has children starts a new
 * branch. Undo shows the parent, redo the child last created or shown from
 * the shown version, and any version can be shown directly.
 *
 * Each image keeps at most `limit` versions. A push beyond it deletes the
 * oldest version other than the original and the shown one; the user can
 * also delete versions. Deleting a version re-parents its children to its
 * parent, so later versions survive; the original can be deleted only while
 * it has exactly one child, which then becomes the original.
 *
 * Histories live in browser memory for the lifetime of the plugin, keyed by
 * the source image's attachment id, so reopening the editor on the same
 * image resumes where it stopped. Each version owns one object URL, revoked
 * when the version is deleted or the histories are cleared.
 */

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** One version of an image in the editor. */
export interface EditVersion {
  /** Creation number, 1 for the original; stable when other versions are deleted. */
  readonly number: number
  /** PNG bytes of this version. */
  readonly png: Blob
  /** Object URL of `png`, owned by the history. */
  readonly url: string
  readonly width: number
  readonly height: number
  /** What produced the version, for example "Crop" or "Edit: make it night". */
  readonly label: string
  /** Number of the version this one was made from; null for the original. */
  readonly parent: number | null
}

/** A version before the history assigns its number, parent and URL. */
export interface VersionInput {
  readonly png: Blob
  readonly width: number
  readonly height: number
  readonly label: string
}

/** One image's versions and the one shown. */
export interface EditHistoryState {
  /** Kept versions in creation order, the original first. */
  readonly versions: readonly EditVersion[]
  /** Number of the shown version; null while empty. */
  readonly shown: number | null
  /** Per version number, the child number that redo shows. */
  readonly forward: ReadonlyMap<number, number>
  /** Versions ever made, deleted ones included; the next version's number is one more. */
  readonly made: number
  /** The most versions kept per image. */
  readonly limit: number
}

/** Mutations of one image's history, addressed by the image key. */
export interface EditHistoryActions {
  /**
   * Seed an empty history with the original image; a history that has versions is left alone.
   * @param key - image key (the source attachment id).
   * @param version - the original.
   */
  start(key: string, version: VersionInput): void
  /**
   * Add a child of the shown version and show it; the shown version's other
   * children stay. Beyond the limit, the oldest version other than the
   * original and the new one is deleted.
   * @param key - image key.
   * @param version - the new current version.
   */
  push(key: string, version: VersionInput): void
  /**
   * Show the parent of the shown version.
   * @param key - image key.
   */
  undo(key: string): void
  /**
   * Show the child last created or shown from the shown version.
   * @param key - image key.
   */
  redo(key: string): void
  /**
   * Show any version; redo from each of its ancestors then retraces the path to it.
   * @param key - image key.
   * @param number - the version's number; an unknown number is ignored.
   */
  select(key: string, number: number): void
  /**
   * Delete one version when {@link canDelete} allows it, re-parenting its
   * children to its parent. Deleting the shown version shows its parent, or
   * the new original when the original was deleted.
   * @param key - image key.
   * @param number - the version's number.
   */
  remove(key: string, number: number): void
}

/** Object-URL factory for version bytes. */
export interface VersionUrls {
  /**
   * @param png - version bytes.
   * @returns an object URL for them.
   */
  url(png: Blob): string
  /**
   * @param url - an URL returned by `url`.
   */
  revoke(url: string): void
}

/**
 * The shown version.
 * @param state - one image's history.
 * @returns the version, or undefined while the history is empty.
 */
export function shownVersion(state: EditHistoryState): EditVersion | undefined {
  return state.versions.find(version => version.number === state.shown)
}

/**
 * Whether undo has a version to go back to.
 * @param state - one image's history.
 * @returns whether the shown version has a parent.
 */
export function canUndo(state: EditHistoryState): boolean {
  return (shownVersion(state)?.parent ?? null) !== null
}

/**
 * Whether redo has a version to go forward to.
 * @param state - one image's history.
 * @returns whether the shown version has a child.
 */
export function canRedo(state: EditHistoryState): boolean {
  return state.shown !== null && state.forward.has(state.shown)
}

function childrenOf(state: EditHistoryState, number: number): readonly EditVersion[] {
  return state.versions.filter(version => version.parent === number)
}

/**
 * Whether a version can be deleted: any version but the original can; the
 * original only while it has exactly one child.
 * @param state - one image's history.
 * @param number - the version's number.
 * @returns whether `remove` would delete it.
 */
export function canDelete(state: EditHistoryState, number: number): boolean {
  const version = state.versions.find(each => each.number === number)
  if (version === undefined) return false
  return version.parent !== null || childrenOf(state, number).length === 1
}

/**
 * Show a version and point redo along the path from the original to it.
 * @param state - one image's history.
 * @param number - the version to show.
 * @returns the history showing `number`.
 */
function show(state: EditHistoryState, number: number): EditHistoryState {
  const forward = new Map(state.forward)
  let child = number
  let parent = state.versions.find(version => version.number === number)?.parent ?? null
  while (parent !== null) {
    forward.set(parent, child)
    child = parent
    const above = parent
    parent = state.versions.find(version => version.number === above)?.parent ?? null
  }
  return { ...state, shown: number, forward }
}

/**
 * Delete a deletable version from a history.
 * @param state - one image's history.
 * @param doomed - the version to delete; {@link canDelete} holds for it.
 * @returns the history without it.
 */
function without(state: EditHistoryState, doomed: EditVersion): EditHistoryState {
  const versions = state.versions
    .filter(version => version !== doomed)
    .map(version => (version.parent === doomed.number ? { ...version, parent: doomed.parent } : version))
  const forward = new Map(state.forward)
  const through = forward.get(doomed.number)
  forward.delete(doomed.number)
  if (doomed.parent !== null && forward.get(doomed.parent) === doomed.number) {
    if (through === undefined) forward.delete(doomed.parent)
    else forward.set(doomed.parent, through)
  }
  const next = { ...state, versions, forward }
  if (state.shown !== doomed.number) return next
  // The original has exactly one child here, which becomes the original.
  return show(next, doomed.parent ?? (versions.find(version => version.parent === null) as EditVersion).number)
}

/** Every open image's history, one observable store per image key. */
export class EditHistories {
  private readonly stores = new Map<string, SnapshotStore<EditHistoryState>>()

  /** Mutations bound to this registry, handed to components through the inject face. */
  readonly actions: EditHistoryActions

  /**
   * @param urls - object-URL factory for version bytes.
   * @param limit - the most versions kept per image, at least 2.
   */
  constructor(private readonly urls: VersionUrls, private readonly limit: number) {
    this.actions = {
      start: (key, version) => {
        const store = this.store(key)
        if (store.getSnapshot().versions.length > 0) return
        store.set({ ...store.getSnapshot(), versions: [this.version(version, 1, null)], shown: 1, made: 1 })
      },
      push: (key, version) => {
        const store = this.store(key)
        const state = store.getSnapshot()
        const number = state.made + 1
        let next = show({ ...state, versions: [...state.versions, this.version(version, number, state.shown)], made: number }, number)
        const excess = next.versions.length - this.limit
        for (const doomed of next.versions.filter(each => each.parent !== null && each.number !== number).slice(0, Math.max(0, excess))) {
          this.urls.revoke(doomed.url)
          next = without(next, doomed)
        }
        store.set(next)
      },
      undo: (key) => {
        const store = this.store(key)
        const state = store.getSnapshot()
        const parent = shownVersion(state)?.parent ?? null
        if (parent !== null) store.set(show(state, parent))
      },
      redo: (key) => {
        const store = this.store(key)
        const state = store.getSnapshot()
        const child = state.shown === null ? undefined : state.forward.get(state.shown)
        if (child !== undefined) store.set(show(state, child))
      },
      select: (key, number) => {
        const store = this.store(key)
        const state = store.getSnapshot()
        if (number !== state.shown && state.versions.some(version => version.number === number)) store.set(show(state, number))
      },
      remove: (key, number) => {
        const store = this.store(key)
        const state = store.getSnapshot()
        const doomed = state.versions.find(version => version.number === number)
        if (doomed === undefined || !canDelete(state, number)) return
        this.urls.revoke(doomed.url)
        store.set(without(state, doomed))
      },
    }
  }

  /**
   * The observable history of one image, created empty on first use.
   * @param key - image key.
   * @returns the same source for the same key until `clear`.
   */
  source(key: string): HostObservable<EditHistoryState> {
    return this.store(key)
  }

  /** Revoke every version URL and forget every history (plugin disposal). */
  clear(): void {
    for (const store of this.stores.values()) {
      for (const version of store.getSnapshot().versions) this.urls.revoke(version.url)
    }
    this.stores.clear()
  }

  private store(key: string): SnapshotStore<EditHistoryState> {
    let store = this.stores.get(key)
    if (store === undefined) {
      store = createSnapshotStore<EditHistoryState>({ versions: [], shown: null, forward: new Map(), made: 0, limit: this.limit })
      this.stores.set(key, store)
    }
    return store
  }

  private version(input: VersionInput, number: number, parent: number | null): EditVersion {
    return { number, png: input.png, url: this.urls.url(input.png), width: input.width, height: input.height, label: input.label, parent }
  }
}
