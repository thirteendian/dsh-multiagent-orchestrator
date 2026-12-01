/**
 * Owner-only HTTP adapter for the portable setup service.
 *
 * DSH's exact `connection.fetch.register` routes are already owner-only: only
 * the owning browser reaches the exact path, and every other principal gets a
 * 403 before this handler runs. This module therefore exposes exactly one
 * narrow path (`/api/multiagent-orchestrator`) and exactly five actions. It
 * never exposes a generic settings write and never registers a model-visible
 * tool.
 */

import {
  DEFAULT_MAX_BODY_BYTES,
  SETUP_ERROR_CODES,
  SetupError,
  createSetupService,
  httpStatusForCode,
} from './setup-service.js'

/** POST actions accepted by the route. */
export const SETUP_HTTP_ACTIONS = Object.freeze([
  'preview',
  'apply',
  'readback',
  'bind',
  'snapshot',
])

/** Exact route owned on the shared `/api` channel. */
export const DEFAULT_SETUP_HTTP_PATH = '/api/multiagent-orchestrator'

const ACTIONS = new Set(SETUP_HTTP_ACTIONS)
const API_PATH_PREFIX = '/api/'
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9._~-]+$/

function resolveSetupPath(value) {
  if (value === undefined) return DEFAULT_SETUP_HTTP_PATH
  if (typeof value !== 'string' || !value.startsWith(API_PATH_PREFIX) || value.endsWith('/')) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_INPUT, 'setup HTTP path must be an absolute /api/... endpoint', {
      path: value ?? null,
    })
  }
  const segments = value.slice(API_PATH_PREFIX.length).split('/')
  if (segments.some(segment => segment === ''
    || segment === '.'
    || segment === '..'
    || !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_INPUT, 'setup HTTP path contains an invalid endpoint segment', {
      path: value,
    })
  }
  return value
}

function requestPathname(request) {
  try {
    return new URL(request.url).pathname
  } catch (error) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_INPUT, 'request URL is invalid', {}, { cause: error })
  }
}

function isRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  })
}

function errorResponse(error) {
  const failure = error instanceof SetupError
    ? error
    : new SetupError(SETUP_ERROR_CODES.INTERNAL_ERROR, error instanceof Error ? error.message : String(error))
  return jsonResponse({
    ok: false,
    error: {
      code: failure.code,
      message: failure.message,
      details: failure.details,
    },
  }, failure.httpStatus)
}

function mediaTypeOf(request) {
  const raw = request.headers.get('content-type') ?? ''
  return raw.split(';')[0].trim().toLowerCase()
}

function isJsonMediaType(mediaType) {
  return mediaType === 'application/json' || /^application\/[^/]+\+json$/.test(mediaType)
}

/**
 * Read a buffered request body, refusing anything above `maxBodyBytes`.
 *
 * The platform also enforces a (much larger) cap, but this handler must not
 * rely on it: a self-contained 413 is part of the route contract and keeps a
 * malformed or oversized body from reaching `JSON.parse`.
 *
 * @param {Request} request
 * @param {number} maxBodyBytes
 * @returns {Promise<Uint8Array>}
 */
async function readRequestBody(request, maxBodyBytes) {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > maxBodyBytes) {
      throw new SetupError(SETUP_ERROR_CODES.PAYLOAD_TOO_LARGE, `request body exceeds ${maxBodyBytes} bytes`, {
        maxBodyBytes,
        contentLength: length,
      })
    }
  }
  if (request.body === null || request.body === undefined) return new Uint8Array(0)

  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value === undefined) continue
    total += value.byteLength
    if (total > maxBodyBytes) {
      try {
        await reader.cancel()
      } catch {
        // The response is already a 413; a cancellation failure adds nothing.
      }
      throw new SetupError(SETUP_ERROR_CODES.PAYLOAD_TOO_LARGE, `request body exceeds ${maxBodyBytes} bytes`, {
        maxBodyBytes,
        bytesRead: total,
      })
    }
    chunks.push(value)
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

async function readJsonBody(request, maxBodyBytes) {
  const mediaType = mediaTypeOf(request)
  if (!isJsonMediaType(mediaType)) {
    throw new SetupError(SETUP_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE, 'content-type must be application/json', {
      contentType: mediaType || null,
    })
  }
  const bytes = await readRequestBody(request, maxBodyBytes)
  if (bytes.byteLength === 0) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_JSON, 'request body must be a JSON object')
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch (error) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_JSON, 'request body is not valid UTF-8', {}, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_JSON, 'request body is not valid JSON', {}, { cause: error })
  }
  if (!isRecord(parsed)) {
    throw new SetupError(SETUP_ERROR_CODES.INVALID_INPUT, 'request body must be a JSON object')
  }
  return parsed
}

/**
 * Create the owner-only setup HTTP adapter.
 *
 * @param {{
 *   ctx?: Record<string, any>,
 *   setupService?: Record<string, any>,
 *   service?: Record<string, any>,
 *   setup?: Record<string, any>,
 *   usageHandler?: Function,
 *   snapshotUsage?: Function,
 *   snapshot?: Function,
 *   diagnosticsHandler?: Function,
 *   register?: Function,
 *   fetchRegistry?: Record<string, any>,
 *   path?: string,
 *   maxBodyBytes?: number,
 *   autoRegister?: boolean,
 *   logger?: {warn?: Function, error?: Function},
 *   settings?: Record<string, any>,
 *   llm?: Record<string, any>,
 *   agentDefaultModel?: Record<string, any>,
 *   configEditor?: Record<string, any>,
 *   agents?: Record<string, any>,
 *   sessions?: Record<string, any>,
 *   preflightTimeoutMs?: number,
 *   planTtlMs?: number,
 *   now?: Function,
 * }} [deps]
 */
export function createSetupHttp(deps = {}) {
  const ctx = deps.ctx ?? {}
  const service = deps.setupService
    ?? deps.service
    ?? deps.setup
    ?? createSetupService({ ...deps, ctx })
  const usageHandler = deps.usageHandler
    ?? deps.snapshotUsage
    ?? deps.snapshot
    ?? null
  const diagnosticsHandler = typeof deps.diagnosticsHandler === 'function'
    ? deps.diagnosticsHandler
    : null
  const path = resolveSetupPath(deps.path)
  const maxBodyBytes = Number.isInteger(deps.maxBodyBytes) && deps.maxBodyBytes > 0
    ? deps.maxBodyBytes
    : DEFAULT_MAX_BODY_BYTES
  const logger = deps.logger

  let disposeRoute = null
  let registrationPromise = null
  let registrationError = null

  function resolveStatus(result) {
    if (result !== null && typeof result === 'object' && result.ok === false) {
      return Number.isInteger(result.httpStatus)
        ? result.httpStatus
        : httpStatusForCode(result.error?.code ?? SETUP_ERROR_CODES.INTERNAL_ERROR)
    }
    return 200
  }

  async function dispatchPost(body, request) {
    const action = body.action
    if (typeof action !== 'string' || !ACTIONS.has(action)) {
      throw new SetupError(SETUP_ERROR_CODES.UNKNOWN_ACTION, `unknown action; expected one of: ${SETUP_HTTP_ACTIONS.join(', ')}`, {
        action: action ?? null,
        allowedActions: SETUP_HTTP_ACTIONS,
      })
    }

    if (action === 'preview') return await service.preview(body)
    if (action === 'apply') {
      const result = await service.apply(body)
      return { result, status: resolveStatus(result) }
    }
    if (action === 'readback') return service.readback()
    if (action === 'bind') return await service.bindCoordinator(body)

    // snapshot
    if (usageHandler === null) {
      throw new SetupError(SETUP_ERROR_CODES.SNAPSHOT_UNAVAILABLE, 'no usage snapshot handler is configured')
    }
    const snapshot = await usageHandler(body, request)
    return {
      ok: true,
      status: snapshot?.status ?? 'not_run',
      recorded: snapshot?.recorded === true || snapshot?.status === 'ok',
      action: 'snapshot',
      snapshot,
    }
  }

  async function handler(request) {
    try {
      if (request === null || typeof request !== 'object' || typeof request.method !== 'string') {
        throw new SetupError(SETUP_ERROR_CODES.INVALID_INPUT, 'invalid HTTP request')
      }
      const pathname = requestPathname(request)
      if (pathname !== path) {
        throw new SetupError(SETUP_ERROR_CODES.NOT_FOUND, `this route owns ${path}`, {
          path,
          requestPath: pathname,
        })
      }
      if (request.method === 'GET') {
        let readback
        try {
          readback = service.readback()
        } catch (error) {
          throw error instanceof SetupError
            ? error
            : new SetupError(SETUP_ERROR_CODES.READBACK_FAILED, error instanceof Error ? error.message : String(error), {}, { cause: error })
        }
        const extraDiagnostics = diagnosticsHandler === null
          ? {}
          : await diagnosticsHandler(request, readback)
        return jsonResponse({
          ...service.diagnostics(),
          ...(extraDiagnostics && typeof extraDiagnostics === 'object' ? extraDiagnostics : {}),
          path,
          readback,
        })
      }
      if (request.method !== 'POST') {
        return jsonResponse({
          ok: false,
          error: {
            code: SETUP_ERROR_CODES.INVALID_INPUT,
            message: `method ${request.method} is not supported`,
            details: { allowedMethods: ['GET', 'POST'] },
          },
        }, 405, { allow: 'GET, POST' })
      }

      const body = await readJsonBody(request, maxBodyBytes)
      const result = await dispatchPost(body, request)
      if (result !== null && typeof result === 'object' && result.result !== undefined && result.status !== undefined) {
        return jsonResponse(result.result, result.status)
      }
      return jsonResponse(result)
    } catch (error) {
      if (!(error instanceof SetupError)) logger?.error?.('setup-http: unhandled request failure', error)
      return errorResponse(error)
    }
  }

  function register() {
    // `connection` is provided asynchronously by the desktop Host. Resolve it
    // at each registration attempt instead of freezing an early `undefined`.
    const fetchRegistry = deps.fetchRegistry ?? ctx.connection?.fetch
    const registerFn = deps.register ?? fetchRegistry?.register
    if (typeof registerFn !== 'function') {
      throw new SetupError(SETUP_ERROR_CODES.TRANSPORT_UNAVAILABLE, 'connection.fetch.register is unavailable', {
        path,
      })
    }
    if (disposeRoute !== null) return disposeRoute
    if (registrationPromise !== null) return registrationPromise
    let registered
    try {
      registered = registerFn.call(fetchRegistry ?? undefined, {
        path,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: handler,
      })
    } catch (error) {
      registrationError = error
      throw new SetupError(SETUP_ERROR_CODES.TRANSPORT_UNAVAILABLE, `failed to register ${path}: ${error instanceof Error ? error.message : String(error)}`, {
        path,
      }, { cause: error })
    }
    if (typeof registered === 'function') {
      disposeRoute = registered
      registrationError = null
      return disposeRoute
    }
    if (registered !== null && typeof registered === 'object' && typeof registered.then === 'function') {
      registrationPromise = Promise.resolve(registered).then((disposer) => {
        if (typeof disposer === 'function') disposeRoute = disposer
        return disposer
      }, (error) => {
        registrationError = error
        throw error
      })
      return registrationPromise
    }
    // The real register() returns a disposer; tolerate a transport that
    // returns nothing rather than claiming a route that may not exist.
    registrationError = new Error('registration did not return a disposer')
    throw new SetupError(SETUP_ERROR_CODES.TRANSPORT_UNAVAILABLE, `registration for ${path} returned no disposer`, {
      path,
    })
  }

  if (deps.autoRegister !== false) {
    try {
      register()
    } catch (error) {
      // Keep the handler usable for tests and let the plugin report the
      // registration failure through `registrationError`.
      registrationError = error
    }
  }

  async function dispose() {
    let disposer = disposeRoute
    if (disposer === null && registrationPromise !== null) {
      try {
        disposer = await registrationPromise
      } catch {
        disposer = null
      }
    }
    disposeRoute = null
    registrationPromise = null
    if (typeof disposer === 'function') await disposer()
  }

  return Object.freeze({
    path,
    methods: Object.freeze(['GET', 'POST']),
    maxBodyBytes,
    handler,
    fetch: handler,
    service,
    register,
    dispose,
    get registered() {
      return disposeRoute !== null
    },
    get registrationError() {
      return registrationError
    },
  })
}
