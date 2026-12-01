#!/usr/bin/env node
// Client 构建：`src/client/index.js` → 根 `client.js`（prepack 生成，不入库）。
//
// 产物契约（DSH Web 宿主）：
//   `client.js` 是自执行 IIFE；它调用 `window.__ModuleLoader__.load({ id, factory })` 注册插件模块，
//   宿主把 `require` 传给 factory（React 等宿主模块由此取用）。因此：
//   - React / react-dom / @deepseek-ai/* 一律 external：绝不把第二套 React 打进产物（P3）；
//   - 入口的静态 `import` 被 esbuild 编译成 CommonJS 的 `require(...)`，落在 factory 内部，
//     所以 `import React from 'react'` 与 `require('react')` 两种写法都能被宿主解析；
//   - 入口必须 export default 插件对象、或 export default 接收 `require` 的工厂函数，
//     也可以只做命名导出（`apply`/`inject`）。入口不得自行调用 `__ModuleLoader__.load`
//     （注册由本脚本统一完成，重复注册会失败）。
//
// 样式：读取 `src/client/styles.css`，在内存中压缩后以 `define.__DMA_STYLES__`
// 注入为字符串常量，由 Client 在挂载时插入 `<style>`；不生成第二个 css 产物。
//
// 体积：构建成功后按 64 KiB 原始 + 64 KiB gzip 双预算自检（见 scripts/lib/client-budget.mjs）；
// 超预算非零退出并打印实测字节。`npm run check:client` 可对既有产物重复校验。
//
// 退出码：0 成功；1 缺源码/编译失败/产物自检失败/超预算。
import { build, transform } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUDGET_ADVICE,
  budgetSummary,
  collectClientBudgetProblems,
  gzipSize,
} from './lib/client-budget.mjs'
import {
  CLIENT_ENTRY,
  CLIENT_STYLES,
  HOST_EXTERNALS,
  pathExists,
  readPackage,
} from './lib/package-contract.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const OUT_FILE = 'client.js'
const IDENTIFIER = '__DMA_STYLES__'

/** 自注册检测：入口自己调用 loader 会与本脚本的包装重复注册。 */
const SELF_REGISTRATION = /__ModuleLoader__/

function log(message) {
  console.log(message)
}

function fail(message) {
  console.error(`[build:client] 失败：${message}`)
  process.exitCode = 1
}

function formatEsbuildError(error) {
  const details = Array.isArray(error?.errors) ? error.errors : []
  if (details.length === 0) return String(error?.message ?? error)
  return details
    .map((item) => {
      const where = item.location ? `${item.location.file}:${item.location.line}:${item.location.column}` : '(esbuild)'
      return `${where} ${item.text}`
    })
    .join('\n')
}

/** 把 esbuild 的 CommonJS 产物包进宿主 loader 的 factory（外层仍是 IIFE）。 */
export function wrapForModuleLoader(commonJsBody, id) {
  return [
    ';(function () {',
    '  var loader = typeof window !== "undefined" ? window.__ModuleLoader__ : void 0;',
    '  if (!loader || typeof loader.load !== "function") {',
    `    throw new Error(${JSON.stringify(`client.js（${id}）需要 DSH Web 宿主的 window.__ModuleLoader__`)});`,
    '  }',
    `  loader.load({ id: ${JSON.stringify(id)}, factory: function (require) {`,
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    commonJsBody,
    '    var entry = module.exports;',
    '    var plugin = entry && entry.__esModule && typeof entry.default !== "undefined" ? entry.default : entry;',
    '    if (typeof plugin === "function" && plugin.length >= 1) plugin = plugin(require);',
    '    return plugin === void 0 ? entry : plugin;',
    '  } });',
    '})();',
  ].map((line) => line.trim()).join('')
}

/**
 * 产物自检：返回问题清单（空数组 = 通过）。
 * 这些不是风格检查，而是「产物在浏览器里能不能被宿主加载」的硬条件。
 */
export function collectArtifactProblems({ text, id, inputs }) {
  const problems = []
  if (!Number.isFinite(text?.length) || text.length === 0) return ['产物为空']
  if (!text.includes('window.__ModuleLoader__')) problems.push('产物没有 __ModuleLoader__ 注册包装')
  if (!text.includes(JSON.stringify(id)) && !text.includes(id)) problems.push(`产物缺少插件 id ${id}`)
  if (/^\s*import\s/m.test(text) || /^\s*export\s/m.test(text)) {
    problems.push('产物仍含 ESM import/export（宿主 loader 只接受 IIFE/CJS 工厂）')
  }
  const reactInputs = (inputs ?? []).filter((input) => /(^|\/)node_modules\/(?:react|react-dom|scheduler)\//.test(input))
  if (reactInputs.length > 0) {
    problems.push(`产物打进了宿主 React（禁止）：${reactInputs.slice(0, 5).join(', ')}`)
  }
  if (/react-dom\.development|react\.production\.min/.test(text)) {
    problems.push('产物内含 React 运行时标记（第二套 React）')
  }
  return problems
}

async function main() {
  const pkg = await readPackage(ROOT)
  const id = pkg.name
  const entryPath = join(ROOT, CLIENT_ENTRY)
  const stylesPath = join(ROOT, CLIENT_STYLES)

  if (!(await pathExists(entryPath))) {
    fail(`缺少 ${CLIENT_ENTRY}（Client 入口未完成：需要 export default 插件对象或接收 require 的工厂）`)
    return
  }

  let styles
  try {
    styles = await readFile(stylesPath, 'utf8')
  } catch {
    fail(`缺少 ${CLIENT_STYLES}（样式经 define ${IDENTIFIER} 注入，未完成时先补齐再构建）`)
    return
  }
  try {
    styles = (await transform(styles, { loader: 'css', minify: true, legalComments: 'none' })).code.trim()
  } catch (error) {
    fail(`CSS 压缩失败\n${formatEsbuildError(error)}`)
    return
  }

  let result
  try {
    result = await build({
      entryPoints: [entryPath],
      outfile: join(ROOT, OUT_FILE),
      bundle: true,
      write: false,
      metafile: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      jsx: 'automatic',
      minify: true,
      charset: 'utf8',
      legalComments: 'none',
      sourcemap: process.env.CLIENT_SOURCEMAP === '1' ? 'external' : false,
      external: HOST_EXTERNALS,
      loader: { '.css': 'text' },
      define: { [IDENTIFIER]: JSON.stringify(styles) },
      logLevel: 'silent',
    })
  } catch (error) {
    const missingEntry = error?.errors?.some?.((item) => item?.location?.file?.endsWith(CLIENT_ENTRY))
    if (missingEntry) {
      fail(`缺少 ${CLIENT_ENTRY}（Client 入口未完成）`)
      return
    }
    fail(`esbuild 编译失败\n${formatEsbuildError(error)}`)
    return
  }

  const outFile = result.outputFiles?.find((file) => file.path.endsWith(`${OUT_FILE}`))
  if (!outFile) {
    fail(`esbuild 没有产出 ${OUT_FILE}`)
    return
  }

  let body = outFile.text
  // sourceMappingURL 注释必须留在文件末尾，否则包装代码会被注释掉。
  let sourceMapComment = ''
  const mapMatch = body.match(/\n\/\/# sourceMappingURL=[^\n]*\n?$/)
  if (mapMatch) {
    sourceMapComment = mapMatch[0]
    body = body.slice(0, mapMatch.index)
  }

  if (SELF_REGISTRATION.test(body)) {
    fail('入口不得自行调用 window.__ModuleLoader__.load：注册由构建脚本统一包装，重复注册会被宿主拒绝')
    return
  }
  if (!/module\.exports\s*=/.test(body)) {
    fail(`入口没有任何 ESM 导出：需要 export default 插件对象/工厂（或命名导出 apply/inject）；见 ${CLIENT_ENTRY}`)
    return
  }

  const text = wrapForModuleLoader(body, id) + sourceMapComment
  const inputs = Object.keys(result.metafile?.inputs ?? {})
  const problems = collectArtifactProblems({ text, id, inputs })
  if (problems.length > 0) {
    console.error('[build:client] 产物自检未通过：')
    for (const problem of problems) console.error(`- ${problem}`)
    process.exitCode = 1
    return
  }

  // 先把产物落盘，体积闸门失败时仍可人工检查实际字节。
  await writeFile(join(ROOT, OUT_FILE), text, 'utf8')
  if (sourceMapComment) {
    const mapFile = result.outputFiles?.find((file) => file.path.endsWith(`${OUT_FILE}.map`))
    if (mapFile) await writeFile(join(ROOT, `${OUT_FILE}.map`), mapFile.text, 'utf8')
  }

  const raw = Buffer.byteLength(text)
  const gzip = gzipSize(Buffer.from(text))
  log(`[build:client] 已生成 ${OUT_FILE}（${Object.keys(result.metafile?.outputs ?? {}).length} 个输出文件）`)
  log(`[build:client] ${budgetSummary({ raw, gzip })}`)

  const budgetProblems = collectClientBudgetProblems({ raw, gzip })
  if (budgetProblems.length > 0) {
    console.error('[build:client] 体积闸门未通过：')
    for (const problem of budgetProblems) console.error(`- ${problem}`)
    console.error(`[build:client] ${BUDGET_ADVICE}`)
    process.exitCode = 1
    return
  }

  // define/minify 会改写字符串的边界与转义，不能要求整段 CSS 原文逐字出现。
  // 同时检查稳定 style id 与首个 scoped class，避免“已注入但未被引用”。
  const cssProbe = styles.match(/\.dma-[a-z0-9-]+/)?.[0] ?? ''
  const styleUsed = text.includes('dma-setup-diagnostics-styles')
    && cssProbe.length >= 8
    && text.includes(cssProbe)
  if (!styleUsed) {
    log(`[build:client] 提示：产物未引用样式内容，${CLIENT_STYLES} 已注入但可能未被使用`)
  }
  log('[build:client] 通过')
}

if (process.argv[1] && process.argv[1].endsWith('build-client.mjs')) {
  await main()
}
