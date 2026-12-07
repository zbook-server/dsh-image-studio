/**
 * The editor's stylesheet. The class map comes from `ImageStudio.module.css`
 * (CSS modules); its compiled text is added to the page as one `<style>`
 * element while the plugin runs, as upstream's UI-plugin guide asks of an
 * out-of-tree client module (styles registered in `apply`, removed on
 * disposal).
 */
import cssText from './ImageStudio.module.css?inline'

/**
 * Add the stylesheet to `document`.
 * @param document - the page.
 * @returns the disposer that removes it.
 */
export function mountStyles(document: Document): () => void {
  const element = document.createElement('style')
  element.dataset.dshImageStudio = ''
  element.textContent = cssText
  document.head.append(element)
  return () => { element.remove() }
}
