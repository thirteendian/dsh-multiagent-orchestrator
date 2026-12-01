/**
 * Small, dependency-free view primitives used by the setup page.
 *
 * Only the Host React instance is used (`h` comes from the factory-provided
 * React). No UI kit import, no portal, no global DOM.
 */

export function createUi(h) {
  function Section({ id, title, description, actions, focusedRef, children }) {
    return h(
      'section',
      { className: 'dma-section', 'aria-labelledby': id, tabIndex: -1, ref: focusedRef },
      h(
        'div',
        { className: 'dma-section-head' },
        h(
          'div',
          { className: 'dma-header-main' },
          h('h3', { className: 'dma-section-title', id }, title),
          description ? h('p', { className: 'dma-section-desc' }, description) : null,
        ),
        actions ? h('div', { className: 'dma-actions' }, actions) : null,
      ),
      h('div', { className: 'dma-section-body' }, children),
    )
  }

  function Field({ label, htmlFor, hint, error, children }) {
    return h(
      'div',
      { className: 'dma-field' },
      h('label', { className: 'dma-field-label', htmlFor }, label),
      children,
      hint ? h('span', { className: 'dma-field-hint' }, hint) : null,
      error ? h('span', { className: 'dma-error-text' }, error) : null,
    )
  }

  function Banner({ tone = 'info', title, children, action }) {
    return h(
      'div',
      { className: `dma-banner dma-banner--${tone}` },
      title ? h('div', { className: 'dma-banner-title' }, title) : null,
      children ? h('div', { className: 'dma-banner-body' }, children) : null,
      action ? h('div', { className: 'dma-actions' }, action) : null,
    )
  }

  function Badge({ tone = 'neutral', children }) {
    return h('span', { className: `dma-badge dma-badge--${tone}` }, children)
  }

  function Empty({ children }) {
    return h('p', { className: 'dma-empty' }, children)
  }

  function Code({ children }) {
    return h('code', { className: 'dma-code' }, children)
  }

  function List({ items }) {
    if (!Array.isArray(items) || items.length === 0) return null
    return h('ul', { className: 'dma-list' }, items.map((item, index) => h('li', { key: `${index}-${String(item)}` }, item)))
  }

  return { Section, Field, Banner, Badge, Empty, Code, List }
}
