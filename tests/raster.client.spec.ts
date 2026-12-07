/** Crop-frame, pointer and resize geometry stay in whole image pixels and inside the image. */
import { describe, expect, it } from 'vitest'
import { aspectResize, dragRect, hasPaint, rotatedSize, toImagePoint, validEdge } from '../src/client/raster.ts'

const size = { width: 64, height: 32 }

describe('raster geometry', () => {
  it('maps a pointer to image pixels through the on-screen box and clamps it', () => {
    const box = { left: 100, top: 50, width: 32, height: 16 }
    expect(toImagePoint({ clientX: 110, clientY: 60 }, box, size)).toEqual({ x: 20, y: 20 })
    expect(toImagePoint({ clientX: 500, clientY: -5 }, box, size)).toEqual({ x: 64, y: 0 })
    expect(toImagePoint({ clientX: 10, clientY: 8 }, { left: 0, top: 0, width: 0, height: 0 }, size)).toEqual({ x: 10, y: 8 })
  })

  it('moves the crop frame inside the image without changing its size', () => {
    const frame = { x: 10, y: 5, width: 30, height: 15 }
    expect(dragRect(frame, 'move', { x: 4.4, y: -2.6 }, size)).toEqual({ x: 14, y: 2, width: 30, height: 15 })
    expect(dragRect(frame, 'move', { x: 100, y: -100 }, size)).toEqual({ x: 34, y: 0, width: 30, height: 15 })
  })

  it('drags each edge and corner to whole pixels, stopping at the image border and one pixel short of the opposite edge', () => {
    const whole = { x: 0, y: 0, width: 64, height: 32 }
    expect(dragRect(whole, 'nw', { x: 10.4, y: 5 }, size)).toEqual({ x: 10, y: 5, width: 54, height: 27 })
    expect(dragRect(whole, 'se', { x: -24, y: -12.6 }, size)).toEqual({ x: 0, y: 0, width: 40, height: 19 })
    expect(dragRect(whole, 'n', { x: 9, y: 50 }, size)).toEqual({ x: 0, y: 31, width: 64, height: 1 })
    expect(dragRect(whole, 's', { x: 9, y: -50 }, size)).toEqual({ x: 0, y: 0, width: 64, height: 1 })
    expect(dragRect(whole, 'e', { x: -100, y: 3 }, size)).toEqual({ x: 0, y: 0, width: 1, height: 32 })
    expect(dragRect(whole, 'w', { x: 100, y: 3 }, size)).toEqual({ x: 63, y: 0, width: 1, height: 32 })
    expect(dragRect({ x: 10, y: 5, width: 30, height: 15 }, 'ne', { x: 50, y: -50 }, size)).toEqual({ x: 10, y: 0, width: 54, height: 20 })
    expect(dragRect({ x: 10, y: 5, width: 30, height: 15 }, 'sw', { x: -50, y: 50 }, size)).toEqual({ x: 0, y: 5, width: 40, height: 27 })
  })

  it('swaps the edges for a quarter turn and keeps the aspect ratio on resize', () => {
    expect(rotatedSize(size)).toEqual({ width: 32, height: 64 })
    expect(aspectResize(size, 'width', 32)).toEqual({ width: 32, height: 16 })
    expect(aspectResize(size, 'height', 100)).toEqual({ width: 200, height: 100 })
  })

  it('never lets an aspect-locked edge collapse below one pixel', () => {
    expect(aspectResize({ width: 1000, height: 10 }, 'width', 16)).toEqual({ width: 16, height: 1 })
    expect(aspectResize({ width: 10, height: 1000 }, 'height', 16)).toEqual({ width: 1, height: 16 })
  })

  it('accepts whole edges from 16 to 4096 px only', () => {
    expect([16, 4096, 15, 4097, 20.5, Number.NaN].map(validEdge)).toEqual([true, true, false, false, false, false])
  })

  it('needs at least one painted point before a repaint', () => {
    expect(hasPaint([])).toBe(false)
    expect(hasPaint([{ mode: 'erase', size: 8, points: [{ x: 1, y: 1 }] }])).toBe(false)
    expect(hasPaint([{ mode: 'paint', size: 8, points: [] }])).toBe(false)
    expect(hasPaint([{ mode: 'paint', size: 8, points: [{ x: 1, y: 1 }] }])).toBe(true)
  })
})
