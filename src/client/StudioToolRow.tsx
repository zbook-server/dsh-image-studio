/**
 * Card of the image tools (Task 13). It shows:
 * - the call title
 * - while the call runs, the GPU queue line ("Waiting for GPU…",
 *   "Generating 3 of 4", from `imageStudio.jobs`, keyed by the tool call id)
 * - once settled, the result images with an Edit button each, and the note
 *   from the persisted `tool/result` meta; for `image_describe`, the
 *   description text instead of images; or the failure text
 * Claiming a tool's key replaces the generic row for every phase of that
 * tool, so each phase renders here. A tool name outside {@link TOOL_TITLES}
 * keeps its wire name as the title.
 */

import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ImageToolName } from '../types.ts'
import type { ContentBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import { EditableImages } from './EditableImages.tsx'
import type { StudioFaceProps } from './face.ts'
import type { LocalImageStudioKey } from './locales.ts'
import { jobFor, progressText } from './progress.ts'
import css from './ImageStudio.module.css'

/** Card title per image tool; its keys are the `tool.call.toolview` keys the plugin claims. */
export const TOOL_TITLES = {
  image_generate: 'tool.image_generate',
  image_edit: 'tool.image_edit',
  image_inpaint: 'tool.image_inpaint',
  image_variations: 'tool.image_variations',
  image_upscale: 'tool.image_upscale',
  image_remove_background: 'tool.image_remove_background',
  image_describe: 'tool.image_describe',
  image_transform: 'tool.image_transform',
} as const satisfies { [name in ImageToolName]: LocalImageStudioKey }

/** Full props of the card. */
export type StudioToolRowProps = ToolCallViewProps & StudioFaceProps & PropsLocale<'localImageStudio'>

/** Longest prompt, instruction or question shown in the card title. */
const DETAIL_CHARS = 80

/** Longest part of a description shown in the card; the whole text stays in the chat's tool result. */
const RESULT_TEXT_CHARS = 600

function isImageTool(name: string): name is ImageToolName {
  return Object.hasOwn(TOOL_TITLES, name)
}

/**
 * The title detail of a call: its `instruction`, else its `prompt`, else its `question`.
 * @param argsRaw - the call's raw JSON arguments.
 * @returns the trimmed text, clipped to 80 characters, or '' when there is none.
 */
export function callDetail(argsRaw: string | undefined): string {
  if (argsRaw === undefined || argsRaw === '') return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(argsRaw)
  } catch (_error) {
    // Arguments that are not JSON carry no title detail; the card keeps the bare tool title.
    return ''
  }
  if (typeof parsed !== 'object' || parsed === null) return ''
  for (const field of ['instruction', 'prompt', 'question']) {
    const value: unknown = Reflect.get(parsed, field)
    if (typeof value === 'string' && value.trim() !== '') {
      const text = value.trim()
      return text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS - 1)}…` : text
    }
  }
  return ''
}

/** The text parts of a result, one per line. */
function textOf(content: readonly ContentBlock[]): string {
  return content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n')
}

/** `text` cut to {@link RESULT_TEXT_CHARS} characters with a trailing ellipsis. */
function clip(text: string): string {
  return text.length > RESULT_TEXT_CHARS ? `${text.slice(0, RESULT_TEXT_CHARS - 1)}…` : text
}

function noteOf(meta: unknown): string {
  if (typeof meta !== 'object' || meta === null) return ''
  const note: unknown = Reflect.get(meta, 'note')
  return typeof note === 'string' ? note : ''
}

/**
 * Render one image tool call.
 * @param props - tool call phase, studio face and translator.
 * @returns the card.
 */
export function StudioToolRow(props: StudioToolRowProps) {
  const { t, toolName, callId, useStudioJobs } = props
  const progress = useStudioJobs(frame => progressText(jobFor(frame, callId), t))
  let argsRaw: string | undefined
  if (props.phase === 'start') argsRaw = props.block.argsRaw
  else if (props.phase === 'result') argsRaw = props.block.call?.argsRaw
  const tool = isImageTool(toolName) ? t(TOOL_TITLES[toolName]) : toolName
  const detail = callDetail(argsRaw)
  const title = detail === '' ? tool : t('tool.titleWithText', { tool, text: detail })

  if (props.phase !== 'result') {
    return (
      <div className={css.toolRow} data-tool={toolName} data-state="running">
        <span className={css.toolTitle}>{title}</span>
        <span role="status" className={css.toolStatus}>
          <IconLoadingOutlineRegular className={css.spinner} size={14} />
          {props.phase === 'preparing' ? t('tool.preparing') : progress ?? t('progress.starting')}
        </span>
      </div>
    )
  }

  const { block } = props
  if (block.isError) {
    const text = textOf(block.content)
    // Only the model-safe text block is shown; structured error fields can carry Host detail.
    return (
      <div className={css.toolRow} data-tool={toolName} data-state="error">
        <span className={css.toolTitle}>{title}</span>
        <p role="alert" className={css.error}>{text !== '' ? t('tool.failed', { message: text }) : t('tool.failedGeneric')}</p>
      </div>
    )
  }
  const images = block.content
    .filter((part): part is ImageBlock => part.type === 'image')
    .map(part => ({ attachment: part.attachment }))
  const note = noteOf(block.meta)
  const description = toolName === 'image_describe' ? clip(textOf(block.content)) : ''
  return (
    <div className={css.toolRow} data-tool={toolName} data-state="done">
      <span className={css.toolTitle}>{title}</span>
      {images.length > 0 && <EditableImages {...props} images={images} align="start" variant={images.length > 1 ? 'tile' : 'single'} />}
      {description !== '' && <p className={css.muted}>{description}</p>}
      {note !== '' && <p className={css.muted}>{note}</p>}
    </div>
  )
}
