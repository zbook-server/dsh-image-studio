/**
 * Tool controls of the editor: the Describe panel (the editor's only text
 * box, with Apply and Variations), the horizontal Brush toolbar, and the
 * crop, rotate, resize and upscale panel. The controls hold no state; every
 * action callback is absent while its action is unavailable, and the control
 * disables that button.
 */

import { Button, IconCloseOutlineRegular, IconLinkOutlineRegular, IconRefreshOutlineRegular, IconSparkleRegular, IconTrashOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconBrush, IconErase, IconRemoveBackground, IconUpscale, IconVariations } from './icons.tsx'
import type {} from './locales.ts'
import { MAX_EDGE, MIN_EDGE } from './raster.ts'
import type { MaskStroke } from './raster.ts'
import css from './ImageStudio.module.css'

/** The Brush toolbar's five brush widths in image pixels, smallest first. */
export const BRUSH_SIZES = [12, 24, 48, 96, 192] as const

/** Brush width of a freshly opened editor. */
export const INITIAL_BRUSH_SIZE: (typeof BRUSH_SIZES)[number] = 48

/** On-screen dot diameter, in CSS pixels, of each entry of {@link BRUSH_SIZES}. */
const DOTS = [4, 6, 9, 13, 18] as const

type Translate = TranslateNS<'localImageStudio'>

/**
 * The Describe panel. Without a painted area the instruction edits the whole
 * image; with one, a "Painted area only" chip shows above the text box,
 * Apply repaints only that area, and Variations is unavailable.
 * @param props.t - `localImageStudio` translator.
 * @param props.value - the instruction draft.
 * @param props.onChange - receives the edited draft.
 * @param props.area - whether an area is painted.
 * @param props.onClearArea - drops the painted area so the next edit covers the whole image.
 * @param props.onApply - runs the edit or the repaint; absent while it cannot run.
 * @param props.onVariations - makes variations of the whole image; absent while they cannot run.
 * @returns the panel.
 */
export function DescribePanel({ t, value, onChange, area, onClearArea, onApply, onVariations }: {
  readonly t: Translate
  readonly value: string
  readonly onChange: (value: string) => void
  readonly area: boolean
  readonly onClearArea: () => void
  readonly onApply: (() => void) | undefined
  readonly onVariations: (() => void) | undefined
}) {
  return (
    <div className={css.panel}>
      {area && (
        <div className={css.scope}>
          <span className={css.chip}>
            <IconBrush size={14} />
            {t('scope.area')}
            <button type="button" className={css.chipClear} aria-label={t('scope.clear')} onClick={onClearArea}>
              <IconCloseOutlineRegular size={10} />
            </button>
          </span>
          <span className={css.muted}>{t('scope.areaHint')}</span>
        </div>
      )}
      <div className={css.compose}>
        <textarea
          className={css.text}
          rows={3}
          aria-label={t('instruction.label')}
          value={value}
          placeholder={t('instruction.placeholder')}
          onChange={(event) => { onChange(event.target.value) }}
        />
        <div className={css.composeActions}>
          <Button
            className={css.composeButton}
            size="sm"
            variant="primary"
            icon={<IconSparkleRegular />}
            disabled={onApply === undefined}
            onClick={onApply}
          >
            {t(area ? 'instruction.applyArea' : 'instruction.apply')}
          </Button>
          <Button
            className={css.composeButton}
            size="sm"
            variant="outline"
            icon={<IconVariations />}
            disabled={onVariations === undefined}
            onClick={onVariations}
          >
            {t('actions.variations')}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * The Brush toolbar, shown beside the Brush button while Brush mode is on.
 * @param props.t - `localImageStudio` translator.
 * @param props.tool - the tool of the next drag.
 * @param props.onTool - selects a tool.
 * @param props.brushSize - line width of the next drag, one of {@link BRUSH_SIZES}.
 * @param props.onBrushSize - receives a new width.
 * @param props.onRemoveBackground - cuts the subject out; absent while busy.
 * @param props.onClear - drops every stroke; absent when there is none.
 * @returns the toolbar.
 */
export function BrushToolbar({ t, tool, onTool, brushSize, onBrushSize, onRemoveBackground, onClear }: {
  readonly t: Translate
  readonly tool: MaskStroke['mode']
  readonly onTool: (tool: MaskStroke['mode']) => void
  readonly brushSize: number
  readonly onBrushSize: (size: number) => void
  readonly onRemoveBackground: (() => void) | undefined
  readonly onClear: (() => void) | undefined
}) {
  return (
    <div className={css.toolbar} role="toolbar" aria-label={t('brush.toolbar')}>
      <Button size="sm" variant="ghost" className={css.pressable} icon={<IconBrush />} aria-pressed={tool === 'paint'} onClick={() => { onTool('paint') }}>
        <span className={css.toolbarText}>{t('brush.paint')}</span>
      </Button>
      <Button size="sm" variant="ghost" className={css.pressable} icon={<IconErase />} aria-pressed={tool === 'erase'} onClick={() => { onTool('erase') }}>
        <span className={css.toolbarText}>{t('brush.erase')}</span>
      </Button>
      <span className={css.separator} aria-hidden="true" />
      <div className={css.sizes} role="radiogroup" aria-label={t('brush.size')}>
        {BRUSH_SIZES.map((size, index) => (
          <button
            key={size}
            type="button"
            role="radio"
            className={css.size}
            aria-checked={brushSize === size}
            aria-label={t('brush.sizeValue', { size })}
            onClick={() => { onBrushSize(size) }}
          >
            <span className={css.sizeDot} style={{ width: DOTS[index], height: DOTS[index] }} />
          </button>
        ))}
      </div>
      <span className={css.separator} aria-hidden="true" />
      <Button size="sm" variant="ghost" icon={<IconRemoveBackground />} disabled={onRemoveBackground === undefined} onClick={onRemoveBackground}>
        <span className={css.toolbarText}>{t('actions.removeBackground')}</span>
      </Button>
      <Tooltip label={t('brush.clear')} side="bottom" portal>
        <Button size="sm" variant="ghost" icon={<IconTrashOutlineRegular />} aria-label={t('brush.clear')} disabled={onClear === undefined} onClick={onClear} />
      </Tooltip>
    </div>
  )
}

/**
 * Crop, quarter-turn, resize and upscale controls; the crop frame itself is on the stage.
 * @param props.t - `localImageStudio` translator.
 * @param props.onCrop - crops to the frame; absent while the frame covers the whole image or while busy.
 * @param props.onRotateLeft - turns the image a quarter to the left; absent while busy.
 * @param props.onRotateRight - turns the image a quarter to the right; absent while busy.
 * @param props.width - the width draft.
 * @param props.height - the height draft.
 * @param props.onEdge - receives one typed edge.
 * @param props.keepAspect - whether typing one edge updates the other.
 * @param props.onKeepAspect - receives the aspect lock.
 * @param props.onResize - resizes to the drafts; absent while they are invalid or unchanged, or while busy.
 * @param props.onUpscale - doubles the image with the upscaler; absent while busy.
 * @returns the panel.
 */
export function CropPanel({
  t, onCrop, onRotateLeft, onRotateRight, width, height, onEdge, keepAspect, onKeepAspect, onResize, onUpscale,
}: {
  readonly t: Translate
  readonly onCrop: (() => void) | undefined
  readonly onRotateLeft: (() => void) | undefined
  readonly onRotateRight: (() => void) | undefined
  readonly width: string
  readonly height: string
  readonly onEdge: (edge: 'width' | 'height', text: string) => void
  readonly keepAspect: boolean
  readonly onKeepAspect: (keep: boolean) => void
  readonly onResize: (() => void) | undefined
  readonly onUpscale: (() => void) | undefined
}) {
  return (
    <div className={css.panel}>
      <div className={css.row}>
        <Tooltip label={t('crop.rotateLeft')} side="bottom" portal>
          <Button
            size="sm"
            variant="ghost"
            icon={<IconRefreshOutlineRegular className={css.mirror} />}
            aria-label={t('crop.rotateLeft')}
            disabled={onRotateLeft === undefined}
            onClick={onRotateLeft}
          />
        </Tooltip>
        <Tooltip label={t('crop.rotateRight')} side="bottom" portal>
          <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular />} aria-label={t('crop.rotateRight')} disabled={onRotateRight === undefined} onClick={onRotateRight} />
        </Tooltip>
        <Button size="sm" variant="primary" disabled={onCrop === undefined} onClick={onCrop}>{t('crop.apply')}</Button>
        <span className={css.separator} aria-hidden="true" />
        <input
          className={css.number}
          type="number"
          min={MIN_EDGE}
          max={MAX_EDGE}
          aria-label={t('resize.width')}
          value={width}
          onChange={(event) => { onEdge('width', event.target.value) }}
        />
        <Tooltip label={t('resize.keepAspect')} side="bottom" portal>
          <Button
            size="sm"
            variant="ghost"
            className={css.pressable}
            icon={<IconLinkOutlineRegular />}
            aria-label={t('resize.keepAspect')}
            aria-pressed={keepAspect}
            onClick={() => { onKeepAspect(!keepAspect) }}
          />
        </Tooltip>
        <input
          className={css.number}
          type="number"
          min={MIN_EDGE}
          max={MAX_EDGE}
          aria-label={t('resize.height')}
          value={height}
          onChange={(event) => { onEdge('height', event.target.value) }}
        />
        <Button size="sm" variant="outline" disabled={onResize === undefined} onClick={onResize}>{t('resize.apply')}</Button>
        <span className={css.separator} aria-hidden="true" />
        <Button size="sm" variant="outline" icon={<IconUpscale />} disabled={onUpscale === undefined} onClick={onUpscale}>{t('actions.upscale')}</Button>
      </div>
    </div>
  )
}
