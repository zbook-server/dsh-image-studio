// @vitest-environment jsdom
/** Send to chat hands the PNG to the document drop listener that ui-attachment's composer installs. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { editedName, sendToChat, type FileTransfer } from '../src/client/send-to-chat.ts'

/** jsdom has no DataTransfer; this carries the three members ui-attachment's listener reads. */
function transfer(): FileTransfer & { readonly files: File[]; readonly types: string[] } {
  const files: File[] = []
  return { files, types: ['Files'], items: { add: (file: File) => { files.push(file); return null } } }
}

let removeListener: (() => void) | undefined

afterEach(() => {
  removeListener?.()
  removeListener = undefined
  vi.unstubAllGlobals()
})

/** The listener shape of `installDocumentDropEvents` (ui-attachment). */
function composer(): File[] {
  const received: File[] = []
  const onDrop = (event: Event): void => {
    const data = Reflect.get(event, 'dataTransfer') as { types: string[]; files: File[] } | null
    if (data === null || !data.types.includes('Files')) return
    event.preventDefault()
    received.push(...data.files)
  }
  document.addEventListener('drop', onDrop)
  removeListener = () => { document.removeEventListener('drop', onDrop) }
  return received
}

describe('sendToChat', () => {
  it('drops the PNG on the document as one named image file', () => {
    const received = composer()
    expect(sendToChat(document, new Blob(['png'], { type: 'image/png' }), 'lighthouse-edited.png', transfer)).toBe(true)
    expect(received.map(file => [file.name, file.type, file.size])).toEqual([['lighthouse-edited.png', 'image/png', 3]])
  })

  it('reports false when no composer is listening', () => {
    expect(sendToChat(document, new Blob(['png'], { type: 'image/png' }), 'x.png', transfer)).toBe(false)
  })

  it('uses the browser DataTransfer unless a factory is given', () => {
    const made = transfer()
    const DataTransferStub = vi.fn(function DataTransferStub() { return made })
    vi.stubGlobal('DataTransfer', DataTransferStub)
    const received = composer()
    expect(sendToChat(document, new Blob(['png'], { type: 'image/png' }), 'x.png')).toBe(true)
    expect(DataTransferStub).toHaveBeenCalledOnce()
    expect(received.map(file => file.name)).toEqual(['x.png'])
  })

  it('names the file after the source image', () => {
    expect(editedName('lighthouse.png')).toBe('lighthouse-edited.png')
    expect(editedName('photo.final.JPG')).toBe('photo.final-edited.png')
    expect(editedName('')).toBe('image-edited.png')
  })
})
