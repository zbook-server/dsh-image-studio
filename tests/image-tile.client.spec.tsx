// @vitest-environment jsdom
/** The studio's own image tile sizes, loads, retries and previews like the shipped message image, and reports the URL it displays. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { ImageTile, singleFit } from '../src/client/ImageTile.tsx'
import type { ImageLoader, ImageTileLabels, TileVariant } from '../src/client/ImageTile.tsx'

afterEach(() => { cleanup() })

const ATTACHMENT = {
  attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
  mediaType: 'image/png' as const,
  bytes: 68,
  width: 640,
  height: 320,
  name: 'harbour.png',
}

const LABELS: ImageTileLabels = {
  image: 'Image',
  open: 'View original',
  openNamed: label => `View ${label}`,
  loading: 'Loading image…',
  loadFailed: 'Could not load the image. Retry',
  lightbox: { dialog: 'Image preview', close: 'Close preview' },
}

function mount(image: Parameters<typeof ImageTile>[0]['image'], load: ImageLoader, variant: TileVariant = 'single') {
  const onUrl = vi.fn()
  const view = render(<ImageTile image={image} load={load} variant={variant} labels={LABELS} onUrl={onUrl} />)
  return { onUrl, view }
}

describe('singleFit', () => {
  it('fits a landscape image into the 240px long edge without upscaling', () => {
    expect(singleFit({ width: 640, height: 320 })).toEqual({ width: 240, height: 120, objectPosition: 'center' })
    expect(singleFit({ width: 100, height: 50 })).toEqual({ width: 100, height: 50, objectPosition: 'center' })
  })

  it('fits a portrait image and clamps extreme ratios, anchoring the informative edge', () => {
    expect(singleFit({ width: 320, height: 640 })).toEqual({ width: 120, height: 240, objectPosition: 'center' })
    expect(singleFit({ width: 100, height: 1000 })).toEqual({ width: 60, height: 240, objectPosition: 'center top' })
    expect(singleFit({ width: 2000, height: 100 })).toEqual({ width: 240, height: 60, objectPosition: 'left center' })
  })
})

describe('ImageTile', () => {
  it('sizes a lone durable image, reports its URL and opens the lightbox', async () => {
    const { onUrl } = mount({ attachment: ATTACHMENT }, vi.fn(async () => 'blob:harbour'))
    await screen.findByRole('img', { name: 'harbour.png' })
    const open = screen.getByRole('button', { name: 'View harbour.png' })
    expect(open.style.width).toBe('240px')
    expect(open.style.height).toBe('120px')
    expect(onUrl).toHaveBeenCalledWith('blob:harbour')
    fireEvent.click(open)
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('ignores a click while the bytes are still loading', () => {
    mount({ attachment: ATTACHMENT }, vi.fn(() => new Promise<string>(() => {})), 'tile')
    expect(screen.getByText('Loading image…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View harbour.png' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows a busy spinner for a loading list thumbnail', () => {
    mount({ attachment: ATTACHMENT }, vi.fn(() => new Promise<string>(() => {})), 'thumbnail')
    const frame = screen.getByRole('button', { name: 'Loading image…' })
    expect(frame.getAttribute('aria-busy')).toBe('true')
    expect(frame.style.width).toBe('')
  })

  it('shows a local preview directly with a square fit until its size is known, and never calls the loader', () => {
    const load = vi.fn(async () => 'blob:never')
    const { view } = mount({ preview: { url: 'blob:draft', name: 'draft.png' } }, load)
    expect(screen.getByRole('img', { name: 'draft.png' }).getAttribute('src')).toBe('blob:draft')
    expect(screen.getByRole('button', { name: 'View draft.png' }).style.width).toBe('240px')
    expect(screen.getByRole('button', { name: 'View draft.png' }).style.height).toBe('240px')
    expect(load).not.toHaveBeenCalled()
    view.rerender(<ImageTile image={{ preview: { url: 'blob:draft', name: 'draft.png', width: 800, height: 400 } }} load={load} variant="single" labels={LABELS} onUrl={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'View draft.png' }).style.height).toBe('120px')
  })

  it('names an image by its label, then its preview name, then its attachment name, then the fallback', async () => {
    const load = vi.fn(async () => 'blob:x')
    mount({ attachment: ATTACHMENT, label: 'Cover' }, load, 'tile')
    expect(await screen.findByRole('img', { name: 'Cover' })).toBeTruthy()
    cleanup()
    mount({ preview: { url: 'blob:p' } }, load, 'tile')
    expect(screen.getByRole('img', { name: 'Image' })).toBeTruthy()
    cleanup()
    const { name: _name, ...unnamed } = ATTACHMENT
    mount({ attachment: unnamed }, load, 'tile')
    expect(await screen.findByRole('img', { name: 'Image' })).toBeTruthy()
  })

  it('reads the loader cache first and restarts the load on retry', async () => {
    const load = Object.assign(
      vi.fn().mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValue('blob:harbour'),
      { peek: vi.fn(() => 'blob:cached') },
    )
    mount({ attachment: ATTACHMENT }, load, 'tile')
    expect(screen.getByRole('img', { name: 'harbour.png' }).getAttribute('src')).toBe('blob:cached')
    fireEvent.click(await screen.findByRole('button', { name: 'Could not load the image. Retry' }))
    expect((await screen.findByRole('img', { name: 'harbour.png' })).getAttribute('src')).toBe('blob:harbour')
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('shows an icon-only retry control for a failed list thumbnail', async () => {
    mount({ attachment: ATTACHMENT }, vi.fn().mockRejectedValue(new Error('HTTP 500')), 'thumbnail')
    const retry = await screen.findByRole('button', { name: 'Could not load the image. Retry' })
    expect(retry.getAttribute('title')).toBe('Could not load the image. Retry')
    expect(retry.textContent).toBe('')
  })

  it('drops a result that arrives after the tile unmounted', async () => {
    let resolve: (url: string) => void = () => {}
    const { onUrl, view } = mount({ attachment: ATTACHMENT }, vi.fn(() => new Promise<string>((done) => { resolve = done })))
    view.unmount()
    resolve('blob:late')
    await Promise.resolve()
    expect(onUrl).not.toHaveBeenCalled()
  })

  it('drops a failure that arrives after the tile unmounted', async () => {
    let reject: (error: Error) => void = () => {}
    const { view } = mount({ attachment: ATTACHMENT }, vi.fn(() => new Promise<string>((_done, fail) => { reject = fail })))
    view.unmount()
    reject(new Error('late'))
    await Promise.resolve()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
