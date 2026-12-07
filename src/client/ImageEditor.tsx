/**
 * The image editor modal (spec §5.6). A vertical icon rail on the left picks
 * the mode and holds undo and redo:
 * - Describe: the editor's only text box. Apply edits the whole image by
 *   instruction, or repaints only the painted area when one exists;
 *   Variations ×4 makes variations of the whole image, with the text as an
 *   optional prompt.
 * - Brush: a horizontal toolbar beside the rail with paint and erase, five
 *   brush sizes, Remove background and Clear; the Describe panel stays
 *   below the stage, and the painted area (white = repaint) scopes its Apply.
 * - Crop & resize: crop, rotate and resize, done locally on a canvas, and
 *   Upscale ×2.
 * - Before / after: a slider comparing the shown version with its parent.
 * The queue line comes from `imageStudio.jobs` ("Waiting for GPU…",
 * "Generating 3 of 4") and sits on the stage with Cancel. Versions form a
 * tree: a change made from an earlier version starts a branch, the version
 * tree under the stage shows any version on click, and its Delete button
 * deletes the shown version (the history keeps at most its limit and drops
 * the oldest beyond it). "Send to chat" attaches the shown version to the
 * composer. Model work runs the same Host
 * operations as the image tools.
 *
 * Failures show dictionary text: a {@link RasterError} its code's text, a
 * Remote failure the port's readable message, and any other rejection a
 * generic line. Closing the editor aborts its running job and revokes the
 * variation previews; the versions stay in the plugin's history.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Button, IconChevronRightOutlineRegular, IconCompareSplitOutlineRegular, IconSendOutlineRegular, IconSparkleRegular,
  IconTrashOutlineRegular, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { StudioJobKey } from '../types.ts'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { BrushToolbar, CropPanel, DescribePanel, INITIAL_BRUSH_SIZE } from './editor-panels.tsx'
import type { StudioFaceProps } from './face.ts'
import { canDelete, canRedo, canUndo, shownVersion } from './history.ts'
import type { EditHistoryState, EditVersion } from './history.ts'
import { IconBrush, IconCrop, IconRedo, IconUndo } from './icons.tsx'
import { CompareSlider, CropLayer, MaskLayer, stageStyle } from './layers.tsx'
import type { LocalImageStudioKey } from './locales.ts'
import type { StudioOutcome } from './port.ts'
import { jobFor, progressText } from './progress.ts'
import { aspectResize, hasPaint, RasterError, rasterErrorKey, validEdge } from './raster.ts'
import type { MaskStroke, PixelRect, PixelSize, RasterOps, RotateDirection } from './raster.ts'
import { editedName } from './send-to-chat.ts'
import { VersionTree } from './version-tree.tsx'
import css from './ImageStudio.module.css'

/** Full props of the editor: the studio face, the translator, and the image it opened on. */
export type ImageEditorProps = StudioFaceProps & PropsLocale<'localImageStudio'> & {
  /** History key: the source image's attachment id. */
  readonly imageKey: string
  /** Display name of the source image. */
  readonly name: string
  /** Session-authorized URL of the source image. */
  readonly sourceUrl: string
  /** Close the modal. */
  readonly onClose: () => void
}

type Mode = 'instruction' | 'brush' | 'crop' | 'compare'

const MODES: readonly Mode[] = ['instruction', 'brush', 'crop', 'compare']

const MODE_LABELS = {
  instruction: 'mode.instruction',
  brush: 'mode.brush',
  crop: 'mode.crop',
  compare: 'mode.compare',
} as const satisfies Record<Mode, LocalImageStudioKey>

const RAIL_ICON = 18

const MODE_ICONS = {
  instruction: <IconSparkleRegular size={RAIL_ICON} />,
  brush: <IconBrush size={RAIL_ICON} />,
  crop: <IconCrop size={RAIL_ICON} />,
  compare: <IconCompareSplitOutlineRegular size={RAIL_ICON} />,
} as const satisfies Record<Mode, ReactNode>

/** The spec's "Variations ×4"; the Host caps the count at its `maxVariations`. */
const VARIATION_COUNT = 4

const EMPTY: EditHistoryState = { versions: [], shown: null, forward: new Map(), made: 0, limit: 0 }

const NO_STROKES: readonly MaskStroke[] = []

/** Work in flight: a local canvas transform, or a Remote job that the queue line follows and Cancel aborts. */
type Work =
  | { readonly kind: 'local' }
  | { readonly kind: 'remote'; readonly key: StudioJobKey; readonly controller: AbortController }

/** Where a successful Remote result goes: a new version, or previews to pick one from. */
type Landing = { readonly kind: 'version'; readonly label: string } | { readonly kind: 'pick' }

/** One variation preview; the editor owns `url` until the preview is dropped. */
interface Candidate {
  readonly png: Blob
  readonly url: string
}

interface Notice {
  readonly kind: 'error' | 'note'
  readonly text: string
}

const NOTICE_ROLES = { error: 'alert', note: 'status' } as const satisfies Record<Notice['kind'], string>
const NOTICE_CLASSES = { error: 'error', note: 'status' } as const satisfies Record<Notice['kind'], string>

/** Drafts of the shown version (mask strokes, crop selection, resize edges); the editor drops them when it changes the version. */
interface VersionDraft {
  readonly strokes: readonly MaskStroke[]
  readonly crop: PixelRect | null
  readonly width: string
  readonly height: string
}

type DraftPatch = Partial<VersionDraft>

/** A rail button's pressed, disabled and painted-area marks. */
interface RailState {
  readonly pressed?: boolean
  readonly disabled?: boolean
  readonly marked?: boolean
}

type RemoteAction = (key: StudioJobKey, image: Blob, signal: AbortSignal) => Promise<StudioOutcome>

function freshDraft(version: EditVersion): VersionDraft {
  return { strokes: [], crop: null, width: String(version.width), height: String(version.height) }
}

function branchCount(state: EditHistoryState): number {
  return state.versions.filter(each => !state.versions.some(version => version.parent === each.number)).length
}

/**
 * Render the editor modal for one image. It seeds the image's history from
 * `sourceUrl` when the history is empty; a load that finishes after the
 * editor closed still seeds it.
 * @param props - studio face, translator, and the source image.
 * @returns the modal.
 */
export function ImageEditor(props: ImageEditorProps) {
  const {
    imageKey, name, sourceUrl, onClose, t, studio, raster, history, sendToChat, newJobKey, useEditHistory, useStudioJobs,
  } = props
  const state = useEditHistory(imageKey) ?? EMPTY
  const current: EditVersion | undefined = shownVersion(state)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>('instruction')
  const [treeOpen, setTreeOpen] = useState(true)
  const [instruction, setInstruction] = useState('')
  const [tool, setTool] = useState<MaskStroke['mode']>('paint')
  const [brushSize, setBrushSize] = useState<number>(INITIAL_BRUSH_SIZE)
  const [keepAspect, setKeepAspect] = useState(true)
  const [stored, setStored] = useState<VersionDraft | null>(null)
  const [work, setWork] = useState<Work | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [candidates, setCandidates] = useState<readonly Candidate[]>([])
  const liveWork = useRef<Work | null>(null)
  const liveCandidates = useRef<readonly Candidate[]>([])
  const paintMask = useCallback<RasterOps['paint']>((canvas, strokes) => { raster.paint(canvas, strokes) }, [raster])
  const progress = useStudioJobs(frame => (work?.kind === 'remote' ? progressText(jobFor(frame, work.key), t) : null))

  const empty = state.versions.length === 0
  useEffect(() => {
    if (!empty) return
    const mounted = { open: true }
    void (async () => {
      try {
        const png = await raster.load(sourceUrl)
        const size = await raster.size(png)
        history.start(imageKey, { png, width: size.width, height: size.height, label: t('version.original') })
      } catch (error) {
        if (mounted.open) setLoadError(t(error instanceof RasterError ? rasterErrorKey(error.code) : 'editor.loadFailed'))
      }
    })()
    return () => { mounted.open = false }
  }, [empty, history, imageKey, raster, sourceUrl, t])

  const liveRaster = useRef(raster)
  useEffect(() => { liveRaster.current = raster }, [raster])
  useEffect(() => () => {
    const running = liveWork.current
    if (running?.kind === 'remote') running.controller.abort()
    for (const candidate of liveCandidates.current) liveRaster.current.revoke(candidate.url)
    liveCandidates.current = []
  }, [])

  const ready = work === null
  const strokes = stored?.strokes ?? NO_STROKES
  const painted = hasPaint(strokes)
  /** @param error - a rejection, or null for a result without an image. */
  const failure = (error: unknown): Notice => ({
    kind: 'error',
    text: t(error instanceof RasterError ? rasterErrorKey(error.code) : 'editor.workFailed'),
  })

  const begin = (next: Work): void => {
    liveWork.current = next
    setWork(next)
    setNotice(null)
  }
  const end = (): void => {
    liveWork.current = null
    setWork(null)
  }

  const showCandidates = (next: readonly Candidate[]): void => {
    for (const candidate of liveCandidates.current) raster.revoke(candidate.url)
    liveCandidates.current = next
    setCandidates(next)
  }

  /** Drafts and variation previews belong to the shown version; both go whenever the editor changes it. */
  const leaveVersion = (): void => {
    setStored(null)
    showCandidates([])
  }

  const commit = (png: Blob, size: PixelSize, label: string): void => {
    history.push(imageKey, { png, width: size.width, height: size.height, label })
    leaveVersion()
  }

  const walk = (step: 'undo' | 'redo'): void => {
    leaveVersion()
    history[step](imageKey)
  }

  const select = (number: number): void => {
    if (number === state.shown) return
    leaveVersion()
    history.select(imageKey, number)
  }

  const remove = (number: number): void => {
    leaveVersion()
    history.remove(imageKey, number)
  }

  const runLocal = async (produce: () => Promise<Blob>, label: string): Promise<void> => {
    begin({ kind: 'local' })
    try {
      const png = await produce()
      commit(png, await raster.size(png), label)
    } catch (error) {
      setNotice(failure(error))
    } finally {
      end()
    }
  }

  const land = async (outcome: StudioOutcome, landing: Landing, signal: AbortSignal, cancelled: Notice): Promise<Notice | null> => {
    if (!outcome.ok) return { kind: 'error', text: t('status.failed', { message: outcome.message }) }
    switch (landing.kind) {
      case 'version': {
        const [first] = outcome.images
        if (first === undefined) return failure(null)
        const size = await raster.size(first)
        if (signal.aborted) return cancelled
        commit(first, size, landing.label)
        break
      }
      case 'pick':
        showCandidates(outcome.images.map(png => ({ png, url: raster.url(png) })))
        break
      /* v8 ignore next 2 -- closed union: Landing is exhausted above */
      default:
        return assertNever(landing, 'editor result landing')
    }
    return outcome.note === '' ? null : { kind: 'note', text: outcome.note }
  }

  const runRemote = async (version: EditVersion, action: RemoteAction, landing: Landing): Promise<void> => {
    const job: Work = { kind: 'remote', key: newJobKey(), controller: new AbortController() }
    const cancelled: Notice = { kind: 'note', text: t('status.cancelled') }
    begin(job)
    showCandidates([])
    try {
      const outcome = await action(job.key, version.png, job.controller.signal)
      setNotice(job.controller.signal.aborted ? cancelled : await land(outcome, landing, job.controller.signal, cancelled))
    } catch (error) {
      setNotice(job.controller.signal.aborted ? cancelled : failure(error))
    } finally {
      end()
    }
  }

  const pick = (candidate: Candidate, index: number): void => {
    void runLocal(() => Promise.resolve(candidate.png), t('version.variation', { index }))
  }

  const send = (version: EditVersion): void => {
    if (sendToChat(version.png, editedName(name))) onClose()
    else setNotice({ kind: 'error', text: t('status.sendFailed') })
  }

  const choose = (next: Mode): void => {
    setMode(next === 'brush' && mode === 'brush' ? 'instruction' : next)
  }

  const workbench = (version: EditVersion): ReactNode => {
    const draft = stored ?? freshDraft(version)
    const patch = (next: DraftPatch): void => { setStored({ ...draft, ...next }) }
    const size: PixelSize = { width: version.width, height: version.height }
    const parent = state.versions.find(each => each.number === version.parent) ?? version
    const changeEdge = (edge: 'width' | 'height', text: string): void => {
      const value = Number(text)
      if (!keepAspect || !(value > 0)) {
        patch(edge === 'width' ? { width: text } : { height: text })
        return
      }
      const next = aspectResize(size, edge, value)
      patch(edge === 'width' ? { width: text, height: String(next.height) } : { width: String(next.width), height: text })
    }
    const rotate = (direction: RotateDirection) => (): void => {
      void runLocal(() => raster.rotate(version.png, direction), t('version.rotate'))
    }
    const remote = (action: RemoteAction, landing: Landing) => (): void => { void runRemote(version, action, landing) }
    const text = instruction.trim()
    const rect: PixelRect = draft.crop ?? { x: 0, y: 0, width: size.width, height: size.height }
    const cropped = rect.x !== 0 || rect.y !== 0 || rect.width !== size.width || rect.height !== size.height
    const target: PixelSize = { width: Number(draft.width), height: Number(draft.height) }
    const resizable = validEdge(target.width) && validEdge(target.height)
      && (target.width !== size.width || target.height !== size.height)
    const apply = painted
      ? remote(
        async (key, image, signal) => studio.inpaint(key, image, await raster.mask(draft.strokes, size), text, signal),
        { kind: 'version', label: t('version.inpaint', { text }) },
      )
      : remote((key, image, signal) => studio.edit(key, image, text, signal), { kind: 'version', label: t('version.edit', { text }) })
    const variations = remote(
      (key, image, signal) => studio.variations(key, image, VARIATION_COUNT, text === '' ? null : text, signal),
      { kind: 'pick' },
    )
    const clearMask = (): void => { patch({ strokes: [] }) }
    const showMask = mode === 'brush' || (mode === 'instruction' && draft.strokes.length > 0)
    return (
      <>
        {mode === 'brush' && (
          <BrushToolbar
            t={t}
            tool={tool}
            onTool={setTool}
            brushSize={brushSize}
            onBrushSize={setBrushSize}
            onRemoveBackground={ready ? remote((key, image, signal) => studio.removeBackground(key, image, signal), { kind: 'version', label: t('version.removeBackground') }) : undefined}
            onClear={draft.strokes.length > 0 ? clearMask : undefined}
          />
        )}
        <div className={css.stage}>
          {mode === 'compare'
            ? (
              <CompareSlider
                before={parent.url}
                after={version.url}
                size={size}
                labels={{ slider: t('compare.slider'), before: t('compare.before'), after: t('compare.after') }}
              />
            )
            : (
              <div className={css.canvas} style={stageStyle(size)}>
                <img className={css.picture} src={version.url} alt={t('editor.picture')} />
                {showMask && (
                  <MaskLayer
                    size={size}
                    strokes={draft.strokes}
                    tool={tool}
                    brushSize={brushSize}
                    onStrokes={(next) => { patch({ strokes: next }) }}
                    paint={paintMask}
                    label={t('brush.layer')}
                    interactive={mode === 'brush'}
                  />
                )}
                {mode === 'crop' && <CropLayer size={size} rect={rect} onRect={(next) => { patch({ crop: next }) }} label={t('crop.layer')} />}
              </div>
            )}
          {work?.kind === 'remote' && (
            <div className={css.job}>
              <span role="status">{progress ?? t('progress.starting')}</span>
              <button type="button" className={css.jobCancel} onClick={() => { work.controller.abort() }}>{t('actions.cancel')}</button>
            </div>
          )}
        </div>
        <div className={css.controls}>
          {(mode === 'instruction' || mode === 'brush') && (
            <DescribePanel
              t={t}
              value={instruction}
              onChange={setInstruction}
              area={painted}
              onClearArea={clearMask}
              onApply={ready && text !== '' ? apply : undefined}
              onVariations={ready && !painted ? variations : undefined}
            />
          )}
          {mode === 'crop' && (
            <CropPanel
              t={t}
              onCrop={ready && cropped ? () => { void runLocal(() => raster.crop(version.png, rect), t('version.crop')) } : undefined}
              onRotateLeft={ready ? rotate('left') : undefined}
              onRotateRight={ready ? rotate('right') : undefined}
              width={draft.width}
              height={draft.height}
              onEdge={changeEdge}
              keepAspect={keepAspect}
              onKeepAspect={setKeepAspect}
              onResize={ready && resizable ? () => { void runLocal(() => raster.resize(version.png, target), t('version.resize', { width: target.width, height: target.height })) } : undefined}
              onUpscale={ready ? remote((key, image, signal) => studio.upscale(key, image, signal), { kind: 'version', label: t('version.upscale') }) : undefined}
            />
          )}
        </div>
      </>
    )
  }

  const branches = branchCount(state)
  const footer = (
    <div className={css.footer}>
      <div className={css.row}>
        {current !== undefined && (
          <span className={css.position}>{t('history.position', { number: current.number, total: state.versions.length, limit: state.limit })}</span>
        )}
        {branches > 1 && <span className={css.position}>{t('history.branches', { count: branches })}</span>}
      </div>
      {current !== undefined && (
        <Button size="sm" variant="primary" icon={<IconSendOutlineRegular />} disabled={!ready} onClick={() => { send(current) }}>{t('send.action')}</Button>
      )}
    </div>
  )

  const railButton = (label: string, icon: ReactNode, onClick: () => void, extra: RailState = {}) => (
    <Tooltip key={label} label={label} side="right" portal>
      <button
        type="button"
        className={css.railButton}
        aria-label={label}
        aria-pressed={extra.pressed}
        disabled={extra.disabled}
        onClick={onClick}
      >
        {icon}
        {extra.marked === true && <span className={css.railMark} aria-hidden="true" />}
      </button>
    </Tooltip>
  )

  return (
    <Modal
      open
      onClose={onClose}
      title={t('editor.title')}
      closeLabel={t('editor.close')}
      className={css.dialog as string}
      contentClassName={css.dialogContent as string}
      footer={footer}
    >
      <div className={css.editor}>
        <div className={css.rail} role="toolbar" aria-orientation="vertical" aria-label={t('mode.label')}>
          {MODES.map(each => railButton(t(MODE_LABELS[each]), MODE_ICONS[each], () => { choose(each) }, { pressed: mode === each, marked: each === 'brush' && painted }))}
          <span className={css.railGap} />
          {railButton(t('history.undo'), <IconUndo size={RAIL_ICON} />, () => { walk('undo') }, { disabled: !ready || !canUndo(state) })}
          {railButton(t('history.redo'), <IconRedo size={RAIL_ICON} />, () => { walk('redo') }, { disabled: !ready || !canRedo(state) })}
        </div>
        <div className={css.main}>
          {current === undefined
            ? <div className={css.stage}><p className={css.muted}>{loadError ?? t('editor.loading')}</p></div>
            : workbench(current)}
          {candidates.length > 0 && (
            <div className={css.row} role="group" aria-label={t('variations.pick')}>
              <span className={css.muted}>{t('variations.pick')}</span>
              {candidates.map((candidate, index) => (
                <button
                  key={candidate.url}
                  type="button"
                  className={css.candidate}
                  disabled={!ready}
                  aria-label={t('variations.option', { index: index + 1 })}
                  onClick={() => { pick(candidate, index + 1) }}
                >
                  <img src={candidate.url} alt="" />
                </button>
              ))}
              <Button size="sm" variant="ghost" disabled={!ready} onClick={() => { showCandidates([]) }}>{t('variations.discard')}</Button>
            </div>
          )}
          {notice !== null && <p role={NOTICE_ROLES[notice.kind]} className={css[NOTICE_CLASSES[notice.kind]]}>{notice.text}</p>}
          {current !== undefined && state.versions.length > 1 && (
            <div className={css.versions}>
              <div className={css.row}>
                <button
                  type="button"
                  className={css.versionsToggle}
                  aria-expanded={treeOpen}
                  aria-label={t(treeOpen ? 'history.collapse' : 'history.expand')}
                  onClick={() => { setTreeOpen(!treeOpen) }}
                >
                  <IconChevronRightOutlineRegular size={12} />
                  <span className={css.versionsTitle}>{t('history.label')}</span>
                </button>
                {state.versions.length >= state.limit && <span className={css.muted}>{t('history.full', { limit: state.limit })}</span>}
                <Button
                  className={css.versionsDelete}
                  size="sm"
                  variant="ghost"
                  icon={<IconTrashOutlineRegular />}
                  disabled={!ready || !canDelete(state, current.number)}
                  onClick={() => { remove(current.number) }}
                >
                  {t('history.delete', { number: current.number })}
                </Button>
              </div>
              {treeOpen && (
                <VersionTree
                  versions={state.versions}
                  shown={current.number}
                  onSelect={ready ? select : undefined}
                  label={t('history.label')}
                  name={version => t('history.version', { number: version.number, label: version.label })}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}
