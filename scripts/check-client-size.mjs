#!/usr/bin/env node
// 客户端体积闸门：对既有根 `client.js` 复检 64 KiB 原始 / 64 KiB gzip 双预算。
//
// 为什么要独立成脚本：`prepack` 会重建产物，但 CI 与 `npm run check` 也需要在**不重建**的
// 情况下拒绝超预算产物（例如别处手改 client.js、或构建参数漂移）。构建脚本自带同一套闸门，
// 这里只读文件，不触发 esbuild。
//
// 口径：只算 exports["./client"] 指向的 client.js；sourcemap 不随页面加载，不计入。
// 抬预算的纪律见 scripts/lib/client-budget.mjs 头部（原因 + 实测字节 + 删减替代方案）。
//
// 退出码：0 在预算内；1 产物缺失/为空/超预算（打印实测字节）。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUDGET_ADVICE,
  CLIENT_GZIP_LIMIT,
  CLIENT_RAW_LIMIT,
  budgetSummary,
  collectClientBudgetProblems,
  formatBytes,
  gzipSize,
} from './lib/client-budget.mjs'
import { readPackage } from './lib/package-contract.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 从 package.json 的 exports["./client"] 解析产物路径（契约漂移时直接报错）。 */
export function resolveClientArtifact(pkg) {
  const target = pkg?.exports?.['./client']
  if (typeof target !== 'string' || !target.startsWith('./')) {
    return { error: 'package.json exports["./client"] 缺失或不是 "./..." 相对路径' }
  }
  return { path: join(ROOT, target) }
}

async function main() {
  const pkg = await readPackage(ROOT)
  const artifact = resolveClientArtifact(pkg)
  if (artifact.error) {
    console.error(`[check:client] ${artifact.error}`)
    process.exitCode = 1
    return
  }

  let buffer
  try {
    buffer = await readFile(artifact.path)
  } catch {
    console.error('[check:client] 未通过：client.js 不存在。先运行 `npm run build:client`（prepack 会自动构建）。')
    console.error(
      `[check:client] 预算：原始 ${formatBytes(CLIENT_RAW_LIMIT)}，gzip ${formatBytes(CLIENT_GZIP_LIMIT)}`,
    )
    process.exitCode = 1
    return
  }

  const raw = buffer.byteLength
  const gzip = raw > 0 ? gzipSize(buffer) : 0
  console.log(`[check:client] ${budgetSummary({ raw, gzip })}`)

  const problems = collectClientBudgetProblems({ raw, gzip })
  if (problems.length > 0) {
    console.error('[check:client] 未通过：')
    for (const problem of problems) console.error(`- ${problem}`)
    console.error(`[check:client] ${BUDGET_ADVICE}`)
    process.exitCode = 1
    return
  }
  console.log('[check:client] 通过')
}

if (process.argv[1] && process.argv[1].endsWith('check-client-size.mjs')) {
  await main()
}
