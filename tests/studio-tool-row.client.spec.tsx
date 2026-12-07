// @vitest-environment jsdom
/** The image tool card: title, own-call queue line while running, then images with Edit and the note, or the failure. */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { StudioJobKey, StudioJobsFrame } from '../src/types.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { EditHistories } from '../src/client/history.ts'
import type { EditHistoryState } from '../src/client/history.ts'
import { en } from '../src/client/locales.ts'
import { callDetail, StudioToolRow, TOOL_TITLES, type StudioToolRowProps } from '../src/client/StudioToolRow.tsx'

afterEach(() => { cleanup() })

const CALL = 'call-7'
const ARGS = JSON.stringify({ prompt: 'a lighthouse at dusk', n: 4 })
const ATTACHMENT = {
  attachmentId: AttachmentId(`sha256:${'1'.repeat(64)}`),
  mediaType: 'image/png' as const,
  bytes: 3,
  width: 1024,
  height: 1024,
  name: 'generated-1.png',
}

function mount(phase: Pick<StudioToolRowProps, 'phase' | 'block'>, toolName = 'image_generate') {
  const raster = {
    load: vi.fn(), size: vi.fn(), crop: vi.fn(), rotate: vi.fn(), resize: vi.fn(), mask: vi.fn(), paint: vi.fn(),
    url: vi.fn(() => 'blob:version'), revoke: vi.fn(),
  }
  const histories = new EditHistories(raster, 30)
  const jobs = createSnapshotStore<StudioJobsFrame>({ jobs: [] })
  const props = {
    callId: CALL,
    toolName,
    loadImage: vi.fn(async () => 'blob:result'),
    t: makeTranslate(en),
    studio: { edit: vi.fn(), inpaint: vi.fn(), removeBackground: vi.fn(), upscale: vi.fn(), variations: vi.fn() },
    raster,
    history: histories.actions,
    sendToChat: vi.fn(() => true),
    newJobKey: () => brandString<StudioJobKey>('editor-1'),
    useStudioJobs: bindSnapshotSelector(jobs),
    useEditHistory: (key: string): EditHistoryState | undefined => bindSnapshotSelector(histories.source(key))(state => state),
    ...phase,
  } as StudioToolRowProps
  render(<StudioToolRow {...props} />)
  return { jobs }
}

const head = { callId: CALL, name: 'image_generate', turn: 1, step: 1, time: 0, subCalls: [], args: PartialArguments.EMPTY }

function settled(fields: {
  readonly content: readonly ContentBlock[]
  readonly isError?: boolean
  readonly meta?: unknown
  readonly error?: { readonly code: string; readonly reason?: string }
}) {
  return {
    phase: 'result' as const,
    block: {
      kind: 'tool-result' as const, seq: 5, time: 1, callId: CALL, name: 'image_generate', args: PartialArguments.fromText(ARGS),
      call: { name: 'image_generate', argsRaw: ARGS },
      callTime: 0, subCalls: [], isError: fields.isError ?? false, content: fields.content,
      ...fields.meta === undefined ? {} : { meta: fields.meta },
      ...fields.error === undefined ? {} : { error: { name: 'ToolError', ...fields.error } },
    },
  }
}

describe('StudioToolRow', () => {
  it('claims exactly the eight image tools', () => {
    expect(Object.keys(TOOL_TITLES).sort()).toEqual([
      'image_describe', 'image_edit', 'image_generate', 'image_inpaint', 'image_remove_background', 'image_transform', 'image_upscale',
      'image_variations',
    ])
  })

  it('titles the card with the prompt or instruction, clipped', () => {
    expect(callDetail(JSON.stringify({ instruction: '  make it night ', prompt: 'ignored' }))).toBe('make it night')
    expect(callDetail(JSON.stringify({ prompt: 'x'.repeat(120) }))).toBe(`${'x'.repeat(79)}…`)
    expect(callDetail(JSON.stringify({ instruction: '  ', prompt: 'fallback' }))).toBe('fallback')
    expect(callDetail(JSON.stringify({ image: 'photo.png', question: ' Is there a boat? ' }))).toBe('Is there a boat?')
    expect(callDetail(JSON.stringify({ n: 4 }))).toBe('')
    expect(callDetail('"text"')).toBe('')
    expect(callDetail('null')).toBe('')
    expect(callDetail('')).toBe('')
    expect(callDetail('{"prompt":')).toBe('')
    expect(callDetail(undefined)).toBe('')
  })

  it('names the tool while the model is still writing the call', () => {
    mount({ phase: 'preparing', block: { phase: 'preparing', ...head } })
    expect(screen.getByText('Generate image')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('Preparing…')
  })

  it('shows the queue line of its own call while it runs', () => {
    const { jobs } = mount({ phase: 'start', block: { phase: 'start', ...head, name: 'image_variations', argsRaw: ARGS } }, 'image_variations')
    expect(screen.getByText('Image variations: a lighthouse at dusk')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('Starting…')
    act(() => { jobs.set({ jobs: [{ key: brandString<StudioJobKey>('call-8'), operation: 'generate', phase: 'running', index: 1, total: 1 }] }) })
    expect(screen.getByRole('status').textContent).toBe('Starting…')
    act(() => { jobs.set({ jobs: [{ key: brandString<StudioJobKey>(CALL), operation: 'variations', phase: 'waiting', index: 0, total: 4 }] }) })
    expect(screen.getByRole('status').textContent).toBe('Waiting for GPU…')
    act(() => { jobs.set({ jobs: [{ key: brandString<StudioJobKey>(CALL), operation: 'variations', phase: 'running', index: 3, total: 4 }] }) })
    expect(screen.getByRole('status').textContent).toBe('Generating 3 of 4')
  })

  it('shows the result images with Edit and the note, not the model-facing text', async () => {
    mount(settled({
      content: [{ type: 'text', text: 'Generated 1 image; the user sees it in the chat.' }, { type: 'image', attachment: ATTACHMENT }],
      meta: { note: 'Made at 768x768 because 1024x1024 ran out of GPU memory.' },
    }))
    expect(await screen.findByRole('button', { name: 'Edit generated-1.png' })).toBeTruthy()
    expect(screen.getByText('Made at 768x768 because 1024x1024 ran out of GPU memory.')).toBeTruthy()
    expect(screen.queryByText(/the user sees it/u)).toBeNull()
  })

  it('shows the saved JPEG of a finished image_transform call with Edit, not the model-facing text', async () => {
    const jpeg = { ...ATTACHMENT, mediaType: 'image/jpeg' as const, name: 'transformed-1.jpg' }
    mount(settled({ content: [{ type: 'text', text: 'Transformed 1 image; the user sees it in the chat.' }, { type: 'image', attachment: jpeg }], meta: { note: '' } }), 'image_transform')
    expect(await screen.findByRole('button', { name: 'Edit transformed-1.jpg' })).toBeTruthy()
    expect(screen.getByText(/^Transform image/u)).toBeTruthy()
    expect(screen.queryByText(/the user sees it/u)).toBeNull()
  })

  it('shows several results as tiles and skips a note that is not text', async () => {
    const second = { ...ATTACHMENT, attachmentId: AttachmentId(`sha256:${'2'.repeat(64)}`), name: 'generated-2.png' }
    mount(settled({
      content: [{ type: 'image', attachment: ATTACHMENT }, { type: 'image', attachment: second }],
      meta: { note: 7 },
    }))
    expect(await screen.findByRole('button', { name: 'Edit generated-2.png' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Edit generated-1.png' }).textContent).toBe('')
    expect(document.querySelector('p')).toBeNull()
  })

  it('shows no gallery for a result without images and ignores meta that is not an object', () => {
    mount(settled({ content: [{ type: 'text', text: 'Done.' }], meta: 'n/a' }))
    expect(screen.queryByRole('button')).toBeNull()
    expect(document.querySelector('p')).toBeNull()
  })

  it('shows the readable failure', () => {
    mount(settled({ isError: true, content: [{ type: 'text', text: 'Image server is not running' }] }))
    expect(screen.getByRole('alert').textContent).toBe('Failed: Image server is not running')
  })

  it('shows generic text when a failure has no text content and never the structured error fields', () => {
    mount(settled({ isError: true, content: [], error: { code: 'E_BUSY', reason: 'The GPU is busy.' } }))
    expect(screen.getByRole('alert').textContent).toBe('It did not work. Try again in a moment.')
    cleanup()
    mount(settled({ isError: true, content: [{ type: 'image', attachment: ATTACHMENT }] }))
    expect(screen.getByRole('alert').textContent).toBe('It did not work. Try again in a moment.')
  })

  it('keeps the wire name as the title of a tool it does not know', () => {
    mount({ phase: 'start', block: { phase: 'start', ...head, name: 'image_caption', argsRaw: JSON.stringify({ prompt: 'what is this' }) } }, 'image_caption')
    expect(screen.getByText('image_caption: what is this')).toBeTruthy()
    cleanup()
    mount({ phase: 'preparing', block: { phase: 'preparing', ...head, name: 'image_caption' } }, 'image_caption')
    expect(screen.getByText('image_caption')).toBeTruthy()
  })

  it('shows the description text of a finished image_describe call and no gallery', () => {
    mount(settled({ content: [{ type: 'text', text: 'A red square.' }], meta: { note: '' } }), 'image_describe')
    expect(screen.getByText('Describe image: a lighthouse at dusk')).toBeTruthy()
    expect(screen.getByText('A red square.')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(document.querySelectorAll('p')).toHaveLength(1)
  })

  it('clips a long description to 600 characters and joins its text parts by lines', () => {
    mount(settled({ content: [{ type: 'text', text: 'x'.repeat(700) }] }), 'image_describe')
    expect(document.querySelector('p')?.textContent).toBe(`${'x'.repeat(599)}…`)
    cleanup()
    mount(settled({ content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] }), 'image_describe')
    expect(document.querySelector('p')?.textContent).toBe('first\nsecond')
    cleanup()
    mount(settled({ content: [] }), 'image_describe')
    expect(document.querySelector('p')).toBeNull()
  })

  it('shows the description while the call runs as Looking at the image…', () => {
    const { jobs } = mount({ phase: 'start', block: { phase: 'start', ...head, name: 'image_describe', argsRaw: JSON.stringify({ image: 'photo.png' }) } }, 'image_describe')
    expect(screen.getByText('Describe image')).toBeTruthy()
    act(() => { jobs.set({ jobs: [{ key: brandString<StudioJobKey>(CALL), operation: 'describe', phase: 'running', index: 1, total: 1 }] }) })
    expect(screen.getByRole('status').textContent).toBe('Looking at the image…')
  })
})
