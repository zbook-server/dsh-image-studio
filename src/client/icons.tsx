/**
 * Editor icons that ui-primitives does not have, drawn on its 16px grid
 * with its one-pixel regular stroke so they sit beside the shared icons.
 */

import type { ReactNode } from 'react'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives/client'

function Artwork({ size = 16, className, children }: IconProps & { readonly children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1}
      strokeLinecap="round"
      strokeLinejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

/**
 * Paint brush (Brush mode, Paint tool).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconBrush = (props: IconProps) => (
  <Artwork {...props}>
    <path d="M14.2 1.8L8.4 8.6" />
    <path d="M7.4 7.6L9.6 9.8" />
    <path d="M7.2 8.4C5.6 8.1 4.4 9 4.1 10.6C3.9 11.9 3.2 12.9 1.8 13.6C4 14.6 6.8 14.1 8 12.7C8.9 11.6 8.8 10 7.2 8.4Z" />
  </Artwork>
)

/**
 * Eraser (Erase tool).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconErase = (props: IconProps) => (
  <Artwork {...props}>
    <path d="M9.6 2.3L13.7 6.4C14.1 6.8 14.1 7.4 13.7 7.8L8.2 13.3H5.1L2.3 10.5C1.9 10.1 1.9 9.5 2.3 9.1L8.2 2.3C8.6 1.9 9.2 1.9 9.6 2.3Z" />
    <path d="M5.3 6.1L10 10.8" />
    <path d="M8.2 13.3H14" />
  </Artwork>
)

/**
 * Crop corners (Crop & resize mode).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconCrop = (props: IconProps) => (
  <Artwork {...props}>
    <path d="M4.5 1.5V11.5H14.5" />
    <path d="M1.5 4.5H11.5V14.5" />
  </Artwork>
)

/**
 * Subject inside a dashed frame (Remove background).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconRemoveBackground = (props: IconProps) => (
  <Artwork {...props}>
    <rect x="1.5" y="1.5" width="13" height="13" rx="2" strokeDasharray="2 2" />
    <circle cx="8" cy="6.3" r="2.3" />
    <path d="M3.8 14.4C4.2 11.9 5.9 10.4 8 10.4C10.1 10.4 11.8 11.9 12.2 14.4" />
  </Artwork>
)

/**
 * Small square growing to the top-right corner (Upscale ×2).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconUpscale = (props: IconProps) => (
  <Artwork {...props}>
    <rect x="1.5" y="8.5" width="6" height="6" rx="1" />
    <path d="M9.5 1.5H14.5V6.5" />
    <path d="M14.5 1.5L9 7" />
  </Artwork>
)

/**
 * Two-by-two grid (Variations ×4).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconVariations = (props: IconProps) => (
  <Artwork {...props}>
    <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.2" />
    <rect x="9" y="1.5" width="5.5" height="5.5" rx="1.2" />
    <rect x="1.5" y="9" width="5.5" height="5.5" rx="1.2" />
    <rect x="9" y="9" width="5.5" height="5.5" rx="1.2" />
  </Artwork>
)

/**
 * Arrow turning back (Undo).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconUndo = (props: IconProps) => (
  <Artwork {...props}>
    <path d="M5.5 3L2.5 6L5.5 9" />
    <path d="M2.5 6H10C12 6 13.5 7.5 13.5 9.5C13.5 11.5 12 13 10 13H7" />
  </Artwork>
)

/**
 * Arrow turning forward (Redo).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconRedo = (props: IconProps) => (
  <Artwork {...props}>
    <path d="M10.5 3L13.5 6L10.5 9" />
    <path d="M13.5 6H6C4 6 2.5 7.5 2.5 9.5C2.5 11.5 4 13 6 13H9" />
  </Artwork>
)

/**
 * Arrows pointing left and right (the before/after divider handle).
 * @param props - size and class.
 * @returns the icon.
 */
export const IconSlideHorizontal = (props: IconProps) => (
  <Artwork {...props}>
    <path d="M5 4.5L1.5 8L5 11.5" />
    <path d="M11 4.5L14.5 8L11 11.5" />
  </Artwork>
)
