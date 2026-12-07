// @vitest-environment jsdom
/** Every durable chat image gets an Edit button that opens the editor; previews, lightbox and failed loads match the shipped gallery. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { StudioJobKey, StudioJobsFrame } from '../src/types.ts'
import { EditableGallery, type EditableGalleryProps } from '../src/client/EditableImages.tsx'
import { EditHistories } from '../src/client/history.ts'
import type { EditHistoryState } from '../src/client/history.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const ATTACHMENT = {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png' as const,
  bytes: 68,
  width: 640,
  height: 320,
  name: 'lighthouse.png',
}

function mount(
  images: EditableGalleryProps['images'],
  loadImage: EditableGalleryProps['loadImage'],
  extra: Partial<Pick<EditableGalleryProps, 'compact' | 'thumbnail'>> = {},
) {
  const raster = {
    load: vi.fn(async (_url: string) => new Blob(['png'], { type: 'image/png' })),
    size: vi.fn(async () => ({ width: 640, height: 320 })),
    crop: vi.fn(), rotate: vi.fn(), resize: vi.fn(), mask: vi.fn(), paint: vi.fn(),
    url: vi.fn(() => 'blob:version'),
    revoke: vi.fn(),
  }
  const histories = new EditHistories(raster, 30)
  const jobs = createSnapshotStore<StudioJobsFrame>({ jobs: [] })
  const props = {
    images,
    loadImage,
    align: 'start',
    ...extra,
    t: makeTranslate(en),
    studio: { edit: vi.fn(), inpaint: vi.fn(), removeBackground: vi.fn(), upscale: vi.fn(), variations: vi.fn() },
    raster,
    history: histories.actions,
    sendToChat: vi.fn(() => true),
    newJobKey: () => brandString<StudioJobKey>('editor-1'),
    useStudioJobs: bindSnapshotSelector(jobs),
    useEditHistory: (key: string): EditHistoryState | undefined => bindSnapshotSelector(histories.source(key))(state => state),
  } as EditableGalleryProps
  const view = render(<EditableGallery {...props} />)
  return { raster, view }
}

describe('EditableGallery', () => {
  it('renders nothing for an empty group', () => {
    const { view } = mount([], vi.fn(async () => 'blob:x'))
    expect(view.container.innerHTML).toBe('')
  })

  it('puts a labelled Edit button on a lone durable image and opens the editor on it', async () => {
    const { raster } = mount([{ attachment: ATTACHMENT }], vi.fn(async () => 'blob:lighthouse'))
    const edit = await screen.findByRole('button', { name: 'Edit lighthouse.png' })
    expect(edit.textContent).toBe('Edit')
    expect(screen.getByRole('img', { name: 'lighthouse.png' }).getAttribute('src')).toBe('blob:lighthouse')
    fireEvent.click(edit)
    expect(screen.getByRole('dialog', { name: 'Edit image' })).toBeTruthy()
    await screen.findByText('Version 1 · 1/30 kept')
    expect(raster.load).toHaveBeenCalledWith('blob:lighthouse')
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }))
    expect(screen.queryByRole('dialog', { name: 'Edit image' })).toBeNull()
  })

  it('shows icon-only Edit buttons on tiles and none on a submission preview', async () => {
    mount([{ attachment: ATTACHMENT }, { preview: { url: 'blob:preview', name: 'draft.png' } }], vi.fn(async () => 'blob:lighthouse'))
    const edit = await screen.findByRole('button', { name: 'Edit lighthouse.png' })
    expect(edit.textContent).toBe('')
    expect(screen.queryByRole('button', { name: 'Edit draft.png' })).toBeNull()
    expect(screen.getByRole('img', { name: 'draft.png' }).getAttribute('src')).toBe('blob:preview')
  })

  it('shows icon-only Edit buttons on list thumbnails and on a compact lone image', async () => {
    mount([{ attachment: ATTACHMENT }], vi.fn(async () => 'blob:lighthouse'), { thumbnail: true })
    expect((await screen.findByRole('button', { name: 'Edit lighthouse.png' })).textContent).toBe('')
    cleanup()
    mount([{ attachment: ATTACHMENT }], vi.fn(async () => 'blob:lighthouse'), { compact: true })
    expect((await screen.findByRole('button', { name: 'Edit lighthouse.png' })).textContent).toBe('')
  })

  it('names the Edit button after the presentation label, else the generic image name', async () => {
    const { name: _name, ...unnamed } = ATTACHMENT
    mount([{ attachment: ATTACHMENT, label: 'Cover' }, { attachment: unnamed }], vi.fn(async () => 'blob:lighthouse'))
    expect(await screen.findByRole('button', { name: 'Edit Cover' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Edit Image' })).toBeTruthy()
  })

  it('opens the original in the lightbox', async () => {
    mount([{ attachment: ATTACHMENT }], vi.fn(async () => 'blob:lighthouse'))
    fireEvent.click(await screen.findByRole('button', { name: 'View lighthouse.png' }))
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeTruthy()
  })

  it('keeps the loader cache read of the shipped gallery', async () => {
    const loadImage = Object.assign(vi.fn(async () => 'blob:lighthouse'), { peek: vi.fn(() => 'blob:lighthouse') })
    mount([{ attachment: ATTACHMENT }], loadImage)
    expect(screen.getByRole('img', { name: 'lighthouse.png' }).getAttribute('src')).toBe('blob:lighthouse')
    await screen.findByRole('button', { name: 'Edit lighthouse.png' })
    expect(loadImage.peek).toHaveBeenCalledWith(ATTACHMENT)
  })

  it('retries a failed load', async () => {
    const loadImage = vi.fn().mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValue('blob:lighthouse')
    mount([{ attachment: ATTACHMENT }], loadImage)
    fireEvent.click(await screen.findByRole('button', { name: 'Could not load the image. Retry' }))
    await screen.findByRole('button', { name: 'Edit lighthouse.png' })
    expect(loadImage).toHaveBeenCalledTimes(2)
  })
})
