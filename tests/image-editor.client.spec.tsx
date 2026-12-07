// @vitest-environment jsdom
/**
 * The editor edits by instruction or, once an area is painted, repaints only
 * that area; crops, rotates and resizes locally; runs Remove background,
 * Upscale ×2 and Variations ×4 with the GPU queue line; branches, shows and
 * deletes versions in its tree; compares a version with its parent; and
 * sends the result to chat. Failures show dictionary text or the port's
 * readable message, and every variation preview URL is revoked once it is
 * no longer shown.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StudioJobKey, StudioJobsFrame } from '../src/types.ts'
import { EditHistories } from '../src/client/history.ts'
import type { EditHistoryState } from '../src/client/history.ts'
import { ImageEditor, type ImageEditorProps } from '../src/client/ImageEditor.tsx'
import { en } from '../src/client/locales.ts'
import type { StudioOutcome, StudioPort } from '../src/client/port.ts'
import { RasterError } from '../src/client/raster.ts'
import type { RasterOps } from '../src/client/raster.ts'

const capture = Object.getOwnPropertyDescriptor(Element.prototype, 'setPointerCapture')

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'setPointerCapture', { configurable: true, writable: true, value: () => {} })
})

afterEach(() => {
  cleanup()
  if (capture === undefined) Reflect.deleteProperty(Element.prototype, 'setPointerCapture')
  else Object.defineProperty(Element.prototype, 'setPointerCapture', capture)
})

const KEY = brandString<StudioJobKey>('editor-1')
const IMAGE_KEY = `sha256:${'a'.repeat(64)}`
const png = (label: string): Blob => new Blob([label], { type: 'image/png' })
const ORIGINAL = png('original')
const CROPPED = png('cropped')
const ROTATED = png('rotated')
const MASK = png('mask')
const CUTOUT = png('cutout')

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve: (value: T) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

function result(...images: Blob[]): Promise<StudioOutcome> {
  return Promise.resolve({ ok: true, images, note: '' })
}

/** The keyed history hook the renderer would bind, one selector hook per image key. */
function keyedHistoryHook(histories: EditHistories): ImageEditorProps['useEditHistory'] {
  const hooks = new Map<string, SnapshotSelectorHook<EditHistoryState>>()
  function useEditHistory(key: string): EditHistoryState | undefined
  function useEditHistory<Selected>(
    key: string,
    selector: (value: EditHistoryState | undefined) => Selected,
    equal?: (left: Selected, right: Selected) => boolean,
  ): Selected
  function useEditHistory(
    key: string,
    selector: (value: EditHistoryState | undefined) => unknown = value => value,
    equal?: (left: unknown, right: unknown) => boolean,
  ): unknown {
    let hook = hooks.get(key)
    if (hook === undefined) {
      hook = bindSnapshotSelector(histories.source(key))
      hooks.set(key, hook)
    }
    return hook(selector, equal)
  }
  return useEditHistory
}

function fakeRaster() {
  let made = 0
  return {
    load: vi.fn(async (_url: string) => ORIGINAL),
    size: vi.fn(async (_image: Blob) => ({ width: 64, height: 32 })),
    crop: vi.fn(async () => CROPPED),
    rotate: vi.fn(async () => ROTATED),
    resize: vi.fn(async () => png('resized')),
    mask: vi.fn(async () => MASK),
    paint: vi.fn(),
    url: vi.fn((_image: Blob) => {
      made += 1
      return `blob:v${made}`
    }),
    revoke: vi.fn((_url: string) => {}),
  } satisfies RasterOps
}

function setup(
  overrides: Partial<StudioPort> = {},
  sendToChat = vi.fn((_png: Blob, _name: string) => true),
  options: { raster?: ReturnType<typeof fakeRaster>; histories?: EditHistories; props?: Partial<ImageEditorProps> } = {},
) {
  const raster = options.raster ?? fakeRaster()
  const studio = {
    edit: vi.fn(() => result(png('edited'))),
    inpaint: vi.fn(() => result(png('inpainted'))),
    removeBackground: vi.fn(() => result(CUTOUT)),
    upscale: vi.fn(() => result(png('upscaled'))),
    variations: vi.fn(() => result(png('v1'), png('v2'), png('v3'), png('v4'))),
    ...overrides,
  }
  const histories = options.histories ?? new EditHistories(raster, 30)
  const jobs = createSnapshotStore<StudioJobsFrame>({ jobs: [] })
  const onClose = vi.fn()
  const props: ImageEditorProps = {
    imageKey: IMAGE_KEY,
    name: 'lighthouse.png',
    sourceUrl: 'blob:source',
    onClose,
    t: makeTranslate(en),
    studio,
    raster,
    history: histories.actions,
    sendToChat,
    newJobKey: () => KEY,
    useStudioJobs: bindSnapshotSelector(jobs),
    useEditHistory: keyedHistoryHook(histories),
    ...options.props,
  }
  const view = render(<ImageEditor {...props} />)
  return { raster, studio, jobs, onClose, sendToChat, histories, view, props }
}

function pointer(target: Element, type: string, clientX: number, clientY: number): void {
  act(() => { target.dispatchEvent(new PointerEvent(type, { clientX, clientY, pointerId: 1, bubbles: true })) })
}

function drag(target: Element, from: [number, number], to: [number, number]): void {
  pointer(target, 'pointerdown', from[0], from[1])
  pointer(target, 'pointermove', to[0], to[1])
  pointer(target, 'pointerup', to[0], to[1])
}

const click = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })) }
const button = (name: string): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name })
const describeText = (value: string): void => { fireEvent.change(screen.getByLabelText('Describe the change'), { target: { value } }) }

/** The footer line for the shown version and the kept count, with the default limit of 30. */
const at = (number: number, total: number, limit = 30): string => `Version ${number} · ${total}/${limit} kept`

const STROKE = [{ mode: 'paint', size: 48, points: [{ x: 10, y: 8 }, { x: 30, y: 8 }] }]

/** Drag the crop frame's top-left handle to (10, 5) and its bottom-right handle to (40, 20) on the 64×32 image. */
function cropTo(): void {
  const layer = screen.getByRole('img', { name: 'Crop area' })
  const handle = (grip: string): Element => layer.querySelector(`[data-grip="${grip}"]`) as Element
  drag(handle('nw'), [0, 0], [10, 5])
  drag(handle('se'), [64, 32], [40, 20])
}

async function variationsShown(): Promise<void> {
  await act(async () => { click('Variations ×4') })
  await screen.findByRole('button', { name: 'Variation 4' })
}

describe('ImageEditor', () => {
  it('loads the image as the original, edits it by instruction with the queue line, and walks the versions', async () => {
    const pending = deferred<StudioOutcome>()
    const { raster, studio, jobs } = setup({ edit: vi.fn(() => pending.promise) })
    await screen.findByText(at(1, 1))
    expect(raster.load).toHaveBeenCalledWith('blob:source')
    expect(screen.getByRole('dialog', { name: 'Edit image' })).toBeTruthy()
    expect(screen.queryByText('Painted area only')).toBeNull()
    describeText(' make it a snowy night ')
    click('Apply edit')
    expect(studio.edit).toHaveBeenCalledWith(KEY, ORIGINAL, 'make it a snowy night', expect.any(AbortSignal))
    expect(screen.getByRole('status').textContent).toBe('Starting…')
    act(() => { jobs.set({ jobs: [{ key: KEY, operation: 'edit', phase: 'waiting', index: 0, total: 1 }] }) })
    expect(screen.getByRole('status').textContent).toBe('Waiting for GPU…')
    await act(async () => { pending.resolve({ ok: true, images: [png('edited')], note: '' }) })
    await screen.findByText(at(2, 2))
    expect(screen.queryByRole('status')).toBeNull()
    click('Undo')
    expect(screen.getByText(at(1, 2))).toBeTruthy()
    click('Redo')
    expect(screen.getByText(at(2, 2))).toBeTruthy()
  })

  it('opens the Brush toolbar beside the rail and closes it on a second press, keeping the Describe panel', async () => {
    setup()
    await screen.findByText(at(1, 1))
    click('Brush')
    expect(button('Brush').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('toolbar', { name: 'Brush options' })).toBeTruthy()
    expect(screen.getByLabelText('Describe the change')).toBeTruthy()
    click('Brush')
    expect(screen.queryByRole('toolbar', { name: 'Brush options' })).toBeNull()
    expect(button('Describe').getAttribute('aria-pressed')).toBe('true')
  })

  it('repaints only the painted area with the exported white-on-black mask', async () => {
    const { raster, studio } = setup()
    await screen.findByText(at(1, 1))
    click('Brush')
    fireEvent.click(screen.getByRole('radio', { name: '24 px' }))
    expect(screen.getByRole('radio', { name: '24 px' }).getAttribute('aria-checked')).toBe('true')
    const layer = screen.getByRole('img', { name: 'Mask layer' })
    drag(layer, [10, 8], [30, 8])
    click('Erase')
    drag(layer, [20, 8], [22, 8])
    const strokes = [
      { mode: 'paint', size: 24, points: [{ x: 10, y: 8 }, { x: 30, y: 8 }] },
      { mode: 'erase', size: 24, points: [{ x: 20, y: 8 }, { x: 22, y: 8 }] },
    ]
    expect(raster.paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), strokes)
    expect(screen.getByText('Painted area only')).toBeTruthy()
    describeText('a red balloon')
    await act(async () => { click('Apply to painted area') })
    expect(raster.mask).toHaveBeenCalledWith(strokes, { width: 64, height: 32 })
    expect(studio.inpaint).toHaveBeenCalledWith(KEY, ORIGINAL, MASK, 'a red balloon', expect.any(AbortSignal))
    expect(studio.edit).not.toHaveBeenCalled()
    await screen.findByText(at(2, 2))
    expect(screen.queryByText('Painted area only')).toBeNull()
  })

  it('keeps the painted area visible in Describe, blocks Variations while it exists, and clears it from the toolbar or the chip', async () => {
    const { raster } = setup()
    await screen.findByText(at(1, 1))
    click('Brush')
    expect(button('Clear painted area').disabled).toBe(true)
    click('Erase')
    click('Paint')
    expect(button('Paint').getAttribute('aria-pressed')).toBe('true')
    drag(screen.getByRole('img', { name: 'Mask layer' }), [10, 8], [30, 8])
    expect(raster.paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), STROKE)
    expect(button('Apply to painted area').disabled).toBe(true)
    expect(button('Variations ×4').disabled).toBe(true)
    describeText('a kite')
    expect(button('Apply to painted area').disabled).toBe(false)
    click('Describe')
    expect(screen.getByRole('img', { name: 'Mask layer' }).getAttribute('data-interactive')).toBe('false')
    expect(screen.queryByRole('toolbar', { name: 'Brush options' })).toBeNull()
    click('Use the whole image')
    expect(screen.queryByRole('img', { name: 'Mask layer' })).toBeNull()
    expect(button('Apply edit').disabled).toBe(false)
    expect(button('Variations ×4').disabled).toBe(false)
    click('Brush')
    drag(screen.getByRole('img', { name: 'Mask layer' }), [10, 8], [30, 8])
    click('Clear painted area')
    expect(raster.paint).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), [])
    expect(screen.queryByText('Painted area only')).toBeNull()
  })

  it('crops, rotates and resizes on the canvas without a model call', async () => {
    const { raster, studio } = setup()
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    expect(button('Apply crop').disabled).toBe(true)
    expect(screen.getByRole('img', { name: 'Crop area' }).textContent).toBe('64 × 32')
    cropTo()
    expect(screen.getByRole('img', { name: 'Crop area' }).textContent).toBe('30 × 15')
    await act(async () => { click('Apply crop') })
    expect(raster.crop).toHaveBeenCalledWith(ORIGINAL, { x: 10, y: 5, width: 30, height: 15 })
    await screen.findByText(at(2, 2))
    await act(async () => { click('Rotate right') })
    expect(raster.rotate).toHaveBeenCalledWith(CROPPED, 'right')
    await screen.findByText(at(3, 3))
    fireEvent.change(screen.getByLabelText('Width'), { target: { value: '32' } })
    expect(screen.getByLabelText<HTMLInputElement>('Height').value).toBe('16')
    await act(async () => { click('Apply resize') })
    expect(raster.resize).toHaveBeenCalledWith(ROTATED, { width: 32, height: 16 })
    await screen.findByText(at(4, 4))
    for (const call of Object.values(studio)) expect(call).not.toHaveBeenCalled()
  })

  it('rotates left, resizes from the height edge, and lets the edges go free without the aspect lock', async () => {
    const { raster } = setup()
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    await act(async () => { click('Rotate left') })
    expect(raster.rotate).toHaveBeenCalledWith(ORIGINAL, 'left')
    await screen.findByText(at(2, 2))
    const width = screen.getByLabelText<HTMLInputElement>('Width')
    const height = screen.getByLabelText<HTMLInputElement>('Height')
    const apply = button('Apply resize')
    expect([width.value, height.value]).toEqual(['64', '32'])
    expect(apply.disabled).toBe(true)
    fireEvent.change(height, { target: { value: '64' } })
    expect(width.value).toBe('128')
    fireEvent.change(height, { target: { value: '' } })
    expect(width.value).toBe('128')
    expect(apply.disabled).toBe(true)
    expect(button('Keep aspect ratio').getAttribute('aria-pressed')).toBe('true')
    click('Keep aspect ratio')
    expect(button('Keep aspect ratio').getAttribute('aria-pressed')).toBe('false')
    fireEvent.change(width, { target: { value: '100' } })
    fireEvent.change(height, { target: { value: '20' } })
    expect([width.value, height.value]).toEqual(['100', '20'])
    await act(async () => { click('Apply resize') })
    expect(raster.resize).toHaveBeenCalledWith(ROTATED, { width: 100, height: 20 })
    await screen.findByText(at(3, 3))
  })

  it('drops the crop selection and the resize drafts whenever the shown version changes', async () => {
    setup()
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    const crop = button('Apply crop')
    const width = screen.getByLabelText<HTMLInputElement>('Width')
    cropTo()
    fireEvent.change(width, { target: { value: '100' } })
    expect(crop.disabled).toBe(false)
    await act(async () => { click('Rotate right') })
    await screen.findByText(at(2, 2))
    expect([crop.disabled, width.value]).toEqual([true, '64'])
    click('Undo')
    expect([crop.disabled, width.value]).toEqual([true, '64'])
    cropTo()
    expect(crop.disabled).toBe(false)
    click('Redo')
    expect(crop.disabled).toBe(true)
  })

  it('makes four variations with "Generating 3 of 4" and keeps the one picked', async () => {
    const pending = deferred<StudioOutcome>()
    const { studio, jobs, raster } = setup({ variations: vi.fn(() => pending.promise) })
    await screen.findByText(at(1, 1))
    click('Variations ×4')
    expect(studio.variations).toHaveBeenCalledWith(KEY, ORIGINAL, 4, null, expect.any(AbortSignal))
    act(() => { jobs.set({ jobs: [{ key: KEY, operation: 'variations', phase: 'running', index: 3, total: 4 }] }) })
    expect(screen.getByRole('status').textContent).toBe('Generating 3 of 4')
    await act(async () => { pending.resolve({ ok: true, images: [png('v1'), png('v2'), png('v3'), png('v4')], note: '' }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Variation 2' }))
    await screen.findByText(at(2, 2))
    expect(screen.queryByRole('button', { name: 'Variation 1' })).toBeNull()
    expect(raster.revoke.mock.calls.map(([url]) => url).sort()).toEqual(['blob:v2', 'blob:v3', 'blob:v4', 'blob:v5'])
  })

  it('sends the typed text as the prompt of the variations', async () => {
    const { studio } = setup()
    await screen.findByText(at(1, 1))
    describeText(' in watercolor ')
    await variationsShown()
    expect(studio.variations).toHaveBeenCalledWith(KEY, ORIGINAL, 4, 'in watercolor', expect.any(AbortSignal))
  })

  it('revokes the variation previews when they are discarded, replaced, or the editor closes', async () => {
    const { raster, view } = setup()
    await screen.findByText(at(1, 1))
    await variationsShown()
    click('Discard variations')
    expect(screen.queryByRole('button', { name: 'Variation 1' })).toBeNull()
    expect(raster.revoke.mock.calls.map(([url]) => url)).toEqual(['blob:v2', 'blob:v3', 'blob:v4', 'blob:v5'])
    await variationsShown()
    await act(async () => { click('Variations ×4') })
    expect(raster.revoke.mock.calls.map(([url]) => url).slice(4, 8)).toEqual(['blob:v6', 'blob:v7', 'blob:v8', 'blob:v9'])
    await screen.findByRole('button', { name: 'Variation 4' })
    view.unmount()
    expect(raster.revoke.mock.calls.map(([url]) => url).slice(8)).toEqual(['blob:v10', 'blob:v11', 'blob:v12', 'blob:v13'])
  })

  it('removes the background from the Brush toolbar, upscales from Crop & resize, and compares a version with its parent', async () => {
    const { studio } = setup()
    await screen.findByText(at(1, 1))
    click('Before / after')
    expect(screen.getByRole('img', { name: 'Before' }).getAttribute('src')).toBe('blob:v1')
    expect(screen.getByRole('img', { name: 'After' }).getAttribute('src')).toBe('blob:v1')
    click('Brush')
    await act(async () => { click('Remove background') })
    expect(studio.removeBackground).toHaveBeenCalledWith(KEY, ORIGINAL, expect.any(AbortSignal))
    await screen.findByText(at(2, 2))
    click('Crop & resize')
    await act(async () => { click('Upscale ×2') })
    expect(studio.upscale).toHaveBeenCalledWith(KEY, CUTOUT, expect.any(AbortSignal))
    await screen.findByText(at(3, 3))
    click('Before / after')
    expect(screen.getByRole('img', { name: 'Before' }).getAttribute('src')).toBe('blob:v2')
    expect(screen.getByRole('img', { name: 'After' }).getAttribute('src')).toBe('blob:v3')
    const slider = screen.getByLabelText('Before and after')
    fireEvent.change(slider, { target: { value: '30' } })
    expect(slider.closest('[data-position]')?.getAttribute('data-position')).toBe('30')
  })

  it('branches from an earlier version, shows any version from the tree, and deletes the shown one', async () => {
    const { histories } = setup()
    await screen.findByText(at(1, 1))
    describeText('night')
    await act(async () => { click('Apply edit') })
    await screen.findByText(at(2, 2))
    expect(screen.getByRole('group', { name: 'Versions' })).toBeTruthy()
    click('Hide versions')
    expect(screen.queryByRole('group', { name: 'Versions' })).toBeNull()
    expect(button('Show versions').getAttribute('aria-expanded')).toBe('false')
    click('Show versions')
    expect(screen.getByRole('group', { name: 'Versions' })).toBeTruthy()
    click('Undo')
    expect(screen.getByRole('button', { name: 'Version 1: Original' }).getAttribute('aria-current')).toBe('true')
    describeText('sunrise')
    await act(async () => { click('Apply edit') })
    await screen.findByText(at(3, 3))
    expect(screen.getByText('2 branches')).toBeTruthy()
    expect(histories.source(IMAGE_KEY).getSnapshot().versions.map(version => version.parent)).toEqual([null, 1, 1])
    click('Version 3: Edit: sunrise')
    click('Version 2: Edit: night')
    expect(screen.getByText(at(2, 3))).toBeTruthy()
    expect(button('Delete version 2').disabled).toBe(false)
    click('Delete version 2')
    expect(screen.getByText(at(1, 2))).toBeTruthy()
    expect(screen.queryByText('2 branches')).toBeNull()
    expect(button('Delete version 1').disabled).toBe(false)
    click('Delete version 1')
    expect(screen.getByText(at(3, 1))).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Versions' })).toBeNull()
  })

  it('says the limit is reached and keeps the original when a new version goes beyond it', async () => {
    const raster = fakeRaster()
    const { histories } = setup({}, undefined, { raster, histories: new EditHistories(raster, 2) })
    await screen.findByText(at(1, 1, 2))
    click('Crop & resize')
    await act(async () => { click('Rotate right') })
    await screen.findByText(at(2, 2, 2))
    expect(screen.getByText('Up to 2 versions are kept. Adding one deletes the oldest after the original.')).toBeTruthy()
    expect(button('Delete version 2').disabled).toBe(false)
    await act(async () => { click('Rotate right') })
    await screen.findByText(at(3, 2, 2))
    expect(histories.source(IMAGE_KEY).getSnapshot().versions.map(version => version.label)).toEqual(['Original', 'Rotate'])
    expect(raster.revoke).toHaveBeenCalledWith('blob:v2')
  })

  it('shows the readable failure of a job', async () => {
    setup({ upscale: vi.fn(() => Promise.resolve({ ok: false as const, message: 'The image server refused the request.' })) })
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    await act(async () => { click('Upscale ×2') })
    expect(screen.getByRole('alert').textContent).toBe('Failed: The image server refused the request.')
    expect(screen.getByText(at(1, 1))).toBeTruthy()
  })

  it('shows the note of a job that had to run smaller next to the new version', async () => {
    setup({ upscale: vi.fn(() => Promise.resolve({ ok: true as const, images: [png('up')], note: 'Upscaled once: the image was too large for two passes.' })) })
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    await act(async () => { click('Upscale ×2') })
    await screen.findByText(at(2, 2))
    expect(screen.getByRole('status').textContent).toBe('Upscaled once: the image was too large for two passes.')
  })

  it('shows dictionary text, never the raw error, when a port call or the mask export rejects or returns no image', async () => {
    const raster = fakeRaster()
    raster.mask.mockRejectedValueOnce(new RasterError('canvas'))
    setup({
      edit: vi.fn(() => Promise.reject(new Error('socket closed'))),
      upscale: vi.fn(() => result()),
    }, undefined, { raster })
    await screen.findByText(at(1, 1))
    describeText('night')
    await act(async () => { click('Apply edit') })
    expect(screen.getByRole('alert').textContent).toBe('The image could not be processed. Try again.')
    expect(screen.queryByText(/socket closed/)).toBeNull()
    click('Crop & resize')
    await act(async () => { click('Upscale ×2') })
    expect(screen.getByRole('alert').textContent).toBe('The image could not be processed. Try again.')
    click('Brush')
    drag(screen.getByRole('img', { name: 'Mask layer' }), [10, 8], [30, 8])
    await act(async () => { click('Apply to painted area') })
    expect(screen.getByRole('alert').textContent).toBe('This browser cannot work on images with a canvas.')
    expect(screen.getByText(at(1, 1))).toBeTruthy()
  })

  it('shows dictionary text when local canvas work fails', async () => {
    const raster = fakeRaster()
    raster.rotate.mockRejectedValueOnce(new RasterError('encode')).mockRejectedValueOnce(new Error('GPU process crashed'))
    setup({}, undefined, { raster })
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    await act(async () => { click('Rotate right') })
    expect(screen.getByRole('alert').textContent).toBe('The browser could not export this image.')
    await act(async () => { click('Rotate right') })
    expect(screen.getByRole('alert').textContent).toBe('The image could not be processed. Try again.')
    await act(async () => { click('Rotate right') })
    await screen.findByText(at(2, 2))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the variation previews when keeping one fails', async () => {
    const raster = fakeRaster()
    setup({}, undefined, { raster })
    await screen.findByText(at(1, 1))
    await variationsShown()
    raster.size.mockRejectedValueOnce(new RasterError('decode'))
    await act(async () => { click('Variation 1') })
    expect(screen.getByRole('alert').textContent).toBe('This image could not be read. It may be damaged or in an unsupported format.')
    expect(screen.getByRole('button', { name: 'Variation 1' })).toBeTruthy()
    expect(raster.revoke).not.toHaveBeenCalled()
  })

  it('cancels a running job from the queue line on the stage', async () => {
    const pending = deferred<StudioOutcome>()
    let seen: AbortSignal | undefined
    setup({ removeBackground: vi.fn((_key: StudioJobKey, _image: Blob, signal: AbortSignal) => { seen = signal; return pending.promise }) })
    await screen.findByText(at(1, 1))
    click('Brush')
    click('Remove background')
    expect(button('Remove background').disabled).toBe(true)
    expect(button('Undo').disabled).toBe(true)
    click('Cancel')
    expect(seen?.aborted).toBe(true)
    await act(async () => { pending.resolve({ ok: false, message: 'The operation was aborted.' }) })
    expect(screen.getByRole('status').textContent).toBe('Cancelled')
    expect(screen.getByText(at(1, 1))).toBeTruthy()
  })

  it('reports a cancelled job whose call rejects as cancelled', async () => {
    const pending = deferred<StudioOutcome>()
    setup({ upscale: vi.fn(() => pending.promise) })
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    click('Upscale ×2')
    click('Cancel')
    await act(async () => { pending.reject(new DOMException('The operation was aborted.', 'AbortError')) })
    expect(screen.getByRole('status').textContent).toBe('Cancelled')
  })

  it('aborts a running job when the editor closes, without keeping its result', async () => {
    const pending = deferred<StudioOutcome>()
    let seen: AbortSignal | undefined
    const upscale = vi.fn((_key: StudioJobKey, _image: Blob, signal: AbortSignal) => {
      seen = signal
      return pending.promise
    })
    const { histories, view } = setup({ upscale })
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    click('Upscale ×2')
    view.unmount()
    expect(seen?.aborted).toBe(true)
    await act(async () => { pending.resolve({ ok: true, images: [png('late')], note: '' }) })
    expect(histories.source(IMAGE_KEY).getSnapshot().versions).toHaveLength(1)
  })

  it('sends the current version to chat and closes, or says why it could not', async () => {
    const sendToChat = vi.fn((_png: Blob, _name: string) => false)
    const { onClose } = setup({}, sendToChat)
    await screen.findByText(at(1, 1))
    click('Send to chat')
    expect(sendToChat).toHaveBeenCalledWith(ORIGINAL, 'lighthouse-edited.png')
    expect(screen.getByRole('alert').textContent).toBe('Open a chat with the message box visible, then try again.')
    expect(onClose).not.toHaveBeenCalled()
    sendToChat.mockReturnValue(true)
    click('Send to chat')
    expect(onClose).toHaveBeenCalledTimes(1)
    click('Close editor')
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('says why the image could not be loaded', async () => {
    const raster = fakeRaster()
    raster.load.mockRejectedValueOnce(new RasterError('download', new Error('HTTP 404')))
    setup({}, undefined, { raster })
    expect(screen.getByText('Loading image…')).toBeTruthy()
    await screen.findByText('The image could not be downloaded. Check your connection and try again.')
    expect(screen.queryByRole('button', { name: 'Send to chat' })).toBeNull()
    cleanup()
    raster.size.mockRejectedValueOnce(new TypeError('bitmap detached'))
    setup({}, undefined, { raster })
    await screen.findByText('Could not load the image.')
    expect(screen.queryByText(/bitmap detached/)).toBeNull()
  })

  it('reopens on the versions it left, and finishes a load that outlives the editor', async () => {
    const raster = fakeRaster()
    const histories = new EditHistories(raster, 30)
    const loading = deferred<Blob>()
    raster.load.mockReturnValueOnce(loading.promise)
    const first = setup({}, undefined, { raster, histories })
    first.view.unmount()
    await act(async () => { loading.resolve(ORIGINAL) })
    expect(histories.source(IMAGE_KEY).getSnapshot().versions).toHaveLength(1)
    setup({}, undefined, { raster, histories })
    expect(screen.getByText(at(1, 1))).toBeTruthy()
    expect(raster.load).toHaveBeenCalledTimes(1)
  })

  it('keeps showing the loading line while the history source is unavailable', async () => {
    const { raster } = setup({}, undefined, { props: { useEditHistory: () => undefined } })
    await act(async () => {})
    expect(raster.load).toHaveBeenCalledWith('blob:source')
    expect(screen.getByText('Loading image…')).toBeTruthy()
    expect(button('Undo').disabled).toBe(true)
  })

  it('ignores the failure of a load superseded by a new source URL', async () => {
    const raster = fakeRaster()
    const stale = deferred<Blob>()
    const renewed = deferred<Blob>()
    raster.load.mockReturnValueOnce(stale.promise).mockReturnValueOnce(renewed.promise)
    const { view, props } = setup({}, undefined, { raster })
    view.rerender(<ImageEditor {...props} sourceUrl="blob:renewed" />)
    expect(raster.load).toHaveBeenLastCalledWith('blob:renewed')
    await act(async () => { stale.reject(new RasterError('download')) })
    expect(screen.queryByText(/could not be downloaded/)).toBeNull()
    expect(screen.getByText('Loading image…')).toBeTruthy()
    await act(async () => { renewed.resolve(ORIGINAL) })
    await screen.findByText(at(1, 1))
  })

  it('drops the variation previews whenever the shown version changes, and keeps earlier branches', async () => {
    const { raster } = setup()
    await screen.findByText(at(1, 1))
    click('Crop & resize')
    await act(async () => { click('Upscale ×2') })
    await screen.findByText(at(2, 2))
    click('Describe')
    await variationsShown()
    click('Undo')
    expect(screen.getByText(at(1, 2))).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Variation 1' })).toBeNull()
    expect(raster.revoke.mock.calls.map(([url]) => url)).toEqual(['blob:v3', 'blob:v4', 'blob:v5', 'blob:v6'])
    await variationsShown()
    click('Version 1: Original')
    expect(screen.getByRole('button', { name: 'Variation 1' })).toBeTruthy()
    click('Crop & resize')
    await act(async () => { click('Rotate right') })
    await screen.findByText(at(3, 3))
    expect(screen.queryByRole('button', { name: 'Variation 1' })).toBeNull()
    expect(raster.revoke.mock.calls.map(([url]) => url).slice(4)).toEqual(['blob:v7', 'blob:v8', 'blob:v9', 'blob:v10'])
  })

  it('drops a result whose job is cancelled while it is being measured', async () => {
    const raster = fakeRaster()
    const { histories } = setup({}, undefined, { raster })
    await screen.findByText(at(1, 1))
    const sizing = deferred<{ width: number; height: number }>()
    raster.size.mockReturnValueOnce(sizing.promise)
    click('Crop & resize')
    await act(async () => { click('Upscale ×2') })
    expect(raster.size).toHaveBeenCalledTimes(2)
    expect(button('Rotate left').disabled).toBe(true)
    click('Cancel')
    await act(async () => { sizing.resolve({ width: 128, height: 64 }) })
    expect(screen.getByRole('status').textContent).toBe('Cancelled')
    expect(histories.source(IMAGE_KEY).getSnapshot().versions).toHaveLength(1)
    expect(raster.url).toHaveBeenCalledTimes(1)
  })

  it('drops a result that is still being measured when the editor closes', async () => {
    const raster = fakeRaster()
    const { histories, view } = setup({}, undefined, { raster })
    await screen.findByText(at(1, 1))
    const sizing = deferred<{ width: number; height: number }>()
    raster.size.mockReturnValueOnce(sizing.promise)
    click('Brush')
    await act(async () => { click('Remove background') })
    view.unmount()
    await act(async () => { sizing.resolve({ width: 64, height: 32 }) })
    expect(histories.source(IMAGE_KEY).getSnapshot().versions).toHaveLength(1)
    expect(raster.url).toHaveBeenCalledTimes(1)
  })

  it('keeps its job and previews when the injected raster object is replaced', async () => {
    const pending = deferred<StudioOutcome>()
    let seen: AbortSignal | undefined
    const upscale = vi.fn((_key: StudioJobKey, _image: Blob, signal: AbortSignal) => {
      seen = signal
      return pending.promise
    })
    const { raster, view, props } = setup({ upscale })
    await screen.findByText(at(1, 1))
    await variationsShown()
    view.rerender(<ImageEditor {...props} raster={{ ...raster }} />)
    expect(raster.revoke).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Variation 1' })).toBeTruthy()
    click('Crop & resize')
    click('Upscale ×2')
    view.rerender(<ImageEditor {...props} raster={{ ...raster }} />)
    expect(seen?.aborted).toBe(false)
    view.unmount()
    expect(seen?.aborted).toBe(true)
  })
})
