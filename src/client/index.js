import { createClient } from './client.js'

/**
 * Build entry.
 *
 * `scripts/build-client.mjs` wraps the bundled CJS body in the browser module
 * loader's `load({ id, factory })` registration and calls this default export
 * with the loader `require`. Keep this module free of any direct loader call:
 * the wrapper owns registration, and a second call would fail the build.
 */
export default function loadClient(require) {
  return createClient(require)
}
