/**
 * Image I/O of the website's image tools. An input is an attachment id the
 * model saw in this conversation, or a path inside the chat's Workspace. A
 * result is committed to the attachment store first, which is the durable
 * record the result's image block cites, and then written as
 * `images/<leaf>` in the Workspace. Every Workspace file goes through
 * upstream's filesystem service (`ctx.fs`): a path is resolved with symlinks
 * followed and must stay inside the canonical Workspace folder before it is
 * read (`readBytes`, capped), and a result is written with `writeBytes`
 * (create-only, atomic) under a `workspace-write` policy whose root is the
 * Workspace, after the same containment check, so a link planted by the
 * chat's own shell cannot lead out of the Workspace. Every input passes the
 * format and size checks of `input.ts` before it is decoded. Failures reach
 * the model as Workspace-relative text ({@link chatFileError}); raw
 * filesystem and store messages, which carry absolute paths, go to `warn`.
 * @module dsh-image-studio/images
 */

import { randomBytes } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import type { Message } from '@deepseek-ai/dsh-llm'
import { decodeInputImage } from './input.ts'
import type { InputImageLimits } from './input.ts'
import { StudioError } from './studio-error.ts'
import { byteSizeText, hasErrno } from './util.ts'

const ID = /^(?:sha256:)?([0-9a-f]{8,64})$/u
const RECENT_IDS = 5

/**
 * Tell an attachment id from a path.
 * @param value - an `image`/`mask` argument as the model passed it.
 * @returns whether it is an attachment id (full, or a prefix of at least 8 hex characters) rather than a path.
 */
export function isImageId(value: string): boolean {
  return ID.test(value.trim().toLowerCase())
}

/**
 * Find the image an id names among the conversation's image blocks.
 * @param messages - the conversation's derived model history.
 * @param id - full attachment id or a unique prefix of at least 8 hex characters, with or without `sha256:`.
 * @returns the image's durable reference.
 * @throws StudioError (`invalid`) naming what the model should pass instead.
 */
export function findImageRef(messages: readonly Message[], id: string): ImageAttachmentRef {
  const refs = new Map<string, ImageAttachmentRef>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image') refs.set(String(block.attachment.attachmentId), block.attachment)
    }
  }
  const digest = ID.exec(id.trim().toLowerCase())?.[1]
  if (digest === undefined) {
    throw new StudioError(`"${id}" is not an image id. Use the id shown next to the image in the conversation, for example sha256:1a2b3c4d.`, { reason: 'invalid' })
  }
  const matches = [...refs.entries()].filter(([key]) => key.startsWith(`sha256:${digest}`))
  const [only] = matches
  if (only !== undefined && matches.length === 1) return only[1]
  if (matches.length > 1) {
    throw new StudioError(`"${id}" matches ${matches.length} images in this conversation; give more characters of the id.`, { reason: 'invalid' })
  }
  const recent = [...refs.keys()].slice(-RECENT_IDS)
  const hint = recent.length === 0 ? ' The conversation has no images yet.' : ` Recent image ids: ${recent.join(', ')}.`
  throw new StudioError(`No image with id ${id} is in this conversation.${hint}`, { reason: 'invalid' })
}

/** One saved result: its attachment reference and its file in the Workspace. */
export interface SavedImage {
  /** The durable reference the result's image block carries. */
  readonly ref: ImageAttachmentRef
  /** The file's path relative to the Workspace, `images/<leaf>`. */
  readonly path: string
}

/** Read inputs and save results for the image tools; each call names the calling chat's Workspace. */
export interface ImageIo {
  /**
   * Read one input image.
   * @param folder - the calling chat's canonical Workspace folder.
   * @param messages - the chat's derived model history, where image ids are looked up.
   * @param value - image id or path as the model passed it; a path is relative to the Workspace or absolute inside it.
   * @param signal - cancellation; once aborted, every failure is its reason.
   * @returns the image as PNG.
   * @throws StudioError with Workspace-relative text when the image cannot be found, read or decoded.
   */
  read(folder: string, messages: readonly Message[], value: string, signal: AbortSignal): Promise<Uint8Array>
  /**
   * Commit one result to the attachment store, then write it as `images/<leaf>` in the Workspace.
   * @param folder - the calling chat's canonical Workspace folder.
   * @param data - the result's encoded bytes.
   * @param name - display name whose extension matches `mediaType`; the file name uses only its last path segment.
   * @param signal - cancellation; once aborted, every failure is its reason.
   * @param mediaType - the encoding of `data`; PNG when omitted.
   * @returns the durable reference and the Workspace-relative file path.
   * @throws StudioError with Workspace-relative text when the result is too large or cannot be stored or written.
   */
  save(folder: string, data: Uint8Array, name: string, signal: AbortSignal, mediaType?: ResultMediaType): Promise<SavedImage>
}

/** The encodings a saved result may have. */
export type ResultMediaType = 'image/png' | 'image/jpeg' | 'image/webp'

/** Inputs of {@link createImageIo}. */
export interface ImageIoOptions {
  /** Resolves the mounted attachment store at call time. */
  readonly attachments: () => AttachmentStore | undefined
  /** Resolves upstream's filesystem service (`ctx.fs`) at call time. */
  readonly fs: () => FileSystem | undefined
  /** Largest input file a path may name; a read fills a buffer of at most this size. */
  readonly maxInputFileBytes: number
  /** Pixel and side limits of every input image, by id or by path. */
  readonly inputLimits: InputImageLimits
  /** Largest result written; the writer takes the whole file in memory. */
  readonly maxResultFileBytes: number
  /** Receives the raw message of an unexpected file or store error; never shown to the model. */
  readonly warn: (message: string) => void
}

/** The abort reason as the error to throw. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason))
}

/** Throw {@link abortReason} when `signal` is aborted. */
function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal)
}

/**
 * Build {@link ImageIo} over the attachment store and the Workspace helpers.
 * @param options - store lookup, size caps, input limits and the log callback.
 * @returns the image I/O.
 */
export function createImageIo(options: ImageIoOptions): ImageIo {
  const store = (): AttachmentStore => {
    const found = options.attachments()
    if (found === undefined) throw new StudioError('No attachment store is mounted, so images cannot be read or saved; tell the user.', { reason: 'setup' })
    return found
  }
  const files = (): FileSystem => {
    const found = options.fs()
    if (found === undefined) throw new StudioError('No file service is mounted, so Workspace images cannot be read or saved; tell the user.', { reason: 'setup' })
    return found
  }
  return {
    async read(folder, messages, value, signal) {
      const trimmed = value.trim()
      if (!isImageId(trimmed)) return await readWorkspaceImage(files(), folder, trimmed, signal, options)
      const source = store()
      const ref = findImageRef(messages, trimmed)
      let data: Uint8Array
      try {
        data = (await source.readImage(ref, signal)).data
      } catch (error) {
        throwIfAborted(signal)
        options.warn(`local-image-studio: could not read attachment ${String(ref.attachmentId)}: ${String(error)}`)
        throw new StudioError(`The image ${trimmed} could not be read from this conversation; ask the user to attach it again.`)
      }
      return await decodeInputImage(data, `The image ${trimmed}`, options.inputLimits)
    },
    async save(folder, data, name, signal, mediaType = 'image/png') {
      const target = store()
      const fs = files()
      const display = JSON.stringify(basename(name))
      if (data.byteLength > options.maxResultFileBytes) {
        throw new StudioError(`The result ${display} is larger than ${byteSizeText(options.maxResultFileBytes)}, the most an image tool saves.`)
      }
      throwIfAborted(signal)
      let ref: ImageAttachmentRef
      try {
        ref = await target.saveImage({ data, mediaType, name: basename(name) })
      } catch (error) {
        throwIfAborted(signal)
        options.warn(`local-image-studio: the attachment store refused the result ${display}: ${String(error)}`)
        throw new StudioError(`The result ${display} could not be stored; tell the user.`)
      }
      const path = await saveCopy(fs, folder, name, data, { signal, warn: options.warn })
      return { ref, path }
    },
  }
}

/**
 * The path as the model reads it back: relative to the Workspace when it lies
 * inside it, as typed when it is relative, and only its last segment after
 * `…/` for an absolute path elsewhere, so no absolute path reaches the model.
 */
function shownPath(folder: string, value: string): string {
  if (!isAbsolute(value)) return value
  if (value === folder || value === `${folder}/`) return '.'
  if (value.startsWith(`${folder}/`)) return value.slice(folder.length + 1)
  return `…/${basename(value)}`
}

/**
 * Resolve `value` against the Workspace with symlinks followed, and refuse it unless the resolved file lies inside
 * the canonical Workspace folder.
 * @returns the resolved target.
 * @throws ContainmentError when it lies outside; a filesystem error when it cannot be resolved.
 */
async function insideTarget(fs: FileSystem, folder: string, value: string, signal: AbortSignal): Promise<FsTarget> {
  const root = await fs.resolve(folder, { signal })
  const target = await fs.resolve(value, { cwd: folder, signal })
  if (!fs.contains(root, target)) throw new ContainmentError()
  return target
}

/** A path that resolves outside the chat's Workspace (through `..`, an absolute path or a link). */
class ContainmentError extends Error {
  constructor() {
    super('the path resolves outside the Workspace')
    this.name = 'ContainmentError'
  }
}

/** Read one image file of the Workspace as PNG, with model-safe refusals. */
async function readWorkspaceImage(
  fs: FileSystem, folder: string, value: string, signal: AbortSignal, options: ImageIoOptions,
): Promise<Uint8Array> {
  const shown = shownPath(folder, value)
  let bytes: Uint8Array | undefined
  try {
    const target = await insideTarget(fs, folder, value, signal)
    const info = await fs.stat(target, signal)
    if (info === undefined) throw new FsError('not found', 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    try {
      bytes = await fs.readBytes(target, signal, options.maxInputFileBytes)
    } catch (error) {
      if (!(error instanceof FsError && error.code === 'FS_TOO_LARGE')) throw error
    }
  } catch (error) {
    throw chatFileError(error, shown, 'read', options.warn, signal)
  }
  if (bytes === undefined) {
    throw new StudioError(`${JSON.stringify(shown)} is larger than ${byteSizeText(options.maxInputFileBytes)}, the most an image tool reads.`, { reason: 'invalid' })
  }
  return await decodeInputImage(bytes, JSON.stringify(shown), options.inputLimits)
}

/** Whether a file operation reads or writes; it only changes the wording. */
export type ChatFileVerb = 'read' | 'write'

const PARTICIPLE: Record<ChatFileVerb, string> = { read: 'read', write: 'written' }

const outside = (name: string, verb: ChatFileVerb): string => verb === 'read'
  ? `${name} is outside this chat's Workspace; image tools read files inside it, or images of this conversation by id.`
  : `${name} is outside this chat's Workspace; image tools write files only inside it.`

/**
 * Turn a failure of a Workspace file operation into text the model may read.
 * Filesystem messages carry absolute paths, so none is returned: each class
 * (an `FsError` code of upstream's filesystem service, a containment refusal,
 * or a raw errno) maps to a fixed sentence naming only `shown`. An unknown
 * error is logged through `warn` and becomes a generic sentence.
 * @param error - what resolving, reading or writing the file threw.
 * @param shown - the path as the model reads it, relative to the Workspace (`images/<leaf>`, or the path as typed).
 * @param verb - `read` or `write`.
 * @param warn - receives the raw message of an error with no typed mapping.
 * @param signal - the call's cancellation; once aborted, its reason is returned for every error.
 * @returns the error to throw to the tool runtime.
 */
export function chatFileError(
  error: unknown, shown: string, verb: ChatFileVerb, warn: (message: string) => void, signal?: AbortSignal,
): Error {
  if (signal?.aborted === true) return abortReason(signal)
  const name = JSON.stringify(shown)
  const refuse = (message: string): StudioError => new StudioError(message, { reason: 'invalid' })
  if (error instanceof ContainmentError) return refuse(outside(name, verb))
  if (error instanceof FsError) {
    switch (error.code) {
      case 'FS_SANDBOX_DENIED': return refuse(outside(name, verb))
      case 'FS_NOT_FOUND':
      case 'FS_NOT_DIRECTORY': return refuse(`${name} was not found in this chat's Workspace.`)
      case 'FS_ALREADY_EXISTS':
      case 'FS_NOT_OBSERVED': return refuse(`${name} already exists.`)
      case 'FS_NOT_REGULAR_FILE': return refuse(`${name} is a folder or a special file, not an image file.`)
      case 'FS_PERMISSION_DENIED': return refuse(`${name} cannot be ${PARTICIPLE[verb]}: permission denied.`)
      default: break
    }
  }
  if (hasErrno(error, 'ELOOP', 'EXDEV')) return refuse(outside(name, verb))
  if (hasErrno(error, 'ENOENT', 'ENOTDIR')) return refuse(`${name} was not found in this chat's Workspace.`)
  if (hasErrno(error, 'EEXIST')) return refuse(`${name} already exists.`)
  if (hasErrno(error, 'EISDIR')) return refuse(`${name} is a folder, not a file.`)
  if (hasErrno(error, 'EACCES', 'EPERM')) return refuse(`${name} cannot be ${PARTICIPLE[verb]}: permission denied.`)
  warn(`local-image-studio: could not ${verb} ${name}: ${error instanceof Error ? error.message : String(error)}`)
  return new StudioError(`Could not ${verb} ${name}.`)
}

/** Inputs of {@link saveCopy}. */
export interface SaveCopyOptions {
  /** Cancels the write. */
  readonly signal?: AbortSignal
  /** Receives the raw message of an unexpected write error. */
  readonly warn: (message: string) => void
  /** Timestamp of the file name; the current time when omitted. */
  readonly now?: Date
  /** The 8-hex-character random part of the file name; random when omitted. */
  readonly random?: () => string
}

const randomHex = (): string => randomBytes(4).toString('hex')

/**
 * Write one result as `images/<yyyymmddThhmmss>-<random>-<last segment of name>` in the Workspace, never replacing
 * an existing file: upstream's `writeBytes` with a create-only intent, under a `workspace-write` policy whose only
 * root is the Workspace, after the resolved target was checked to lie inside it.
 * @param fs - upstream's filesystem service.
 * @param folder - the canonical Workspace folder.
 * @param name - display name; only its last path segment is used.
 * @param data - the encoded bytes, written whole.
 * @param options - cancellation, log callback and name parts.
 * @returns the written file's path relative to the Workspace, `images/<leaf>`.
 * @throws StudioError with Workspace-relative text ({@link chatFileError}) when the write is refused or fails;
 *   the signal's reason once aborted.
 */
export async function saveCopy(
  fs: FileSystem, folder: string, name: string, data: Uint8Array, options: SaveCopyOptions,
): Promise<string> {
  const stamp = (options.now ?? new Date()).toISOString().slice(0, 19).replace(/[-:]/gu, '')
  const leaf = `${stamp}-${(options.random ?? randomHex)()}-${basename(name)}`
  const path = `images/${leaf}`
  const signal = options.signal ?? new AbortController().signal
  try {
    const target = await insideTarget(fs, folder, path, signal)
    await fs.writeBytes(target, data, { kind: 'createIfAbsent' }, signal, { mode: 'workspace-write', workspaceRoot: folder })
  } catch (error) {
    throw chatFileError(error, path, 'write', options.warn, options.signal)
  }
  return path
}
