/** Stable identifiers shared by the Client entry, registration, and tests. */
export const CLIENT_ID = '@local/dsh-multiagent-orchestrator'

/** Slot owned by the plugin-manager bundle page; keyed by the bundle package name. */
export const SLOT_NAME = 'plugins.bundle.config'
export const SLOT_KEY = CLIENT_ID

/** Host-registered, owner-only setup route. */
export const ENDPOINT = '/api/multiagent-orchestrator'

/** One `<style>` element is enough; hot replacement updates its text. */
export const STYLE_ID = 'dma-setup-diagnostics-styles'

export const TOKEN_BUCKET_LABELS = Object.freeze({
  uncachedInput: '未缓存输入',
  cacheRead: '缓存读',
  cacheWrite: '缓存写',
  output: '输出',
})

export const ACTION_NAMES = Object.freeze(['preview', 'apply', 'readback', 'bind', 'snapshot'])
