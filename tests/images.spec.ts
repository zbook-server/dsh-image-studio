import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsErrorCode } from '@deepseek-ai/dsh-fs'
import { chatFileError, createImageIo, findImageRef, isImageId, saveCopy } from '../src/images.ts'
import { pngSize } from '../src/raster.ts'
import { requireSharp } from '../src/sharp.ts'
import { StudioError } from '../src/studio-error.ts'
import { MemoryStore, mountFiles, solidPng } from './support.ts'

const A = `sha256:${'a1b2c3d4'.repeat(8)}`
const B = `sha256:a1b2c3d4${'e5f6a7b8'.repeat(7)}`
const ref = (id: string): ImageAttachmentRef => ({ attachmentId: AttachmentId(id), mediaType: 'image/png', bytes: 10, width: 8, height: 8 })
const never = new AbortController().signal
const warn = vi.fn()
const LIMITS = { maxPixels: 1_000_000, maxDimension: 4096 }

/** One user message carrying `refs` as image blocks. */
function messagesWith(...refs: ImageAttachmentRef[]): Message[] {
  return [createUserMessage({
    content: [{ type: 'text', text: 'edit this' }, ...refs.map(attachment => ({ type: 'image' as const, attachment }))],
    source: { kind: 'user' },
  })]
}

let png: Uint8Array
const dirs: string[] = []
beforeAll(async () => { png = await solidPng(8, 8) })
beforeEach(() => { warn.mockClear() })
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

/** A canonical Workspaces parent with this chat's Workspace `ws` and a sibling Workspace `other`. */
async function workspaces() {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'dsh-image-studio-')))
  dirs.push(parent)
  const folder = join(parent, 'ws')
  const other = join(parent, 'other')
  await mkdir(folder, { mode: 0o700 })
  await mkdir(other, { mode: 0o700 })
  return { parent, folder, other }
}

/** Upstream's sandboxed filesystem service (`ctx.fs`), as the dsh web profile mounts it, over `folder`. */
async function filesFor(folder: string): Promise<FileSystem> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountFiles(ctx, folder)
  return ctx.get('fs') as FileSystem
}

/** A Workspace and image I/O over it with an in-memory attachment store. */
async function workspaceIo(limits: { input?: number; result?: number } = {}) {
  const dirsOf = await workspaces()
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemoryStore)
  await mountFiles(ctx, dirsOf.folder)
  const store = ctx.get('attachments') as MemoryStore
  const io = createImageIo({
    attachments: () => ctx.get('attachments'), fs: () => ctx.get('fs'), warn, inputLimits: LIMITS,
    maxInputFileBytes: limits.input ?? 1024 * 1024, maxResultFileBytes: limits.result ?? 1024 * 1024,
  })
  return { ...dirsOf, io, store }
}

/** The error a rejected promise carries: what the model would read. */
async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  return error as Error
}

/** Assert the text names no Workspace root, Workspaces parent or descriptor path. */
function expectModelSafe(message: string, parent: string): void {
  expect(message).not.toContain(parent)
  expect(message).not.toContain('/proc/')
}

describe('findImageRef', () => {
  it('finds an image by its full id or a unique prefix, with or without sha256:', () => {
    const messages = messagesWith(ref(A), ref(B))
    expect(findImageRef(messages, A).attachmentId).toBe(A)
    expect(findImageRef(messages, `sha256:${'a1b2c3d4'.repeat(2)}`).attachmentId).toBe(A)
    expect(findImageRef(messages, 'A1B2C3D4E5F6').attachmentId).toBe(B)
    expect(isImageId(' A1B2C3D4E5F6 ')).toBe(true)
    expect(isImageId('images/lighthouse.png')).toBe(false)
  })

  it('refuses a too-short id and asks for more characters when a prefix is ambiguous', () => {
    const messages = messagesWith(ref(A), ref(B))
    expect(() => findImageRef(messages, 'a1b2c3d')).toThrow('"a1b2c3d" is not an image id. Use the id shown next to the image in the conversation, for example sha256:1a2b3c4d.')
    expect(() => findImageRef(messages, 'sha256:a1b2c3d4')).toThrow('"sha256:a1b2c3d4" matches 2 images in this conversation; give more characters of the id.')
  })

  it('names the recent ids when the id is unknown', () => {
    expect(() => findImageRef(messagesWith(ref(A)), 'sha256:ffffffff')).toThrow(`No image with id sha256:ffffffff is in this conversation. Recent image ids: ${A}.`)
    expect(() => findImageRef([], 'sha256:ffffffff')).toThrow('No image with id sha256:ffffffff is in this conversation. The conversation has no images yet.')
  })
})

describe('createImageIo', () => {
  it('stores a result, writes it as a 0600 file under images/ named relative to the Workspace, and reads it back by id', async () => {
    const { folder, io, store } = await workspaceIo()
    const saved = await io.save(folder, png, 'generated-1.png', never)
    expect(saved.ref).toMatchObject({ mediaType: 'image/png', width: 8, height: 8, name: 'generated-1.png' })
    expect(store.saved).toHaveLength(1)
    expect(saved.path).toMatch(/^images\/\d{8}T\d{6}-[0-9a-f]{8}-generated-1\.png$/u)
    const file = join(folder, saved.path)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(new Uint8Array(await readFile(file))).toEqual(png)
    const back = await io.read(folder, messagesWith(saved.ref), String(saved.ref.attachmentId), never)
    expect(await pngSize(back)).toEqual({ width: 8, height: 8 })
  })

  it('saves a JPEG result with its media type', async () => {
    const { folder, io, store } = await workspaceIo()
    const jpeg = new Uint8Array(await requireSharp()(png).jpeg().toBuffer())
    const saved = await io.save(folder, jpeg, 'transformed-1.jpg', never, 'image/jpeg')
    expect(saved.ref).toMatchObject({ mediaType: 'image/jpeg', width: 8, height: 8, name: 'transformed-1.jpg' })
    expect(store.saved.map(entry => entry.mediaType)).toEqual(['image/jpeg'])
    expect(saved.path).toMatch(/^images\/\d{8}T\d{6}-[0-9a-f]{8}-transformed-1\.jpg$/u)
    expect(new Uint8Array(await readFile(join(folder, saved.path)))).toEqual(jpeg)
  })

  it('reads an image file by a path relative to the Workspace or absolute inside it', async () => {
    const { folder, io } = await workspaceIo()
    await mkdir(join(folder, 'charts'))
    await writeFile(join(folder, 'charts', 'plot.png'), png)
    expect(await pngSize(await io.read(folder, [], ' charts/plot.png ', never))).toEqual({ width: 8, height: 8 })
    expect(await pngSize(await io.read(folder, [], join(folder, 'charts', 'plot.png'), never))).toEqual({ width: 8, height: 8 })
  })

  it('refuses a sibling Workspace through .., an absolute path elsewhere, a file link and a linked parent folder', async () => {
    const { parent, folder, other, io } = await workspaceIo()
    await writeFile(join(other, 'secret.png'), png)
    await symlink(join(other, 'secret.png'), join(folder, 'link.png'))
    await symlink(other, join(folder, 'linkdir'))
    const cases: [string, string][] = [
      ['../other/secret.png', '"../other/secret.png"'],
      [join(other, 'secret.png'), '"…/secret.png"'],
      ['link.png', '"link.png"'],
      ['linkdir/secret.png', '"linkdir/secret.png"'],
      ['/etc/hostname', '"…/hostname"'],
    ]
    for (const [value, shown] of cases) {
      const error = await failure(io.read(folder, [], value, never))
      expect(error.message).toBe(`${shown} is outside this chat's Workspace; image tools read files inside it, or images of this conversation by id.`)
      expectModelSafe(error.message, parent)
    }
    expect(warn).not.toHaveBeenCalled()
  })

  it('names a missing file relative to the Workspace and a folder as not an image file', async () => {
    const { parent, folder, io } = await workspaceIo()
    await mkdir(join(folder, 'charts'))
    const missing = await failure(io.read(folder, [], join(folder, 'nope.png'), never))
    expect(missing.message).toBe('"nope.png" was not found in this chat\'s Workspace.')
    expectModelSafe(missing.message, parent)
    expect((await failure(io.read(folder, [], 'charts', never))).message).toBe('"charts" is a folder or a special file, not an image file.')
    expect((await failure(io.read(folder, [], folder, never))).message).toBe('"." is a folder or a special file, not an image file.')
    expect((await failure(io.read(folder, [], `${folder}/`, never))).message).toBe('"." is a folder or a special file, not an image file.')
  })

  it('names an oversized file, a file that is not an accepted image, and an image above the pixel limits', async () => {
    const { folder, io } = await workspaceIo({ input: 64 })
    await writeFile(join(folder, 'big.png'), png)
    expect((await failure(io.read(folder, [], 'big.png', never))).message).toBe('"big.png" is larger than 64 bytes, the most an image tool reads.')
    await writeFile(join(folder, 'notes.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    expect((await failure(io.read(folder, [], 'notes.svg', never))).message).toBe('"notes.svg" is not a PNG, JPEG, WebP or GIF image, the only formats image tools read.')
    const wide = await workspaceIo()
    await writeFile(join(wide.folder, 'wide.png'), await solidPng(4100, 1))
    expect((await failure(wide.io.read(wide.folder, [], 'wide.png', never))).message).toContain('"wide.png" is 4100x1 pixels')
  })

  it('reports an attachment the store cannot read without the store\'s message', async () => {
    const { folder, io, store } = await workspaceIo()
    const error = await failure(io.read(folder, messagesWith(ref(A)), A, never))
    expect(error.message).toBe(`The image ${A} could not be read from this conversation; ask the user to attach it again.`)
    expect(error.message).not.toContain('/data/')
    expect(String(warn.mock.calls[0]?.[0])).toContain('/data/attachments')
    store.put(ref(A), new TextEncoder().encode('<svg/>'))
    expect((await failure(io.read(folder, messagesWith(ref(A)), A, never))).message).toBe(`The image ${A} is not a PNG, JPEG, WebP or GIF image, the only formats image tools read.`)
  })

  it('refuses a result larger than maxResultFileBytes before storing or writing anything', async () => {
    const { folder, io, store } = await workspaceIo({ result: 8 })
    expect((await failure(io.save(folder, png, 'sub/x.png', never))).message).toBe('The result "x.png" is larger than 8 bytes, the most an image tool saves.')
    expect(store.saved).toEqual([])
    expect(await readdir(folder)).toEqual([])
  })

  it('reports a store refusal with generic text, logs the raw one, and writes no file', async () => {
    const { parent, folder, io, store } = await workspaceIo()
    store.failSaves = new Error(`IMAGE_DIMENSION_TOO_LARGE: ${parent}/attachments/v1 refused it`)
    const error = await failure(io.save(folder, png, 'x.png', never))
    expect(error.message).toBe('The result "x.png" could not be stored; tell the user.')
    expectModelSafe(error.message, parent)
    expect(String(warn.mock.calls[0]?.[0])).toContain('IMAGE_DIMENSION_TOO_LARGE')
    expect(await readdir(folder)).toEqual([])
  })

  it('throws the abort reason for a cancelled read or save, and stores nothing', async () => {
    const { folder, io, store } = await workspaceIo()
    await writeFile(join(folder, 'in.png'), png)
    const controller = new AbortController()
    const reason = new Error('the turn was stopped')
    controller.abort(reason)
    expect(await failure(io.read(folder, [], 'in.png', controller.signal))).toBe(reason)
    expect(await failure(io.read(folder, messagesWith(ref(A)), A, controller.signal))).toBe(reason)
    expect(await failure(io.save(folder, png, 'x.png', controller.signal))).toBe(reason)
    expect(store.saved).toEqual([])
    const during = new AbortController()
    vi.spyOn(store, 'saveImage').mockImplementation(() => {
      during.abort('stopped while storing')
      return Promise.reject(new Error('interrupted'))
    })
    expect((await failure(io.save(folder, png, 'x.png', during.signal))).message).toBe('stopped while storing')
    expect(await readdir(folder)).toEqual(['in.png'])
    expect(warn).not.toHaveBeenCalled()
  })

  it('explains a missing attachment store', async () => {
    const { folder } = await workspaces()
    const io = createImageIo({
      attachments: (): AttachmentStore | undefined => undefined,
      fs: () => undefined,
      inputLimits: LIMITS, maxInputFileBytes: 1024, maxResultFileBytes: 1024, warn,
    })
    await expect(io.save(folder, png, 'x.png', never)).rejects.toThrow('No attachment store is mounted, so images cannot be read or saved; tell the user.')
  })
})

describe('saveCopy', () => {
  const NOW = new Date('2026-09-25T10:00:00Z')
  const LEAF = '20260925T100000-deadbeef-escape.png'
  const options = { warn, now: NOW, random: () => 'deadbeef' }

  it('writes an owner-only file named by time, a random part and the display name\'s last segment', async () => {
    const { folder } = await workspaces()
    const fs = await filesFor(folder)
    expect(await saveCopy(fs, folder, '../../escape.png', png, options)).toBe(`images/${LEAF}`)
    const file = join(folder, 'images', LEAF)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(new Uint8Array(await readFile(file))).toEqual(png)
    expect((await failure(saveCopy(fs, folder, 'escape.png', png, options))).message).toBe(`"images/${LEAF}" already exists.`)
    expect(new Uint8Array(await readFile(file))).toEqual(png)
    expect(await saveCopy(fs, folder, 'escape.png', png, { warn })).toMatch(/^images\/\d{8}T\d{6}-[0-9a-f]{8}-escape\.png$/u)
  })

  it('refuses to write when images/ is a link into a sibling Workspace, and leaves it untouched', async () => {
    const { parent, folder, other } = await workspaces()
    const fs = await filesFor(folder)
    await symlink(other, join(folder, 'images'))
    const error = await failure(saveCopy(fs, folder, 'escape.png', png, options))
    expect(error.message).toBe(`"images/${LEAF}" is outside this chat's Workspace; image tools write files only inside it.`)
    expectModelSafe(error.message, parent)
    expect(await readdir(other)).toEqual([])
  })

  it('refuses to write through a link planted at the file name, and leaves its target untouched', async () => {
    const { parent, folder, other } = await workspaces()
    const fs = await filesFor(folder)
    const outsideFile = join(other, 'keep.txt')
    await writeFile(outsideFile, 'keep')
    await mkdir(join(folder, 'images'), { mode: 0o700 })
    await symlink(outsideFile, join(folder, 'images', LEAF))
    const error = await failure(saveCopy(fs, folder, 'escape.png', png, options))
    expect(error.message).toBe(`"images/${LEAF}" is outside this chat's Workspace; image tools write files only inside it.`)
    expectModelSafe(error.message, parent)
    expect(await readFile(outsideFile, 'utf8')).toBe('keep')
  })

  it('throws the abort reason and writes nothing once cancelled', async () => {
    const { folder } = await workspaces()
    const fs = await filesFor(folder)
    const controller = new AbortController()
    const reason = new Error('the turn was stopped')
    controller.abort(reason)
    expect(await failure(saveCopy(fs, folder, 'escape.png', png, { ...options, signal: controller.signal }))).toBe(reason)
    expect(await readdir(folder)).toEqual([])
  })
})

describe('chatFileError', () => {
  const raw = (code: string): Error => Object.assign(new Error(`${code}: operation failed, open '/proc/self/fd/9/ws/x.png'`), { code })
  const fsError = (code: FsErrorCode): FsError => new FsError(`cannot open "/workspaces/ws/x.png": ${code}`, code)

  it.each<[string, Error, 'read' | 'write', string]>([
    ['FS_SANDBOX_DENIED read', fsError('FS_SANDBOX_DENIED'), 'read', '"x.png" is outside this chat\'s Workspace; image tools read files inside it, or images of this conversation by id.'],
    ['FS_SANDBOX_DENIED write', fsError('FS_SANDBOX_DENIED'), 'write', '"x.png" is outside this chat\'s Workspace; image tools write files only inside it.'],
    ['FS_NOT_REGULAR_FILE', fsError('FS_NOT_REGULAR_FILE'), 'read', '"x.png" is a folder or a special file, not an image file.'],
    ['FS_NOT_FOUND', fsError('FS_NOT_FOUND'), 'read', '"x.png" was not found in this chat\'s Workspace.'],
    ['FS_NOT_DIRECTORY', fsError('FS_NOT_DIRECTORY'), 'write', '"x.png" was not found in this chat\'s Workspace.'],
    ['FS_ALREADY_EXISTS', fsError('FS_ALREADY_EXISTS'), 'write', '"x.png" already exists.'],
    ['FS_PERMISSION_DENIED', fsError('FS_PERMISSION_DENIED'), 'read', '"x.png" cannot be read: permission denied.'],
    ['EEXIST', raw('EEXIST'), 'write', '"x.png" already exists.'],
    ['EISDIR', raw('EISDIR'), 'write', '"x.png" is a folder, not a file.'],
    ['ELOOP', raw('ELOOP'), 'read', '"x.png" is outside this chat\'s Workspace; image tools read files inside it, or images of this conversation by id.'],
    ['EXDEV', raw('EXDEV'), 'write', '"x.png" is outside this chat\'s Workspace; image tools write files only inside it.'],
    ['ENOENT', raw('ENOENT'), 'read', '"x.png" was not found in this chat\'s Workspace.'],
    ['ENOTDIR', raw('ENOTDIR'), 'read', '"x.png" was not found in this chat\'s Workspace.'],
    ['EACCES', raw('EACCES'), 'read', '"x.png" cannot be read: permission denied.'],
    ['EPERM', raw('EPERM'), 'write', '"x.png" cannot be written: permission denied.'],
  ])('maps %s to typed Workspace-relative text without a descriptor or absolute path', (_label, error, verb, expected) => {
    const mapped = chatFileError(error, 'x.png', verb, warn)
    expect(mapped).toBeInstanceOf(StudioError)
    expect(mapped.message).toBe(expected)
    expect((mapped as StudioError).reason).toBe('invalid')
    expect(warn).not.toHaveBeenCalled()
  })

  it('turns an unknown error into a generic message and logs the raw one only', () => {
    const mapped = chatFileError(raw('EMFILE'), 'images/x.png', 'write', warn)
    expect(mapped.message).toBe('Could not write "images/x.png".')
    expect((mapped as StudioError).reason).toBe('failed')
    expect(String(warn.mock.calls[0]?.[0])).toContain('EMFILE')
    expect(chatFileError('not an error', 'x.png', 'read', warn).message).toBe('Could not read "x.png".')
    expect(String(warn.mock.calls[1]?.[0])).toContain('not an error')
  })

  it('returns the abort reason for every error once the signal is aborted', () => {
    const controller = new AbortController()
    const reason = new Error('the turn was stopped')
    controller.abort(reason)
    expect(chatFileError(fsError('FS_SANDBOX_DENIED'), 'x.png', 'read', warn, controller.signal)).toBe(reason)
    expect(chatFileError(raw('EMFILE'), 'x.png', 'read', warn, controller.signal)).toBe(reason)
    expect(warn).not.toHaveBeenCalled()
  })
})
