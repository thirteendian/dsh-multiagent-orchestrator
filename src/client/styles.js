/**
 * Style injection.
 *
 * The build injects the CSS text through the `__DMA_STYLES__` define, so the
 * Client ships exactly one `<style>` element and no separate CSS asset. The
 * module stays safe when loaded outside a browser (tests, SSR): no document
 * means no-op.
 */
import { STYLE_ID } from './constants.js'

/* global __DMA_STYLES__ */
export const STYLE_TEXT = typeof __DMA_STYLES__ === 'string' ? __DMA_STYLES__ : ''

export function installStyles(doc = typeof document === 'undefined' ? null : document) {
  if (doc === null || typeof doc !== 'object') return () => {}
  let element = null
  try {
    element = doc.getElementById(STYLE_ID)
  } catch {
    element = null
  }
  const created = element === null
  if (element === null) {
    element = doc.createElement('style')
    element.id = STYLE_ID
    const parent = doc.head ?? doc.documentElement
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(element)
  }
  if (element.textContent !== STYLE_TEXT) element.textContent = STYLE_TEXT
  return () => {
    if (created && element.parentNode) element.parentNode.removeChild(element)
  }
}
