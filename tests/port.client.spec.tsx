// @vitest-environment jsdom
/** The port sends base64 fields with the job key, decodes PNG results, and reports Remote failures as text. */
import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { StudioImagesValue, StudioJobKey } from '../src/types.ts'
import { base64ToPng, blobToBase64, createStudioPort, type StudioRemote } from '../src/client/port.ts'

const KEY = brandString<StudioJobKey>('editor-1')
const signal = new AbortController().signal

function remote(value: StudioImagesValue = { images: [btoa('png-out')], note: '' }) {
  const answer = vi.fn((_request: object, _signal?: AbortSignal) => Promise.resolve({ ok: true as const, value }))
  const fake: StudioRemote = { edit: answer, inpaint: answer, removeBackground: answer, upscale: answer, variations: answer }
  return { fake, answer }
}

describe('studio port', () => {
  it('round-trips bytes through base64', async () => {
    expect(await blobToBase64(new Blob(['png-in']))).toBe(btoa('png-in'))
    const decoded = base64ToPng(btoa('png-out'))
    expect(decoded.type).toBe('image/png')
    expect(await blobToBase64(decoded)).toBe(btoa('png-out'))
  })

  it('sends the job key and the base64 image, and decodes every result image', async () => {
    const { fake, answer } = remote({ images: [btoa('a'), btoa('b')], note: 'Made at 768x768 because 1024x1024 ran out of GPU memory.' })
    const outcome = await createStudioPort(fake).edit(KEY, new Blob(['png-in']), 'make it night', signal)
    expect(answer).toHaveBeenCalledWith({ key: KEY, image: btoa('png-in'), instruction: 'make it night' }, signal)
    if (!outcome.ok) throw new Error(outcome.message)
    expect(await Promise.all(outcome.images.map(blobToBase64))).toEqual([btoa('a'), btoa('b')])
    expect(outcome.note).toBe('Made at 768x768 because 1024x1024 ran out of GPU memory.')
  })

  it('builds the inpaint, variations, upscale and background-removal requests', async () => {
    const { fake, answer } = remote()
    const port = createStudioPort(fake)
    await port.inpaint(KEY, new Blob(['img']), new Blob(['mask']), 'a red balloon', signal)
    await port.variations(KEY, new Blob(['img']), 4, null, signal)
    await port.variations(KEY, new Blob(['img']), 2, 'in watercolor', signal)
    await port.upscale(KEY, new Blob(['img']), signal)
    await port.removeBackground(KEY, new Blob(['img']), signal)
    expect(answer.mock.calls.map(call => call[0])).toEqual([
      { key: KEY, image: btoa('img'), mask: btoa('mask'), prompt: 'a red balloon' },
      { key: KEY, image: btoa('img'), prompt: null, n: 4 },
      { key: KEY, image: btoa('img'), prompt: 'in watercolor', n: 2 },
      { key: KEY, image: btoa('img') },
      { key: KEY, image: btoa('img') },
    ])
  })

  it('rejects with the reader error when the bytes cannot be read', async () => {
    const failure = new DOMException('unreadable', 'NotReadableError')
    class FailingReader {
      error = failure
      onerror: (() => void) | null = null
      readAsDataURL(): void { this.onerror?.() }
    }
    vi.stubGlobal('FileReader', FailingReader)
    try {
      await expect(blobToBase64(new Blob(['png-in']))).rejects.toBe(failure)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns the readable Remote failure', async () => {
    const failing: StudioRemote = {
      ...remote().fake,
      upscale: vi.fn(() => Promise.resolve({
        ok: false as const,
        error: new RemoteError('image-studio/failed', 'The image server refused the request.', { reason: 'down' }),
      })),
    }
    expect(await createStudioPort(failing).upscale(KEY, new Blob(['img']), signal))
      .toEqual({ ok: false, message: 'The image server refused the request.' })
  })
})
