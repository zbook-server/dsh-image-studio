/**
 * Small helpers the fork took from `@deepseek-ai/dsh-local-confine`, which
 * does not exist on stock upstream.
 * @module dsh-image-studio/util
 */

/**
 * Whether `error` is a Node error with one of `codes`.
 * @param error - anything thrown.
 * @param codes - errno or Node error codes (`ENOENT`, `ERR_STREAM_DESTROYED`).
 * @returns true when the error's `code` is one of them.
 */
export function hasErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && codes.includes((error as NodeJS.ErrnoException).code ?? '')
}

/**
 * A byte count as the model reads it: whole megabytes or mebibytes when exact, else bytes.
 * @param bytes - the count.
 * @returns e.g. `20 MiB`, `64 MB` or `1234 bytes`.
 */
export function byteSizeText(bytes: number): string {
  if (bytes % 1_000_000 === 0) return `${String(bytes / 1_000_000)} MB`
  return bytes % (1024 * 1024) === 0 ? `${String(bytes / (1024 * 1024))} MiB` : `${String(bytes)} bytes`
}
