// @vitest-environment jsdom
/**
 * The stage keeps the image's aspect ratio; the mask layer turns presses into
 * strokes and ignores stray pointer events; the crop frame moves and resizes
 * from its handles and ignores presses outside it; the before/after divider
 * follows a press and drag on the picture and the keyboard range.
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CompareSlider, CropLayer, MaskLayer, stageStyle } from '../src/client/layers.tsx'

const capture = Object.getOwnPropertyDescriptor(Element.prototype, 'setPointerCapture')
const captured = vi.fn()

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'setPointerCapture', { configurable: true, writable: true, value: captured })
})

afterEach(() => {
  cleanup()
  captured.mockReset()
  if (capture === undefined) Reflect.deleteProperty(Element.prototype, 'setPointerCapture')
  else Object.defineProperty(Element.prototype, 'setPointerCapture', capture)
})

const SIZE = { width: 64, height: 32 }

function pointer(target: Element, type: string, clientX: number, clientY: number): void {
  act(() => { target.dispatchEvent(new PointerEvent(type, { clientX, clientY, pointerId: 7, bubbles: true })) })
}

describe('stageStyle', () => {
  it('keeps the exact aspect ratio and fits the stage container in both directions', () => {
    expect(stageStyle(SIZE)).toEqual({ aspectRatio: '64 / 32', width: 'min(100cqw, calc(100cqh * 2))' })
  })
})

describe('MaskLayer', () => {
  it('turns a press into a one-point stroke and ignores moves and releases without a press', () => {
    const onStrokes = vi.fn()
    const paint = vi.fn()
    render(<MaskLayer size={SIZE} strokes={[]} tool="paint" brushSize={12} onStrokes={onStrokes} paint={paint} label="Mask layer" interactive />)
    const layer = screen.getByRole('img', { name: 'Mask layer' })
    expect(layer.getAttribute('width')).toBe('64')
    pointer(layer, 'pointermove', 5, 5)
    pointer(layer, 'pointerup', 5, 5)
    expect(onStrokes).not.toHaveBeenCalled()
    pointer(layer, 'pointerdown', 70, -3)
    expect(captured).toHaveBeenCalledWith(7)
    expect(paint).toHaveBeenLastCalledWith(layer, [{ mode: 'paint', size: 12, points: [{ x: 64, y: 0 }] }])
    pointer(layer, 'pointercancel', 70, -3)
    expect(onStrokes).toHaveBeenCalledWith([{ mode: 'paint', size: 12, points: [{ x: 64, y: 0 }] }])
    expect(paint).toHaveBeenLastCalledWith(layer, [])
  })

  it('shows the strokes without taking a stroke while read-only', () => {
    const onStrokes = vi.fn()
    const paint = vi.fn()
    const strokes = [{ mode: 'paint' as const, size: 12, points: [{ x: 4, y: 4 }] }]
    render(<MaskLayer size={SIZE} strokes={strokes} tool="paint" brushSize={12} onStrokes={onStrokes} paint={paint} label="Mask layer" interactive={false} />)
    const layer = screen.getByRole('img', { name: 'Mask layer' })
    expect(layer.getAttribute('data-interactive')).toBe('false')
    expect(paint).toHaveBeenLastCalledWith(layer, strokes)
    pointer(layer, 'pointerdown', 10, 10)
    pointer(layer, 'pointerup', 20, 10)
    expect(captured).not.toHaveBeenCalled()
    expect(onStrokes).not.toHaveBeenCalled()
  })
})

describe('CropLayer', () => {
  it('drags a handle or the frame, ignores presses outside it and moves without a press, and labels the frame size', () => {
    const onRect = vi.fn()
    const whole = { x: 0, y: 0, width: 64, height: 32 }
    const { rerender } = render(<CropLayer size={SIZE} rect={whole} onRect={onRect} label="Crop area" />)
    const layer = screen.getByRole('img', { name: 'Crop area' })
    const handle = (grip: string): Element => layer.querySelector(`[data-grip="${grip}"]`) as Element
    expect(layer.textContent).toBe('64 × 32')
    pointer(layer, 'pointerdown', 5, 5)
    pointer(layer, 'pointermove', 9, 9)
    expect(onRect).not.toHaveBeenCalled()
    expect(captured).not.toHaveBeenCalled()
    pointer(handle('nw'), 'pointerdown', 0, 0)
    expect(captured).toHaveBeenCalledWith(7)
    pointer(handle('nw'), 'pointermove', 10, 5)
    expect(onRect).toHaveBeenLastCalledWith({ x: 10, y: 5, width: 54, height: 27 })
    pointer(handle('nw'), 'pointerup', 10, 5)
    pointer(layer, 'pointermove', 20, 20)
    expect(onRect).toHaveBeenCalledTimes(1)
    const frame = { x: 10, y: 5, width: 30, height: 15 }
    rerender(<CropLayer size={SIZE} rect={frame} onRect={onRect} label="Crop area" />)
    const box = handle('move') as HTMLElement
    expect([box.style.left, box.style.top, box.style.width, box.style.height]).toEqual(['15.625%', '15.625%', '46.875%', '46.875%'])
    pointer(box, 'pointerdown', 20, 10)
    pointer(box, 'pointermove', 24, 12)
    pointer(box, 'pointercancel', 24, 12)
    expect(onRect).toHaveBeenLastCalledWith({ x: 14, y: 7, width: 30, height: 15 })
  })
})

describe('CompareSlider', () => {
  it('moves the divider with a press and drag anywhere on the picture, and only while pressed', () => {
    render(<CompareSlider before="blob:before" after="blob:after" size={SIZE} labels={{ slider: 'Before and after', before: 'Before', after: 'After' }} />)
    const slider = screen.getByLabelText<HTMLInputElement>('Before and after')
    const stage = slider.closest('[data-position]') as HTMLElement
    expect([stage.dataset.position, slider.value]).toEqual(['50', '50'])
    pointer(stage, 'pointerdown', 30, 5)
    expect(captured).toHaveBeenCalledWith(7)
    expect(stage.dataset.position).toBe('30')
    pointer(stage, 'pointermove', 70, 5)
    expect(stage.dataset.position).toBe('70')
    expect(screen.getByRole('img', { name: 'Before' }).style.clipPath).toBe('inset(0 30% 0 0)')
    pointer(stage, 'pointerup', 70, 5)
    pointer(stage, 'pointermove', 10, 5)
    pointer(stage, 'pointercancel', 10, 5)
    expect(stage.dataset.position).toBe('70')
  })
})
