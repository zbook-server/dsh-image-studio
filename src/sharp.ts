/** Process-realm lazy access to sharp's CommonJS entry. @module dsh-image-studio/sharp */

import type sharp from 'sharp'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'

/** Load sharp on the first raster operation and keep its callable export. */
export const requireSharp = createLazyRequire<typeof sharp>('sharp', import.meta.url)
