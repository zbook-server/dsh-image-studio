/**
 * Chat image gallery with an Edit button on every durable image (D8). The
 * plugin registers `EditableGallery` in `conversation.chat.message.images`, `conversation.chat.user.images`,
 * `conversation.trajectory.images` and `tool.call.images` at priority -1, so
 * it shadows ui-attachment's gallery (priority 0). `EditableImages` is also
 * the result gallery of the image tool card. Each image is an `ImageTile`
 * (loading, sizing, retry, lightbox); this file adds the Edit button beside
 * it, which opens the editor once the image's URL has loaded.
 */

import { useCallback, useState } from 'react'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import { IconEditOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MessageImageLoader, MessageImageSource } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type {} from '@deepseek-ai/dsh-client-ui-trajectory/client'
import type { StudioFaceProps } from './face.ts'
import { ImageEditor } from './ImageEditor.tsx'
import css from './ImageStudio.module.css'
import { ImageTile } from './ImageTile.tsx'
import type { ImageTileLabels, TileVariant } from './ImageTile.tsx'

/** Size class of the gallery: a lone image, a tile among several, or a list thumbnail. */
export type GalleryVariant = TileVariant

/** The studio face and translator every gallery image hands to its editor. */
type GalleryFace = StudioFaceProps & PropsLocale<'localImageStudio'>

/** Props of the shared gallery body. */
export type EditableImagesProps = GalleryFace & {
  readonly images: readonly MessageImageSource[]
  readonly loadImage: MessageImageLoader
  readonly align: 'start' | 'end'
  readonly variant: GalleryVariant
}

/** Full props of the entry registered in the three image slots. */
export type EditableGalleryProps = PropsRuntime<'conversation.chat.message.images'> & GalleryFace

/**
 * Slot entry: pick the size class the way the shipped gallery does, then render the body.
 * @param props - image owner share, studio face and translator.
 * @returns the gallery, or null for an empty group.
 */
export function EditableGallery(props: EditableGalleryProps) {
  const { images, loadImage, align, compact = false, thumbnail = false, ...face } = props
  if (images.length === 0) return null
  let variant: GalleryVariant = 'single'
  if (thumbnail) variant = 'thumbnail'
  else if (compact || images.length > 1) variant = 'tile'
  return <EditableImages {...face} images={images} loadImage={loadImage} align={align} variant={variant} />
}

function imageLabels(t: TranslateNS<'localImageStudio'>): ImageTileLabels {
  return {
    image: t('gallery.image'),
    open: t('gallery.open'),
    openNamed: label => t('gallery.openNamed', { label }),
    loading: t('gallery.loading'),
    loadFailed: t('gallery.loadFailed'),
    lightbox: { dialog: t('lightbox.dialog'), close: t('lightbox.close') },
  }
}

/**
 * The gallery body shared by the slot entry and the tool card.
 * @param props - images, loader, placement, size class, studio face and translator.
 * @returns one frame per image.
 */
export function EditableImages(props: EditableImagesProps) {
  const { images, loadImage, align, variant, ...face } = props
  const labels = imageLabels(face.t)
  return (
    <div className={css.gallery} data-align={align}>
      {images.map((image, index) => (
        <EditableImage
          key={`${'attachment' in image ? image.attachment.attachmentId : image.preview.url}:${index}`}
          image={image}
          loadImage={loadImage}
          variant={variant}
          labels={labels}
          face={face}
        />
      ))}
    </div>
  )
}

function EditableImage({ image, loadImage, variant, labels, face }: {
  readonly image: MessageImageSource
  readonly loadImage: MessageImageLoader
  readonly variant: GalleryVariant
  readonly labels: ImageTileLabels
  readonly face: GalleryFace
}) {
  const attachment: ImageAttachmentRef | undefined = 'attachment' in image ? image.attachment : undefined
  const [url, setUrl] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const closeEditor = useCallback(() => { setEditing(false) }, [])
  // The editor needs the loaded URL, which only the tile resolves.
  const frame = <ImageTile image={image} load={loadImage} variant={variant} labels={labels} onUrl={setUrl} />
  if (attachment === undefined) return frame
  const label = ('label' in image ? image.label : undefined) ?? attachment.name ?? labels.image
  const { t } = face
  return (
    <div className={css.item} data-variant={variant}>
      {frame}
      {url !== null && (
        <button
          type="button"
          className={css.editButton}
          title={t('gallery.edit')}
          aria-label={t('gallery.editNamed', { label })}
          onClick={() => { setEditing(true) }}
        >
          <IconEditOutlineRegular size={14} />
          {variant === 'single' && <span>{t('gallery.edit')}</span>}
        </button>
      )}
      {editing && url !== null && (
        <ImageEditor {...face} imageKey={attachment.attachmentId} name={label} sourceUrl={url} onClose={closeEditor} />
      )}
    </div>
  )
}
