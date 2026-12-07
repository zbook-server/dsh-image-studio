/**
 * One chat image as a button that opens the lightbox: a durable attachment
 * loaded through the session's authorized loader (with a retry control), or a
 * submission echo's local preview. A client bundle may not import another
 * plugin's components, so this is the studio's own tile with the same sizing
 * rules as ui-attachment's `MessageImage` (a lone image fits a 240px box, tiles
 * are 64px squares, list thumbnails 48px).
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { IconLoadingOutlineRegular, IconRefreshOutlineRegular, ImageLightbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ImageLightboxLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MessageImageSource } from '@deepseek-ai/dsh-client-ui-conversation/client'
import css from './ImageStudio.module.css'

/** Loads a session-authorized durable image URL and may expose a cached URL synchronously. */
export type ImageLoader = ((attachment: ImageAttachmentRef) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined
}

/** Size class of a tile: a lone image, a tile among several, or a list thumbnail. */
export type TileVariant = 'single' | 'tile' | 'thumbnail'

/** Tile strings, resolved by the owner from its locale namespace. */
export interface ImageTileLabels {
  /** Fallback display name for an unnamed image. */
  image: string
  /** Tooltip inviting the original-image preview. */
  open: string
  /** Accessible name of the open button; receives the image's display name. */
  openNamed: (label: string) => string
  /** Placeholder shown until the bytes resolve. */
  loading: string
  /** Retry-control label shown when the load fails. */
  loadFailed: string
  /** Lightbox strings. */
  lightbox: ImageLightboxLabels
}

/** Long edge of a lone image. */
const SINGLE_EDGE = 240

/** Narrowest and widest rendered aspect ratio of a lone image; the overflow is cropped. */
const RATIO_RANGE = { min: 0.25, max: 4 } as const

/**
 * Display box of a lone image: long edge 240px, aspect ratio clamped, never upscaled.
 * @param size - the image's natural size.
 * @returns the box and the crop anchor that keeps the top of tall images and the left of wide ones.
 */
export function singleFit(
  size: { readonly width: number; readonly height: number },
): { width: number; height: number; objectPosition: string } {
  const natural = size.width / size.height
  const ratio = Math.min(RATIO_RANGE.max, Math.max(RATIO_RANGE.min, natural))
  const box = ratio >= 1 ? { width: SINGLE_EDGE, height: SINGLE_EDGE / ratio } : { width: SINGLE_EDGE * ratio, height: SINGLE_EDGE }
  const scale = Math.min(1, size.width / box.width, size.height / box.height)
  let objectPosition = 'center'
  if (natural < RATIO_RANGE.min) objectPosition = 'center top'
  else if (natural > RATIO_RANGE.max) objectPosition = 'left center'
  return { width: Math.max(1, Math.round(box.width * scale)), height: Math.max(1, Math.round(box.height * scale)), objectPosition }
}

/**
 * The natural size of an entry; a preview's is unknown until its intake probe resolved.
 * @param image - one gallery entry.
 * @returns the size, or undefined when unknown.
 */
function naturalSize(image: MessageImageSource): { readonly width: number; readonly height: number } | undefined {
  if ('attachment' in image) return image.attachment
  const { width, height } = image.preview
  return width !== undefined && height !== undefined ? { width, height } : undefined
}

/**
 * Render one image.
 * @param props.image - the durable reference to load, or the local preview to show.
 * @param props.load - URL loader of the durable arm.
 * @param props.variant - size class.
 * @param props.labels - resolved strings.
 * @param props.onUrl - called with the URL once the image is displayable.
 * @returns the thumbnail button, or the retry control on failure.
 */
export function ImageTile({ image, load, variant, labels, onUrl }: {
  readonly image: MessageImageSource
  readonly load: ImageLoader
  readonly variant: TileVariant
  readonly labels: ImageTileLabels
  readonly onUrl: (url: string) => void
}) {
  const preview = 'preview' in image ? image.preview : undefined
  const attachment = 'attachment' in image ? image.attachment : undefined
  const [loaded, setLoaded] = useState<string | null>(() => (attachment === undefined ? null : load.peek?.(attachment) ?? null))
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  // Each retry re-arms the one load effect, so every attempt runs under the same liveness guard and reset.
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => { setAttempt(count => count + 1) }, [])
  const close = useCallback(() => { setOpen(false) }, [])
  const size = naturalSize(image)
  const width = size?.width
  const height = size?.height
  // A preview whose probe has not resolved sizes as a square crop; the durable replacement restores the exact fit.
  const fit = useMemo(() => {
    if (variant !== 'single') return undefined
    return width === undefined || height === undefined
      ? { width: SINGLE_EDGE, height: SINGLE_EDGE, objectPosition: 'center' }
      : singleFit({ width, height })
  }, [width, height, variant])

  useEffect(() => {
    if (attachment === undefined) return
    let live = true
    setFailed(false)
    setLoaded(load.peek?.(attachment) ?? null)
    void load(attachment).then((url) => { if (live) setLoaded(url) }).catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [attachment, load, attempt])

  const src = preview?.url ?? loaded
  useEffect(() => {
    if (src !== null) onUrl(src)
  }, [src, onUrl])
  const name = ('label' in image ? image.label : undefined) ?? preview?.name ?? attachment?.name ?? labels.image
  const waiting = variant === 'thumbnail' && src === null
  if (failed) {
    return (
      <button
        type="button"
        className={css.tileError}
        data-variant={variant}
        title={variant === 'thumbnail' ? labels.loadFailed : undefined}
        aria-label={variant === 'thumbnail' ? labels.loadFailed : undefined}
        onClick={retry}
      >
        {variant === 'thumbnail' ? <span aria-hidden="true"><IconRefreshOutlineRegular /></span> : labels.loadFailed}
      </button>
    )
  }
  return (
    <>
      <button
        type="button"
        className={css.tileFrame}
        data-variant={variant}
        style={fit === undefined ? undefined : { width: fit.width, height: fit.height }}
        title={waiting ? labels.loading : labels.open}
        aria-label={waiting ? labels.loading : labels.openNamed(name)}
        aria-busy={waiting || undefined}
        onClick={() => { if (src !== null) setOpen(true) }}
      >
        {src === null
          ? (
            <span className={css.tileLoading} aria-hidden={waiting || undefined}>
              {waiting ? <IconLoadingOutlineRegular className={css.spinner} /> : labels.loading}
            </span>
          )
          : <img src={src} alt={name} style={fit === undefined ? undefined : { objectPosition: fit.objectPosition }} />}
      </button>
      {open && src !== null && <ImageLightbox src={src} alt={name} labels={labels.lightbox} onClose={close} />}
    </>
  )
}
