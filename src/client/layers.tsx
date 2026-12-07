/**
 * Pointer layers of the editor stage, laid over the current version at its
 * exact aspect ratio: the brush/eraser mask, the crop frame, and the
 * before/after comparison. Pointer positions are mapped to image pixels, so
 * the mask and the crop apply to the full-resolution version at any
 * on-screen scale.
 */

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import { IconSlideHorizontal } from './icons.tsx'
import { dragRect, toImagePoint } from './raster.ts'
import type { CropGrip, MaskStroke, PixelPoint, PixelRect, PixelSize, RasterOps } from './raster.ts'
import css from './ImageStudio.module.css'

/**
 * The stage box of an image: its exact aspect ratio, as large as the stage
 * (a size container) allows in both directions, so every layer lines up
 * with the picture.
 * @param size - the image size.
 * @returns inline style of the box.
 */
export function stageStyle(size: PixelSize): CSSProperties {
  const ratio = size.width / size.height
  return { aspectRatio: `${size.width} / ${size.height}`, width: `min(100cqw, calc(100cqh * ${ratio}))` }
}

function pointOf(event: ReactPointerEvent, size: PixelSize): PixelPoint {
  return toImagePoint(event, event.currentTarget.getBoundingClientRect(), size)
}

function press(event: ReactPointerEvent): void {
  event.preventDefault()
  event.currentTarget.setPointerCapture(event.pointerId)
}

function percent(value: number, total: number): string {
  return `${(value / total) * 100}%`
}

/**
 * Brush and eraser strokes over the picture. While interactive, a drag
 * becomes one stroke of the current tool and size; otherwise the layer only
 * shows the strokes and lets pointer events through. The overlay repaints
 * through `paint` once the canvas is attached and whenever the strokes
 * change.
 * @param props.size - the image size (the canvas's pixel size).
 * @param props.strokes - committed strokes.
 * @param props.tool - paint or erase for the next drag.
 * @param props.brushSize - line width of the next drag, in image pixels.
 * @param props.onStrokes - receives the strokes after each finished drag.
 * @param props.paint - overlay painter.
 * @param props.label - accessible name.
 * @param props.interactive - whether drags paint; false shows the strokes read-only.
 * @returns the overlay canvas.
 */
export function MaskLayer({ size, strokes, tool, brushSize, onStrokes, paint, label, interactive }: {
  readonly size: PixelSize
  readonly strokes: readonly MaskStroke[]
  readonly tool: MaskStroke['mode']
  readonly brushSize: number
  readonly onStrokes: (strokes: readonly MaskStroke[]) => void
  readonly paint: RasterOps['paint']
  readonly label: string
  readonly interactive: boolean
}) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null)
  const drawing = useRef<MaskStroke | null>(null)
  const [live, setLive] = useState<MaskStroke | null>(null)
  useEffect(() => {
    if (canvas !== null) paint(canvas, live === null ? strokes : [...strokes, live])
  }, [canvas, live, paint, strokes])
  const update = (stroke: MaskStroke | null): void => {
    drawing.current = stroke
    setLive(stroke)
  }
  const finish = (): void => {
    const stroke = drawing.current
    if (stroke === null) return
    update(null)
    onStrokes([...strokes, stroke])
  }
  return (
    <canvas
      ref={setCanvas}
      className={css.layer}
      data-layer="mask"
      data-interactive={interactive}
      width={size.width}
      height={size.height}
      role="img"
      aria-label={label}
      onPointerDown={(event) => {
        if (!interactive) return
        press(event)
        update({ mode: tool, size: brushSize, points: [pointOf(event, size)] })
      }}
      onPointerMove={(event) => {
        const stroke = drawing.current
        if (stroke !== null) update({ ...stroke, points: [...stroke.points, pointOf(event, size)] })
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
    />
  )
}

/** The frame's edge and corner handles, by compass direction. */
const HANDLES: readonly CropGrip[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

const GRIPS: readonly CropGrip[] = ['move', ...HANDLES]

/**
 * Crop frame over the picture, starting as the whole image: drag a handle to
 * move that edge or corner, or drag inside the frame to move it. A press
 * outside the frame does nothing.
 * @param props.size - the image size.
 * @param props.rect - the frame, in whole image pixels.
 * @param props.onRect - receives the frame while dragging.
 * @param props.label - accessible name.
 * @returns the crop layer.
 */
export function CropLayer({ size, rect, onRect, label }: {
  readonly size: PixelSize
  readonly rect: PixelRect
  readonly onRect: (rect: PixelRect) => void
  readonly label: string
}) {
  const drag = useRef<{ readonly grip: CropGrip; readonly from: PixelPoint; readonly start: PixelRect } | null>(null)
  const release = (): void => { drag.current = null }
  return (
    <div
      className={css.layer}
      data-layer="crop"
      role="img"
      aria-label={label}
      onPointerDown={(event) => {
        // Every element of this layer is an HTMLElement; the frame and its handles carry `data-grip`.
        const grip = GRIPS.find(each => each === (event.target as HTMLElement).dataset.grip)
        if (grip === undefined) return
        press(event)
        drag.current = { grip, from: pointOf(event, size), start: rect }
      }}
      onPointerMove={(event) => {
        const active = drag.current
        if (active === null) return
        const at = pointOf(event, size)
        onRect(dragRect(active.start, active.grip, { x: at.x - active.from.x, y: at.y - active.from.y }, size))
      }}
      onPointerUp={release}
      onPointerCancel={release}
    >
      <div
        className={css.cropBox}
        data-grip="move"
        style={{
          left: percent(rect.x, size.width),
          top: percent(rect.y, size.height),
          width: percent(rect.width, size.width),
          height: percent(rect.height, size.height),
        }}
      >
        {HANDLES.map(handle => <span key={handle} className={css.cropHandle} data-grip={handle} />)}
        <span className={css.cropSize}>{`${rect.width} × ${rect.height}`}</span>
      </div>
    </div>
  )
}

/** The comparison maps a pointer to a 0–100 percentage across the picture. */
const PERCENT: PixelSize = { width: 100, height: 100 }

/**
 * Before/after comparison: the earlier version on the left of the divider,
 * the current version on the right, each corner tagged. Pressing or dragging
 * anywhere on the picture moves the divider; a visually hidden range input
 * keeps it reachable by keyboard and screen readers, and its focus outlines
 * the divider handle.
 * @param props.before - URL of the earlier version.
 * @param props.after - URL of the current version.
 * @param props.size - the current version's size.
 * @param props.labels - slider and image names.
 * @returns the comparison stage.
 */
export function CompareSlider({ before, after, size, labels }: {
  readonly before: string
  readonly after: string
  readonly size: PixelSize
  readonly labels: { readonly slider: string; readonly before: string; readonly after: string }
}) {
  const [position, setPosition] = useState(50)
  const dragging = useRef(false)
  const follow = (event: ReactPointerEvent): void => {
    setPosition(toImagePoint(event, event.currentTarget.getBoundingClientRect(), PERCENT).x)
  }
  const release = (): void => { dragging.current = false }
  return (
    <div
      className={css.canvas}
      style={stageStyle(size)}
      data-position={position}
      data-layer="compare"
      onPointerDown={(event) => {
        press(event)
        dragging.current = true
        follow(event)
      }}
      onPointerMove={(event) => {
        if (dragging.current) follow(event)
      }}
      onPointerUp={release}
      onPointerCancel={release}
    >
      <img className={css.picture} src={after} alt={labels.after} />
      <img className={css.picture} src={before} alt={labels.before} style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }} />
      <input
        className={css.compareRange}
        type="range"
        min={0}
        max={100}
        value={position}
        aria-label={labels.slider}
        onChange={(event) => { setPosition(Number(event.target.value)) }}
      />
      <div className={css.divider} style={{ left: `${position}%` }} aria-hidden="true">
        <span className={css.dividerHandle}><IconSlideHorizontal size={14} /></span>
      </div>
      <span className={css.compareTag} data-side="before" aria-hidden="true">{labels.before}</span>
      <span className={css.compareTag} data-side="after" aria-hidden="true">{labels.after}</span>
    </div>
  )
}
