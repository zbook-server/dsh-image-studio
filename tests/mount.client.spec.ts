// @vitest-environment jsdom
/** Mounting shadows the four image galleries, claims the tool cards, follows the jobs stream, and withdraws everything on disposal. */
import assert from 'node:assert/strict'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { StudioJobKey, StudioJobsFrame } from '../src/types.ts'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { EditableGallery } from '../src/client/EditableImages.tsx'
import type { StudioFace } from '../src/client/face.ts'
import { NS } from '../src/client/locales.ts'
import { Config, GALLERY_PRIORITY, inject, mountImageStudioUi } from '../src/client/mount.ts'
import { StudioToolRow } from '../src/client/StudioToolRow.tsx'

const REMOTE: TypertRemoteContribution = { package: '@deepseek-ai/dsh-local-image-studio', descriptors: [] }
const FRAME: StudioJobsFrame = {
  jobs: [{ key: brandString<StudioJobKey>('call-1'), operation: 'generate', phase: 'waiting', index: 0, total: 1 }],
}
const GALLERY_SLOTS = ['conversation.chat.message.images', 'conversation.chat.user.images', 'conversation.trajectory.images', 'tool.call.images'] as const

/** Narrow the erased registry payload before calling into it. */
function assertStudioFace(value: Record<string, unknown>): asserts value is Record<string, unknown> & StudioFace {
  assert(typeof value.hooks === 'object' && value.hooks !== null)
  assert(typeof value.keyedHooks === 'object' && value.keyedHooks !== null)
  assert(typeof value.studio === 'object' && value.studio !== null)
  assert(typeof value.raster === 'object' && value.raster !== null)
  assert(typeof value.history === 'object' && value.history !== null)
  assert(typeof value.sendToChat === 'function')
  assert(typeof value.newJobKey === 'function')
}

/** What the mount passes to `$stream`, kept so the specs can drive the reconnect callbacks. */
interface StreamOptions {
  readonly open: (signal: AbortSignal) => AsyncIterable<StudioJobsFrame>
  readonly ended: (accepted: boolean) => Error
  readonly carrierFailed?: (error: Error) => void
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(URL, 'createObjectURL')
  Reflect.deleteProperty(URL, 'revokeObjectURL')
})

async function fixture(jobs?: (signal: AbortSignal) => AsyncGenerator<StudioJobsFrame>) {
  const ctx = new Context()
  const streams: StreamOptions[] = []
  const unmount = vi.fn(async () => {})
  const streamClosed = vi.fn()
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount(contribution: TypertRemoteContribution) {
      expect(contribution).toBe(REMOTE)
      return unmount
    }
    /** The Gateway's reconnecting stream, reduced to one generation. */
    $stream(options: StreamOptions) {
      streams.push(options)
      const lifetime = new AbortController()
      return {
        async *[Symbol.asyncIterator]() {
          for await (const value of options.open(lifetime.signal)) yield { value, generation: 1, signal: lifetime.signal, accept: () => {} }
        },
        dispose: async () => {
          lifetime.abort()
          streamClosed()
        },
      }
    }
  }
  new Remote()
  const answer = vi.fn(async (_request: object, _signal: AbortSignal) => ({ ok: true as const, value: { images: [btoa('png-out')], note: '' } }))
  const imageStudio = {
    edit: answer,
    inpaint: answer,
    removeBackground: answer,
    upscale: answer,
    variations: answer,
    jobs: jobs ?? async function* held(signal: AbortSignal) {
      yield FRAME
      await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    },
  }
  ctx.provide('remote.imageStudio', imageStudio)
  ctx.provide('locale', new LocaleRuntime(ctx))
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: {
    'conversation.chat.message.images': { kind: 'single', scope: 'session' },
    'conversation.chat.user.images': { kind: 'single', scope: 'session' },
    'conversation.trajectory.images': { kind: 'single', scope: 'session' },
    'tool.call.images': { kind: 'single', scope: 'session' },
    'tool.call.toolview': { kind: 'keyed', scope: 'session' },
  } } as never, () => null)
  const fiber = ctx.plugin({ inject: [...inject], apply: plugin => mountImageStudioUi(plugin, REMOTE, 30) })
  await fiber
  return { ctx, fiber, unmount, streamClosed, answer, streams, imageStudio }
}

function faceAt(ctx: Context, slot: (typeof GALLERY_SLOTS)[number] | 'tool.call.toolview'): Record<string, unknown> & StudioFace {
  const entry = ctx.slots.entries(slot)[0]
  assert(entry?.inject !== undefined)
  const face = entry.inject()
  assertStudioFace(face)
  return face
}

describe('Config', () => {
  it('keeps 30 versions per image by default and refuses a limit below 2', () => {
    expect(Config({})).toEqual({ maxVersions: 30 })
    expect(Config({ maxVersions: 5 })).toEqual({ maxVersions: 5 })
    expect(() => Config({ maxVersions: 1 })).toThrow()
  })
})

describe('mountImageStudioUi', () => {
  it('shadows the four image galleries at priority -1 and claims the eight tool cards', async () => {
    const b = await fixture()
    for (const slot of GALLERY_SLOTS) {
      expect(b.ctx.slots.entries(slot)).toMatchObject([{ component: EditableGallery, locale: NS, options: { priority: GALLERY_PRIORITY } }])
    }
    const cards = b.ctx.slots.entries('tool.call.toolview')
    expect(cards.every(entry => entry.component === StudioToolRow && entry.locale === NS)).toBe(true)
    expect(cards.map(entry => entry.options.key).sort()).toEqual([
      'image_describe', 'image_edit', 'image_generate', 'image_inpaint', 'image_remove_background', 'image_transform', 'image_upscale',
      'image_variations',
    ])
    await b.fiber.dispose()
    expect(b.unmount).toHaveBeenCalledTimes(1)
    expect(b.streamClosed).toHaveBeenCalledTimes(1)
    for (const slot of [...GALLERY_SLOTS, 'tool.call.toolview'] as const) expect(b.ctx.slots.entries(slot)).toHaveLength(0)
    expect(b.ctx.locale.bind(NS)('tool.image_upscale')).toBe('tool.image_upscale')
  })

  it('shares one face whose job source follows the imageStudio.jobs stream', async () => {
    const b = await fixture()
    const gallery = faceAt(b.ctx, 'conversation.chat.message.images')
    expect(faceAt(b.ctx, 'tool.call.toolview')).toBe(gallery)
    await vi.waitFor(() => { expect(gallery.hooks.studioJobs.getSnapshot()).toEqual(FRAME) })
    await b.fiber.dispose()
  })

  it('sends editor requests through the imageStudio Remote with a fresh editor key', async () => {
    const b = await fixture()
    const face = faceAt(b.ctx, 'conversation.chat.message.images')
    const key = face.newJobKey()
    expect(String(key)).toMatch(/^editor-[0-9a-f-]{36}$/u)
    const outcome = await face.studio.edit(key, new Blob(['png-in']), 'make it night', new AbortController().signal)
    expect(b.answer).toHaveBeenCalledWith({ key, image: btoa('png-in'), instruction: 'make it night' }, expect.any(AbortSignal))
    expect(outcome.ok).toBe(true)
    await b.fiber.dispose()
  })

  it('registers the zh and en dictionaries under the localImageStudio namespace', async () => {
    const b = await fixture()
    const t = b.ctx.locale.bind(NS)
    expect(t('tool.image_upscale')).toBe('Upscale image ×2')
    b.ctx.locale.setLocale('zh')
    expect(t('tool.image_upscale')).toBe('放大图片 ×2')
    await b.fiber.dispose()
  })

  it('forwards every editor operation to its Remote method', async () => {
    const b = await fixture()
    const face = faceAt(b.ctx, 'tool.call.images')
    const key = face.newJobKey()
    const signal = new AbortController().signal
    const image = new Blob(['png-in'])
    await face.studio.inpaint(key, image, new Blob(['mask']), 'a cat', signal)
    await face.studio.removeBackground(key, image, signal)
    await face.studio.upscale(key, image, signal)
    await face.studio.variations(key, image, 4, null, signal)
    expect(b.answer.mock.calls.map(([request]) => request)).toEqual([
      { key, image: btoa('png-in'), mask: btoa('mask'), prompt: 'a cat' },
      { key, image: btoa('png-in') },
      { key, image: btoa('png-in') },
      { key, image: btoa('png-in'), prompt: null, n: 4 },
    ])
    await b.fiber.dispose()
  })

  it('keeps one history per image key and revokes and forgets the versions on disposal', async () => {
    const urls = { create: vi.fn(() => 'blob:version-1'), revoke: vi.fn() }
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: urls.create })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: urls.revoke })
    const b = await fixture()
    const face = faceAt(b.ctx, 'conversation.trajectory.images')
    const history = face.keyedHooks.editHistory('a')
    expect(history.getSnapshot()).toEqual({ versions: [], shown: null, forward: new Map(), made: 0, limit: 30 })
    expect(face.keyedHooks.editHistory('a')).toBe(history)
    face.history.start('a', { png: new Blob(['png']), width: 4, height: 2, label: 'Original' })
    expect(history.getSnapshot().versions.map(version => version.url)).toEqual(['blob:version-1'])
    await b.fiber.dispose()
    expect(urls.revoke).toHaveBeenCalledWith('blob:version-1')
    expect(face.keyedHooks.editHistory('a')).not.toBe(history)
    expect(face.keyedHooks.editHistory('a').getSnapshot()).toEqual({ versions: [], shown: null, forward: new Map(), made: 0, limit: 30 })
  })

  it('sends an image to the composer as a file drop on the document', async () => {
    const b = await fixture()
    const face = faceAt(b.ctx, 'conversation.chat.message.images')
    vi.stubGlobal('DataTransfer', class { readonly items = { add: () => {} } })
    const dropped: string[] = []
    const listener = (event: Event) => {
      event.preventDefault()
      dropped.push('drop')
    }
    document.addEventListener('drop', listener)
    expect(face.sendToChat(new Blob(['png']), 'cat-edited.png')).toBe(true)
    document.removeEventListener('drop', listener)
    expect(dropped).toEqual(['drop'])
    expect(face.sendToChat(new Blob(['png']), 'cat-edited.png')).toBe(false)
    await b.fiber.dispose()
  })

  it('clears the queue line after a carrier loss and names an ended stream with a plain Error', async () => {
    const b = await fixture()
    const gallery = faceAt(b.ctx, 'conversation.chat.message.images')
    await vi.waitFor(() => { expect(gallery.hooks.studioJobs.getSnapshot()).toEqual(FRAME) })
    const options = b.streams[0]
    assert(options !== undefined)
    options.carrierFailed?.(new Error('carrier lost'))
    expect(gallery.hooks.studioJobs.getSnapshot()).toEqual({ jobs: [] })
    const ended = options.ended(true)
    expect(ended).toBeInstanceOf(Error)
    expect(ended.message).toBe('Image studio jobs stream ended')
    await b.fiber.dispose()
  })

  it('empties the queue line when the jobs stream fails', async () => {
    const failing = vi.fn(async function* (_signal: AbortSignal): AsyncGenerator<StudioJobsFrame> {
      yield FRAME
      throw new Error('stream broke')
    })
    const b = await fixture(failing)
    const gallery = faceAt(b.ctx, 'conversation.chat.message.images')
    await vi.waitFor(() => { expect(gallery.hooks.studioJobs.getSnapshot()).toEqual({ jobs: [] }) })
    expect(failing).toHaveBeenCalledTimes(1)
    await b.fiber.dispose()
  })

  it('withdraws the Remote namespace when registering the UI fails', async () => {
    const failure = new Error('dictionary refused')
    const ctx = new Context()
    const unmount = vi.fn(async () => {})
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount() { return unmount }
    }
    new Remote()
    ctx.provide('remote.imageStudio', {})
    const locale = new LocaleRuntime(ctx)
    vi.spyOn(locale, 'register').mockImplementation(() => { throw failure })
    ctx.provide('locale', locale)
    await ctx.plugin(SlotRegistry)
    const fiber = ctx.plugin({ inject: [...inject], apply: plugin => mountImageStudioUi(plugin, REMOTE, 30) })
    await expect(fiber).rejects.toBe(failure)
    expect(unmount).toHaveBeenCalledTimes(1)
  })
})
