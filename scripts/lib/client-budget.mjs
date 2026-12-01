// 客户端产物体积预算（PLAN P3 DoD：「建立 Client 初始体积预算 64 KiB；任何抬预算必须
// 记录原因、实测字节和删减替代方案」）。
//
// 为什么原始和 gzip 各有一份预算：
// - 平台按 `exports["./client"]` 原样 serve 根 `client.js`，首屏等待的是**压缩后**字节，
//   所以 gzip 是用户可感知的成本；原始字节是解析/白屏成本，也决定「有没有偷偷把 React 打进来」。
// - 任何一项超出都必须非零退出并打印**实测字节**，而不是只写一句「超预算」。
//
// 口径：只算根 `client.js`（sourcemap 不随页面加载，不计入）。首版不抬预算；要抬必须在
// 同一次改动里写明原因、实测字节和删减替代方案（见 check-client-size.mjs 头部与 README 限制节）。
import { gzipSync } from 'node:zlib'

export const KIB = 1024

/** 原始字节预算：64 KiB（65,536 B）。 */
export const CLIENT_RAW_LIMIT = 64 * KIB

/** gzip 字节预算：64 KiB（65,536 B）。 */
export const CLIENT_GZIP_LIMIT = 64 * KIB

/** 人类可读：`12,345 B（12.1 KiB）`。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'n/a'
  return `${bytes.toLocaleString('en-US')} B（${(bytes / KIB).toFixed(1)} KiB）`
}

/** gzip 压缩后字节数（level 9，和发布/加载口径一致）。 */
export function gzipSize(buffer) {
  return gzipSync(buffer, { level: 9 }).byteLength
}

/**
 * 纯函数：体积 → 问题清单（空数组 = 通过）。
 * 缺产物、空产物、原始超预算、gzip 超预算都返回可执行的信息（含实测字节）。
 */
export function collectClientBudgetProblems({
  raw = 0,
  gzip = 0,
  rawLimit = CLIENT_RAW_LIMIT,
  gzipLimit = CLIENT_GZIP_LIMIT,
} = {}) {
  if (!Number.isFinite(raw) || raw <= 0) {
    return ['client.js 不存在或为空：先运行 `npm run build:client`（prepack 会自动构建）']
  }
  const problems = []
  if (raw > rawLimit) {
    problems.push(
      `client.js 原始体积 ${formatBytes(raw)} 超出预算 ${formatBytes(rawLimit)}（多 ${formatBytes(raw - rawLimit)}）`,
    )
  }
  if (!Number.isFinite(gzip) || gzip <= 0) {
    problems.push('client.js 的 gzip 体积不可用（读取或压缩失败）')
  } else if (gzip > gzipLimit) {
    problems.push(
      `client.js gzip 体积 ${formatBytes(gzip)} 超出预算 ${formatBytes(gzipLimit)}（多 ${formatBytes(gzip - gzipLimit)}）`,
    )
  }
  return problems
}

/** 一行预算摘要：`原始 12,345 B（12.1 KiB）/ 64 KiB；gzip 4,567 B（4.5 KiB）/ 64 KiB`。 */
export function budgetSummary({ raw = 0, gzip = 0, rawLimit = CLIENT_RAW_LIMIT, gzipLimit = CLIENT_GZIP_LIMIT } = {}) {
  return `原始 ${formatBytes(raw)} / 预算 ${formatBytes(rawLimit)}；gzip ${formatBytes(gzip)} / 预算 ${formatBytes(gzipLimit)}`
}

/** 超预算时的统一建议（首版不抬预算）。 */
export const BUDGET_ADVICE =
  '回到预算内的办法：优先删重复渲染/收敛样式，确认没有把宿主已提供的 React 或第二套 UI 框架打进产物；' +
  '确要抬预算，必须在同一改动里写明原因、实测字节和删减替代方案（PLAN P3）。'
