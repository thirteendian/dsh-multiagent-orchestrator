// 包契约测试：独立于 scripts/ 的「预言机」，只读 package.json 与磁盘，不导入 check-*.mjs 的期望。
//
// 覆盖（任务书第 6 条）：exports / files / engines / scripts / cordis.patch / dsh.client /
// 零运行时依赖；另外锁住 P1/P3 的两条硬约束：首版模型工具 0、Client 64 KiB 双预算。
//
// 未完成的产物（index.js、client.js、docs/、locale/、icon.svg）在整合前允许缺席：
// 默认对这些**存在性**断言记 skip 并给出原因；发布前用 `DMA_STRICT_PACKAGE=1 npm test`
// 变成硬失败（那时缺文件就是真缺陷）。契约本身的断言（字段值、范围、顺序）始终硬跑。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const STRICT = process.env.DMA_STRICT_PACKAGE === '1'

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

/** 发布包必须声明的 exports：key → target。 */
const EXPORTS = {
  '.': './index.js',
  './client': './client.js',
  './locale/*.json': './locale/*.json',
  './icon': './icon.svg',
}

/** npm pack 的 files 白名单必须覆盖的条目。 */
const FILES = [
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'src',
  'skills',
  'locale/*.json',
  'docs',
  'icon.svg',
  'README.md',
]

/** scripts 的机器契约（命令原文，防止有人在 package.json 里改道到别的脚本）。 */
const SCRIPTS = {
  'build:client': 'node scripts/build-client.mjs',
  'check:client': 'node scripts/check-client-size.mjs',
  'check:docs': 'node scripts/check-docs.mjs',
  'check:syntax': 'node scripts/check-syntax.mjs',
  'check:version': 'node scripts/check-version.mjs',
  test: 'node --test',
  prepack: 'npm run build:client',
}

const CHECK_ORDER = [
  'npm run check:syntax',
  'npm test',
  'npm run check:docs',
  'npm run check:version',
  'npm run build:client',
  'npm run check:client',
]

const exists = (rel) => existsSync(join(ROOT, rel))

/** files 白名单是否覆盖某个具体相对路径（支持 `dir/*.ext` 简单 glob）。 */
function filesCover(files, target) {
  return files.some((entry) => {
    const norm = String(entry).replace(/\\/g, '/')
    if (norm === target) return true
    if (norm.endsWith('/')) return target.startsWith(norm)
    if (norm.includes('*')) {
      const [prefix, suffix] = norm.split('*')
      return target.startsWith(prefix) && target.endsWith(suffix)
    }
    return target.startsWith(`${norm}/`)
  })
}

/** 递归列出目录里的 .js/.mjs（文件缺失时返回空，由 skip 逻辑负责）。 */
function listJs(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', 'coverage', 'test-output'].includes(entry.name)) continue
    const abs = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) listJs(abs, out)
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(abs)
  }
  return out
}

test('package 身份：名称、私有包、ESM', () => {
  assert.equal(pkg.name, '@local/dsh-multiagent-orchestrator')
  assert.equal(pkg.private, true, '本地插件必须 private，防止误发布到公共 registry')
  assert.equal(pkg.type, 'module', 'Host 侧保持纯 ESM')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
})

test('exports 映射与契约完全一致', () => {
  assert.ok(pkg.exports && typeof pkg.exports === 'object', 'package.json 必须声明 exports')
  for (const [key, target] of Object.entries(EXPORTS)) {
    assert.equal(pkg.exports[key], target, `exports["${key}"] 应为 ${target}`)
  }
  for (const target of Object.values(pkg.exports)) {
    assert.match(target, /^\.\//, `exports 目标必须是 "./..." 相对路径：${target}`)
  }
})

test('files 白名单覆盖 exports 目标（npm pack 不会漏文件）', () => {
  assert.ok(Array.isArray(pkg.files), 'package.json 必须声明 files 白名单')
  const files = pkg.files.map((entry) => String(entry).replace(/\\/g, '/'))
  for (const target of Object.values(EXPORTS)) {
    const rel = target.replace(/^\.\//, '')
    assert.ok(filesCover(files, rel), `files 未覆盖 exports 目标 ${target}`)
  }
})

test('files 覆盖必要文件且不夹带构建/依赖目录', () => {
  for (const entry of FILES) assert.ok(pkg.files.includes(entry), `files 缺少 "${entry}"`)
  const files = pkg.files.map((entry) => String(entry).replace(/\\/g, '/'))
  assert.equal(new Set(files).size, files.length, 'files 不应有重复项')
  for (const forbidden of ['node_modules', 'dist', '.git', 'coverage', 'test-output']) {
    assert.ok(!files.includes(forbidden), `files 不应包含 ${forbidden}`)
  }
})

test('engines 钉住运行时：node >= 22.15.0，dsh < 0.3.0-0', () => {
  assert.equal(pkg.engines?.node, '>=22.15.0')
  assert.equal(pkg.engines?.dsh, '>=0.2.2-rc.5 <0.3.0-0')
  assert.match(pkg.engines.node, /^>=\d+\.\d+\.\d+$/, 'node 范围应是显式下限')
  assert.match(pkg.engines.dsh, /^>=.+\s<0\.3\.0-0$/, 'dsh 必须有上界，避免跨大版本静默升级')
})

test('scripts 契约：构建/门禁/测试/prepack 命令未被改道', () => {
  for (const [name, command] of Object.entries(SCRIPTS)) {
    assert.equal(pkg.scripts?.[name], command, `scripts["${name}"] 应为 "${command}"`)
  }
  const check = pkg.scripts?.check ?? ''
  let cursor = -1
  for (const step of CHECK_ORDER) {
    const index = check.indexOf(step)
    assert.ok(index > cursor, `npm run check 必须按依赖顺序包含 "${step}"（语法→测试→文档→版本→构建→体积）`)
    cursor = index
  }
})

test('scripts 指向的本地脚本都存在', () => {
  for (const [name, command] of Object.entries(SCRIPTS)) {
    const match = command.match(/^node\s+(\S+)$/)
    // `node --test` 是内置 runner，没有本地脚本文件。
    if (!match || match[1].startsWith('-')) continue
    assert.ok(exists(match[1]), `scripts["${name}"] 指向的脚本不存在：${match[1]}`)
  }
})

test('cordis.patch.yml：dsh.bundle.patch 指向真实补丁且引用本包', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^\s*-\s*insert\s*:/m, '补丁需要 insert 指令')
  assert.match(patch, /id:\s*multiagent-orchestrator/, '补丁 id 缺失')
  const namePattern = new RegExp(`name:\\s*['"]?${pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?`)
  assert.match(patch, namePattern, '补丁必须引用 package.json 的包名')
  assert.ok(pkg.files.includes('cordis.patch.yml'), 'cordis.patch.yml 必须打进发布包')
})

test('dsh.client：Web 平台、立即注入、依赖对话 UI', () => {
  const client = pkg.dsh?.client
  assert.ok(client, 'package.json 必须声明 dsh.client')
  assert.equal(client.platform, 'web')
  assert.equal(client.immediately, true)
  assert.ok(Array.isArray(client.inject) && client.inject.length > 0, 'inject 必须是非空数组')
  assert.ok(client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
})

test('运行时依赖只包含声明配置 schema 所需的官方 Schemastery', () => {
  assert.deepEqual(pkg.dependencies ?? {}, { '@deepseek-ai/schemastery': '~3.19.0' })
  assert.deepEqual(pkg.optionalDependencies ?? {}, {}, '不允许 optionalDependencies')
  assert.deepEqual(pkg.peerDependencies ?? {}, {}, '不允许 peerDependencies（React 由宿主 loader 提供）')
  assert.equal(pkg.bundledDependencies, undefined)
  assert.equal(pkg.bundleDependencies, undefined)
  const dev = Object.keys(pkg.devDependencies ?? {})
  assert.deepEqual(dev, ['esbuild'], 'devDependencies 只允许 esbuild（构建期依赖）')
})

test('exports 不暴露工具入口（首版模型工具 0）', () => {
  assert.ok(!Object.hasOwn(pkg.exports, './tools'), '不要导出 ./tools')
  assert.ok(!Object.hasOwn(pkg.exports, './tool'), '不要导出 ./tool')
})

test('源码静态证据：没有注册新的模型可见工具', () => {
  const patterns = [
    /\btools\s*\.\s*register\s*\(/,
    /\bregisterTool\s*\(/,
    /\bdefineTool\s*\(/,
    /\baddTool\s*\(/,
  ]
  const files = [join(ROOT, 'index.js'), ...listJs(join(ROOT, 'src'))].filter((file) => {
    try {
      return statSync(file).isFile()
    } catch {
      return false
    }
  })
  const hits = []
  for (const file of files) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (/dma:allow-model-tool/.test(line)) return
        if (patterns.some((pattern) => pattern.test(line))) hits.push(`${file.replace(`${ROOT}/`, '')}:${index + 1}`)
      })
  }
  assert.deepEqual(hits, [], `首版不允许模型工具注册：${hits.join(', ')}`)
})

test('Client 双预算：64 KiB 原始 + 64 KiB gzip，超预算即失败', async (t) => {
  const budget = await import('../scripts/lib/client-budget.mjs')
  assert.equal(budget.CLIENT_RAW_LIMIT, 64 * 1024)
  assert.equal(budget.CLIENT_GZIP_LIMIT, 64 * 1024)
  assert.equal(budget.collectClientBudgetProblems({ raw: 64 * 1024, gzip: 64 * 1024 }).length, 0)
  assert.ok(budget.collectClientBudgetProblems({ raw: 64 * 1024 + 1, gzip: 1 }).length > 0)
  assert.ok(budget.collectClientBudgetProblems({ raw: 1, gzip: 64 * 1024 + 1 }).length > 0)
  assert.ok(budget.collectClientBudgetProblems({ raw: 0, gzip: 0 }).length > 0)

  if (!exists('client.js')) {
    if (STRICT) assert.fail('缺少 client.js（DMA_STRICT_PACKAGE=1）：先运行 npm run build:client')
    t.skip('client.js 未构建：先运行 npm run build:client')
    return
  }
  const raw = statSync(join(ROOT, 'client.js')).size
  const gzip = budget.gzipSize(readFileSync(join(ROOT, 'client.js')))
  const problems = budget.collectClientBudgetProblems({ raw, gzip })
  assert.deepEqual(problems, [], `client.js 超出预算：${budget.budgetSummary({ raw, gzip })}`)
})

test('发布前完整：exports/files 声明的产物都在磁盘上', (t) => {
  const exportTargets = Object.values(EXPORTS)
    .map((target) => target.replace(/^\.\//, ''))
    .filter((target) => !target.includes('*'))
  const missingExports = exportTargets.filter((target) => !exists(target))
  const missingFiles = FILES.filter((entry) => !entry.includes('*')).filter((entry) => !exists(entry))
  const missing = [...new Set([...missingExports, ...missingFiles])]
  if (missing.length > 0) {
    if (STRICT) assert.fail(`缺少发布产物：${missing.join('、')}（DMA_STRICT_PACKAGE=1 下这是硬失败）`)
    t.skip(`尚未整合完成：缺少 ${missing.join('、')}（client.js 由 npm run build:client 生成）`)
    return
  }
  assert.deepEqual(missing, [], `exports/files 声明的产物必须都在磁盘上：缺 ${missing.join('、')}`)
})
