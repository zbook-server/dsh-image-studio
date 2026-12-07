/**
 * "Send to chat" (D9): hand an edited PNG to the open chat's composer. The
 * composer takes files only through ui-attachment's document-level `drop`
 * listener, which reads `dataTransfer.types` and `dataTransfer.files`, so
 * this dispatches a synthetic file drop on the document.
 */

/** The part of `DataTransfer` this module writes; the real one satisfies it. */
export interface FileTransfer {
  readonly items: { add(file: File): unknown }
}

/**
 * Attach one PNG to the composer by dropping it on the document.
 *
 * The result reports that a composer listened, not that it kept the file:
 * ui-attachment calls `preventDefault()` before it decides whether the view
 * accepts a drop, and the composer refuses files while it is busy, locked, or
 * showing a subagent view.
 * @param target - the document whose drop listener the composer installed.
 * @param png - image bytes.
 * @param name - the file name the composer shows.
 * @param makeTransfer - transfer factory; the browser's `DataTransfer` by default.
 * @returns true when a drop listener called `preventDefault()`; false when none did.
 */
export function sendToChat(
  target: Document,
  png: Blob,
  name: string,
  makeTransfer: () => FileTransfer = () => new DataTransfer(),
): boolean {
  const transfer = makeTransfer()
  transfer.items.add(new File([png], name, { type: 'image/png' }))
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

/**
 * The file name of an edited copy.
 * @param name - the source image's display name.
 * @returns `<name without extension>-edited.png`, or `image-edited.png` for an empty name.
 */
export function editedName(name: string): string {
  const base = name.trim().replace(/\.[a-z0-9]+$/iu, '')
  return `${base === '' ? 'image' : base}-edited.png`
}
