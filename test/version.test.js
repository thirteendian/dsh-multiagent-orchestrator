import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

import pkg from '../package.json' with { type: 'json' }
import { PLUGIN_VERSION } from '../src/version.js'
import {
  collectVersionProblems,
  compatVersionMarker,
  firstChangelogVersion,
  quotedSemverLiterals,
} from '../scripts/check-version.mjs'

const ROOT = new URL('..', import.meta.url)
const read = (relative) => readFileSync(new URL(relative, ROOT), 'utf8')

const changelog = read('CHANGELOG.md')
const compat = read('docs/COMPAT.md')
const indexSource = read('index.js')
const versionSource = read('src/version.js')

const pkgFixture = (version = '1.2.3') => ({
  version,
  engines: { node: '>=22.15.0', dsh: '>=0.2.2-rc.5 <0.3.0-0' },
})

const goodIndex = (version = '0.3.0') =>
  "import { PLUGIN_VERSION } from './src/version.js'\n" +
  `createSetupHttp({ version: PLUGIN_VERSION })\n// historical ${version} note\n`

const goodChangelog = '## 1.2.3 — 2026-12-02\n'
const goodCompat = '插件版本：`1.2.3`\n'

test('package, runtime, CHANGELOG, COMPAT, and index.js report one version', () => {
  assert.equal(pkg.version, '0.5.0')
  assert.equal(PLUGIN_VERSION, pkg.version, 'src/version.js must read package.json')
  assert.equal(firstChangelogVersion(changelog).version, pkg.version)
  assert.equal(compatVersionMarker(compat).version, pkg.version)

  assert.match(versionSource, /from '\.\.\/package\.json' with \{ type: 'json' \}/)
  assert.match(indexSource, /import \{ PLUGIN_VERSION \} from '\.\/src\/version\.js'/)
  assert.match(indexSource, /version: PLUGIN_VERSION/)
  assert.deepEqual(quotedSemverLiterals(indexSource), [])
});

test('collectVersionProblems accepts a coherent fixture', () => {
  assert.deepEqual(
    collectVersionProblems({
      pkg: pkgFixture(),
      runtimeVersion: '1.2.3',
      changelogText: goodChangelog,
      compatText: goodCompat,
      indexText: goodIndex(),
    }),
    [],
  );
});

test('runtime hardcoded version or missing export fails the gate', () => {
  const mismatched = collectVersionProblems({ pkg: pkgFixture(), runtimeVersion: '1.2.2' })
  assert.ok(mismatched.some((problem) => problem.includes('src/version.js 运行时版本 1.2.2')));
  const missing = collectVersionProblems({ pkg: pkgFixture(), runtimeVersion: undefined })
  assert.ok(missing.some((problem) => problem.includes('未导出运行时 PLUGIN_VERSION')))
});

test('CHANGELOG and COMPAT drift from package fail the gate', () => {
  const changelogDrift = collectVersionProblems({
    pkg: pkgFixture(),
    runtimeVersion: '1.2.3',
    changelogText: '## 1.2.2 — 2026-12-02\n',
    compatText: goodCompat,
    indexText: goodIndex(),
  })
  assert.ok(changelogDrift.some((problem) => problem.includes('CHANGELOG.md:1 版本 1.2.2')))

  const compatDrift = collectVersionProblems({
    pkg: pkgFixture(),
    runtimeVersion: '1.2.3',
    changelogText: goodChangelog,
    compatText: '插件版本：`1.2.1`\n',
    indexText: goodIndex(),
  })
  assert.ok(compatDrift.some((problem) => problem.includes('docs/COMPAT.md:1 版本 1.2.1')))

  const missingSources = collectVersionProblems({
    pkg: pkgFixture(),
    runtimeVersion: '1.2.3',
    changelogText: null,
    compatText: null,
    indexText: goodIndex(),
  })
  assert.ok(missingSources.some((problem) => problem.includes('缺少版本来源')))
});

test('index.js must import and use the runtime version, not a literal', () => {
  const literal = collectVersionProblems({
    pkg: pkgFixture(),
    runtimeVersion: '1.2.3',
    changelogText: goodChangelog,
    compatText: goodCompat,
    indexText: "createSetupHttp({ version: '1.2.3' })\n",
  })
  assert.ok(literal.some((problem) => problem.includes('index.js 未从')))
  assert.ok(literal.some((problem) => problem.includes('index.js:1=1.2.3')))

  const wiredButUnused = collectVersionProblems({
    pkg: pkgFixture(),
    runtimeVersion: '1.2.3',
    changelogText: goodChangelog,
    compatText: goodCompat,
    indexText: "import { PLUGIN_VERSION } from './src/version.js'\ncreateSetupHttp({})\n",
  })
  assert.ok(wiredButUnused.some((problem) => problem.includes('未把 version: 字段接到 PLUGIN_VERSION')))
});

test('the check:version script itself passes on the real tree', () => {
  const result = spawnSync(process.execPath, ['scripts/check-version.mjs'], {
    cwd: new URL('.', ROOT),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /\[check:version\] 通过：package\.json 0\.5\.0/)
  assert.match(result.stdout, /src\/version\.js PLUGIN_VERSION/)
})
