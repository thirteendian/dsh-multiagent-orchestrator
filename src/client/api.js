/**
 * Narrow HTTP client for the Host-owned setup route.
 *
 * The Host registers exactly one owner-only route at ENDPOINT and accepts the
 * fixed action set. Nothing here writes settings by itself: every mutating
 * call carries `confirm: true` plus a fresh client request id and (for apply)
 * the plan hash the user just saw.
 */
import { ENDPOINT } from './constants.js'
import { describeError } from './model.js'

export class HostHttpError extends Error {
  constructor(message, { status = null, code = null, details = null } = {}) {
    super(message)
    this.name = 'HostHttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function createClientRequestId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID()
    }
  } catch {
    // Older webviews may expose crypto without randomUUID; fall through.
  }
  return `dma-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failureMessage(data) {
  if (!isRecord(data)) return null
  const error = data.error
  if (typeof error === 'string' && error !== '') return error
  if (isRecord(error) && typeof error.message === 'string' && error.message !== '') return error.message
  if (typeof data.message === 'string' && data.message !== '') return data.message
  return null
}

function failureCode(data) {
  if (!isRecord(data) || !isRecord(data.error)) return null
  return typeof data.error.code === 'string' ? data.error.code : null
}

async function call(method, payload, signal) {
  const init = {
    method,
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    signal,
  }
  if (payload !== undefined && payload !== null) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(payload)
  }

  let response
  try {
    response = await fetch(ENDPOINT, init)
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    throw new HostHttpError(
      'Host HTTP 路由不可达。请确认插件已加载、DSH 已重启且页面与 Host 同源。',
      { details: describeError(error) },
    )
  }

  const text = await response.text().catch(() => '')
  let data = null
  if (text !== '') {
    try {
      data = JSON.parse(text)
    } catch {
      throw new HostHttpError(
        `Host 非 JSON（HTTP ${response.status}）：${text.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
        { status: response.status },
      )
    }
  }

  if (!response.ok) {
    const suffix = failureMessage(data)
    throw new HostHttpError(
      suffix === null ? `Host 路由返回 HTTP ${response.status}。` : `Host 路由返回 HTTP ${response.status}：${suffix}`,
      { status: response.status, code: failureCode(data), details: data },
    )
  }
  if (isRecord(data) && data.ok === false) {
    throw new HostHttpError(failureMessage(data) ?? 'Host 报告操作失败。', {
      status: response.status,
      code: failureCode(data),
      details: data,
    })
  }
  if (isRecord(data) && data.ok === true && Object.hasOwn(data, 'value')) return data.value
  return data
}

export function fetchDiagnostics(signal) {
  return call('GET', undefined, signal)
}

export function preview(body, signal) {
  return call('POST', { ...body, action: 'preview' }, signal)
}

export function apply(body, signal) {
  return call('POST', { ...body, action: 'apply' }, signal)
}

export function readback(body = {}, signal) {
  return call('POST', { ...body, action: 'readback' }, signal)
}

export function bind(body, signal) {
  return call('POST', { ...body, action: 'bind' }, signal)
}

export function snapshot(body, signal) {
  return call('POST', { ...body, action: 'snapshot' }, signal)
}

export { ENDPOINT }
