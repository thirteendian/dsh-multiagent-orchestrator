/**
 * Single runtime source of truth for the plugin version.
 *
 * The version is imported from package.json (JSON module attribute, Node
 * >=22.15.0 as declared in engines). Do not replace this with a literal: the
 * release gate scripts/check-version.mjs imports this module and compares it
 * with package.json, CHANGELOG.md, docs/COMPAT.md and index.js wiring.
 */
import packageJson from '../package.json' with { type: 'json' }

/** Runtime plugin version; same value as package.json `version`. */
export const PLUGIN_VERSION = packageJson.version
