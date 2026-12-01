// 包契约的单一事实来源：check-*.mjs 与 build-client.mjs 共用，避免脚本之间各写一套期望。
//
// test/package.test.js 刻意**不**导入这个模块，而是自己读 package.json 做独立断言——测试是
// 另一份「预言机」，不是实现的镜像；两边不一致时才有价值。
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

/** 必须存在的 exports 目标（顺序即文档中的展示顺序）。 */
export const REQUIRED_EXPORTS = {
  '.': './index.js',
  './client': './client.js',
  './locale/*.json': './locale/*.json',
  './icon': './icon.svg',
}

/** 打包必须覆盖的文件/目录（`npm pack` 的 files 白名单）。 */
export const REQUIRED_FILES = [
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

/** package.json scripts 的机器契约：命令必须指向真实脚本，且 check 串起全部门禁。 */
export const REQUIRED_SCRIPTS = {
  'build:client': 'node scripts/build-client.mjs',
  'check:client': 'node scripts/check-client-size.mjs',
  'check:docs': 'node scripts/check-docs.mjs',
  'check:syntax': 'node scripts/check-syntax.mjs',
  'check:version': 'node scripts/check-version.mjs',
  test: 'node --test',
  prepack: 'npm run build:client',
}

/** `npm run check` 必须按依赖顺序串起全部门禁（语法先于测试，构建先于体积）。 */
export const REQUIRED_CHECK_ORDER = [
  'npm run check:syntax',
  'npm test',
  'npm run check:docs',
  'npm run check:version',
  'npm run build:client',
  'npm run check:client',
]

/** 宿主（DSH Web）已提供的模块：构进 client.js 就是「第二套 React」或重复 UI 栈。 */
export const HOST_EXTERNALS = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  '@deepseek-ai/*',
]

/** 静态禁止的「新增模型可见工具」注册调用（首版：模型工具 0）。 */
export const TOOL_REGISTRATION_PATTERNS = [
  /\btools\s*\.\s*register\s*\(/,
  /\bregisterTool\s*\(/,
  /\bdefineTool\s*\(/,
  /\baddTool\s*\(/,
]

/** 已知构建产物（不落库、由 prepack 生成）；语法检查时缺失只提示，不算错。 */
export const GENERATED_ARTIFACTS = ['client.js']

/** 客户端源码约定（P3）。 */
export const CLIENT_ENTRY = 'src/client/index.js'
export const CLIENT_STYLES = 'src/client/styles.css'

/** 文档契约（PLAN P5）。 */
export const REQUIRED_DOCS = ['docs/COMPAT.md', 'docs/TESTING.md', 'docs/TOKEN-METRICS.md']

export function toPosix(path) {
  return path.split(sep).join('/')
}

export function relFrom(root, abs) {
  return toPosix(relative(root, abs))
}

export async function pathExists(abs) {
  try {
    await stat(abs)
    return true
  } catch {
    return false
  }
}

export async function isDirectory(abs) {
  try {
    return (await stat(abs)).isDirectory()
  } catch {
    return false
  }
}

/** 递归列出文件（跳过 node_modules/.git/dist/coverage 与符号链接，避免环）。 */
export async function walkFiles(dir, { out = [], skipDirs = ['node_modules', '.git', 'dist', 'coverage', 'test-output'] } = {}) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (skipDirs.includes(entry.name)) continue
    const abs = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) await walkFiles(abs, { out, skipDirs })
    else if (entry.isFile()) out.push(abs)
  }
  return out
}

export async function readPackage(root) {
  const text = await readFile(join(root, 'package.json'), 'utf8')
  return JSON.parse(text)
}

const JS_FILE = /\.(?:js|mjs|cjs)$/

/**
 * 收集「需要做语法检查」的 JS/MJS：package.files 展开 + Host 入口 + src + scripts。
 * 不存在的条目跳过（存在性由 check-docs / test/package.test.js 断言），返回相对 root 的 posix 路径。
 */
export async function collectPackageJsFiles(root, pkg) {
  const found = new Set()
  const addFile = (abs) => {
    const rel = relFrom(root, abs)
    if (JS_FILE.test(rel)) found.add(rel)
  }
  const addTree = async (abs) => {
    for (const file of await walkFiles(abs)) addFile(file)
  }

  for (const entry of Array.isArray(pkg.files) ? pkg.files : []) {
    const norm = String(entry).replace(/\\/g, '/')
    if (norm.includes('*')) {
      // 只支持 `dir/*.ext` / `dir/**` 这类简单前缀：退化为遍历目录（后缀过滤在 addFile 里做）。
      const dir = norm.slice(0, norm.indexOf('*')).replace(/\/+$/, '')
      if (dir !== '' && (await isDirectory(join(root, dir)))) await addTree(join(root, dir))
      continue
    }
    const abs = join(root, norm)
    if (!(await pathExists(abs))) continue
    if (await isDirectory(abs)) await addTree(abs)
    else addFile(abs)
  }

  // Host 入口（exports "." 的目标）与脚本目录不在 files 白名单里，但同样必须能解析。
  for (const extra of ['index.js', 'src', 'scripts']) {
    const abs = join(root, extra)
    if (await pathExists(abs)) {
      if (await isDirectory(abs)) await addTree(abs)
      else addFile(abs)
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b))
}

/** 静态扫描 Host 源码里的模型工具注册；返回命中行（无命中 = 模型工具 0 的静态证据）。 */
export async function scanModelToolRegistrations(root, files) {
  const hits = []
  for (const rel of files) {
    if (!rel.startsWith('src/') && rel !== 'index.js') continue
    const text = await readFile(join(root, rel), 'utf8')
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      if (!TOOL_REGISTRATION_PATTERNS.some((pattern) => pattern.test(line))) return
      if (/dma:allow-model-tool/.test(line)) return
      hits.push(`${rel}:${index + 1}  ${line.trim()}`)
    })
  }
  return hits
}
