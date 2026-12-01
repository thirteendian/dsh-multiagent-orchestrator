/**
 * Single-page setup & diagnostics view.
 *
 * Behaviour contract:
 * - mounted = visible; unmount aborts the in-flight GET and never polls;
 * - a failed read keeps the previous diagnostics on screen and shows the error;
 * - every mutation is previewed first, applied only with an explicit checkbox
 *   plus the plan hash from that preview, then verified with a readback;
 * - creating a coordinator Session calls `remote.session.create`, then the Host
 *   HTTP `bind`; entering the Session is offered only after bind succeeded.
 */
import { TOKEN_BUCKET_LABELS } from './constants.js'
import {
  apply as apiApply,
  bind as apiBind,
  createClientRequestId,
  fetchDiagnostics,
  preview as apiPreview,
  readback as apiReadback,
  snapshot as apiSnapshot,
} from './api.js'
import {
  buildApplyPayload,
  buildBindPayload,
  buildPreviewPayload,
  buildSnapshotPayload,
  catalogFailures,
  describeError,
  extractDiagnostics,
  formFromDiagnostics,
  formatCount,
  formatValue,
  normalizeApply,
  normalizeBind,
  normalizePreview,
  normalizeReadback,
  normalizeSnapshot,
  routeLabel,
  sessionImpactNotice,
  validateForm,
  validateSnapshotInput,
} from './model.js'
import { createRouteEditor } from './route-editor.js'
import { createSessionUsageCollector } from './session-usage.js'
import { installStyles } from './styles.js'
import { createUi } from './ui.js'

const BUSY_LABELS = Object.freeze({
  refresh: '正在读取诊断…',
  preview: '正在预览变更…',
  apply: '正在写入并回读…',
  readback: '正在回读…',
  bind: '正在创建并绑定 Session…',
  'snapshot-start': '正在采集 usage 并记录开始快照…',
  'snapshot-end': '正在采集 usage 并记录结束快照…',
})

const SNAPSHOT_FIELDS = [
  {
    key: 'snapshotArm',
    label: 'Arm',
    id: 'dma-snapshot-arm',
    hint: 'A / A2 / B 对照。',
    options: [
      ['', '未标注'],
      ['A', 'A'],
      ['A2', 'A2'],
      ['B', 'B'],
    ],
  },
  { key: 'snapshotFixture', label: 'Fixture', id: 'dma-snapshot-fixture', placeholder: '例如 fixture-01' },
  { key: 'snapshotScenario', label: 'Scenario', id: 'dma-snapshot-scenario', placeholder: '例如 S1…S5' },
  {
    key: 'snapshotReplicate',
    label: 'Replicate',
    id: 'dma-snapshot-replicate',
    hint: '可选，第几次重复。',
    numeric: true,
    placeholder: '例如 1',
  },
  { key: 'snapshotWave', label: 'Wave', id: 'dma-snapshot-wave', placeholder: '例如 baseline / lock' },
  {
    key: 'snapshotAcceptedDeliveries',
    label: 'acceptedDeliveries',
    id: 'dma-snapshot-accepted',
    hint: '必填；0 表示无交付，per-delivery 为 not_run。',
    numeric: true,
    placeholder: '例如 5',
  },
  {
    key: 'snapshotRedispatches',
    label: 'redispatches（可选）',
    id: 'dma-snapshot-redispatches',
    numeric: true,
    placeholder: '可不填',
  },
  {
    key: 'snapshotWorkerFailures',
    label: 'workerFailures（可选）',
    id: 'dma-snapshot-worker-failures',
    numeric: true,
    placeholder: '可不填',
  },
  {
    key: 'snapshotRootRequests',
    label: 'rootRequests（可选）',
    id: 'dma-snapshot-root-requests',
    numeric: true,
    placeholder: '可不填',
  },
  {
    key: 'snapshotRootRawToolResultReads',
    label: 'rootRawToolResultReads（可选）',
    id: 'dma-snapshot-raw-reads',
    numeric: true,
    placeholder: '可不填',
  },
]

function getService(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(name)
    return ctx ? ctx[name] : undefined
  } catch {
    return undefined
  }
}

function initialState() {
  return {
    load: 'loading',
    loadError: null,
    diagnostics: null,
    catalog: null,
    catalogStatus: 'idle',
    catalogError: null,
    form: formFromDiagnostics(null),
    dirty: false,
    busy: null,
    actionError: null,
    actionNotice: '',
    preview: null,
    previewKey: null,
    pendingApply: null,
    advancedOpen: false,
    applyResult: null,
    readbackResult: null,
    newSessionId: null,
    bindResult: null,
    sessionEntered: false,
    snapshotArm: '',
    snapshotFixture: '',
    snapshotScenario: '',
    snapshotReplicate: '',
    snapshotWave: '',
    snapshotAcceptedDeliveries: '',
    snapshotRedispatches: '',
    snapshotWorkerFailures: '',
    snapshotRootRequests: '',
    snapshotRootRawToolResultReads: '',
    snapshotResult: null,
    focusTarget: null,
  }
}

async function openSessionWithRetry(openSession, sessionId) {
  let lastError = null
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await openSession(sessionId)
      return
    } catch (error) {
      lastError = error
      const message = describeError(error)
      const retryable = /unknown session/i.test(message)
      if (!retryable || attempt === 3) break
      await new Promise((resolve) => {
        if (typeof setTimeout === 'function') setTimeout(resolve, 120 * attempt)
        else resolve()
      })
    }
  }
  throw lastError
}

function samePreviewKey(payload) {
  return JSON.stringify(payload)
}

export function createSetupPage(React, ctx) {
  const { useCallback, useEffect, useRef, useState } = React
  const h = React.createElement
  const ui = createUi(h)
  const { Section, Field, Banner, Badge, Empty, Code, List } = ui
  const { RouteEditor } = createRouteEditor(h, ui)

  function KeyValue({ label, value }) {
    return h(
      'div',
      { className: 'dma-inline' },
      h('span', { className: 'dma-field-label' }, label),
      h('span', { className: 'dma-code dma-route-value' }, formatValue(value)),
    )
  }

  function StateBadge({ state, children }) {
    const tone = state === 'ok' ? 'ok' : state === 'fail' ? 'error' : state === 'info' ? 'brand' : 'warn'
    return h(Badge, { tone }, children ?? state)
  }

  function UsageTable({ usage }) {
    const bucketKeys = Object.keys(TOKEN_BUCKET_LABELS)
    const head = h(
      'thead',
      null,
      h(
        'tr',
        null,
        h('th', { scope: 'col' }, '范围'),
        bucketKeys.map((key) => h('th', { key, scope: 'col', className: 'dma-num' }, TOKEN_BUCKET_LABELS[key])),
        h('th', { scope: 'col', className: 'dma-num' }, '合计'),
        h('th', { scope: 'col', className: 'dma-num' }, '请求数'),
      ),
    )
    const rows = [
      { key: 'root', label: '协调者（root）', value: usage.root, requests: usage.counts.rootRequests },
      { key: 'workers', label: 'Worker', value: usage.workers, requests: null },
      { key: 'system', label: '系统合计', value: usage.system, requests: null },
    ]
    return h(
      'div',
      { className: 'dma-table-wrap' },
      h(
        'table',
        { className: 'dma-table' },
        h('caption', { className: 'dma-sr-only' }, '四类 token 摘要'),
        head,
        h(
          'tbody',
          null,
          rows.map((row) => {
            if (!row.value) {
              return h(
                'tr',
                { key: row.key },
                h('th', { scope: 'row' }, row.label),
                h('td', { colSpan: bucketKeys.length + 2, className: 'dma-caption' }, 'Host 未返回该范围'),
              )
            }
            if (row.value.status !== 'ok') {
              return h(
                'tr',
                { key: row.key },
                h('th', { scope: 'row' }, row.label),
                h('td', { colSpan: bucketKeys.length + 2, className: 'dma-warn-text' }, `not_run：${row.value.reason ?? '数据不可用'}`),
              )
            }
            return h(
              'tr',
              { key: row.key },
              h('th', { scope: 'row' }, row.label),
              bucketKeys.map((key) => h('td', { key, className: 'dma-num' }, formatCount(row.value.buckets[key]))),
              h('td', { className: 'dma-num' }, formatCount(row.value.total)),
              h('td', { className: 'dma-num' }, formatCount(row.requests)),
            )
          }),
        ),
      ),
    )
  }

  function SetupPage() {
    const [state, setState] = useState(initialState)
    const stateRef = useRef(state)
    stateRef.current = state
    const previewRef = useRef(null)
    const applyRef = useRef(null)
    const readbackRef = useRef(null)
    const bindRef = useRef(null)
    const snapshotRef = useRef(null)
    const controllerRef = useRef(null)
    const mountedRef = useRef(true)

    const update = useCallback((partial) => {
      setState((previous) => ({ ...previous, ...partial }))
    }, [])

    const refresh = useCallback(
      async (initial) => {
        if (controllerRef.current) controllerRef.current.abort()
        const controller = new AbortController()
        controllerRef.current = controller
        const before = stateRef.current
        const firstLoad = initial && before.diagnostics === null
        update({
          busy: firstLoad ? null : 'refresh',
          load: firstLoad ? 'loading' : before.load,
          loadError: null,
        })
        try {
          const raw = await fetchDiagnostics(controller.signal)
          if (!mountedRef.current) return
          const diagnostics = extractDiagnostics(raw)
          const dirty = stateRef.current.dirty
          update({ diagnostics, load: 'ready', loadError: null, busy: null })
          if (!dirty) update({ form: formFromDiagnostics(diagnostics), dirty: false })
          else update({ actionNotice: '已读取最新诊断；表单保留你未提交的修改。' })
        } catch (error) {
          if (error && error.name === 'AbortError') return
          if (!mountedRef.current) return
          update({
            load: stateRef.current.diagnostics ? 'ready' : 'error',
            loadError: describeError(error),
            busy: null,
          })
        }
      },
      [update],
    )

    useEffect(() => {
      mountedRef.current = true
      void refresh(true)

      let active = true
      const remote = getService(ctx, 'remote')
      const session = remote ? remote.session : undefined
      if (session && typeof session.modelCatalog === 'function') {
        update({ catalogStatus: 'loading' })
        Promise.resolve()
          .then(() => session.modelCatalog())
          .then((result) => {
            if (!active) return
            if (result && result.ok === false) {
              update({ catalogStatus: 'error', catalogError: describeError(result.error) })
              return
            }
            update({ catalog: result && result.ok === true ? result.value : result, catalogStatus: 'ready', catalogError: null })
          })
          .catch((error) => {
            if (active) update({ catalogStatus: 'error', catalogError: describeError(error) })
          })
      } else {
        update({ catalogStatus: 'unavailable' })
      }

      return () => {
        active = false
        mountedRef.current = false
        if (controllerRef.current) controllerRef.current.abort()
      }
    }, [refresh, update])

    useEffect(() => {
      const target = state.focusTarget
      if (!target) return
      if ((target === 'readback' || target === 'snapshot') && !state.advancedOpen) {
        setState((previous) => (previous.focusTarget === target ? { ...previous, advancedOpen: true } : previous))
        return
      }
      const refs = {
        preview: previewRef,
        apply: applyRef,
        readback: readbackRef,
        bind: bindRef,
        snapshot: snapshotRef,
      }
      const node = refs[target] ? refs[target].current : null
      if (node && typeof node.focus === 'function') node.focus()
      setState((previous) => (previous.focusTarget === target ? { ...previous, focusTarget: null } : previous))
    }, [state.focusTarget, state.advancedOpen])

    function patchForm(partial) {
      setState((previous) => ({
        ...previous,
        form: { ...previous.form, ...partial },
        dirty: true,
        actionError: null,
        preview: null,
        previewKey: null,
        pendingApply: null,
        actionNotice: '表单已变更；请重新点「应用并验证」。',
      }))
    }

    async function runPreview() {
      const form = stateRef.current.form
      const errors = validateForm(form)
      if (errors.length > 0) {
        update({ actionError: errors.join(' '), actionNotice: '' })
        return
      }
      update({ busy: 'preview', actionError: null, actionNotice: BUSY_LABELS.preview })
      try {
        const payload = buildPreviewPayload(form)
        const preview = normalizePreview(await apiPreview(payload))
        if (!mountedRef.current) return
        const actionable =
          preview.status === 'ready'
          && Boolean(preview.planHash)
          && preview.canApply === true
          && preview.changed !== false
        update({
          busy: null,
          preview,
          previewKey: samePreviewKey(payload),
          pendingApply: actionable
            ? { planHash: preview.planHash, clientRequestId: createClientRequestId() }
            : null,
          actionNotice:
            preview.status === 'ready'
              ? preview.changed === false
                ? '预览完成：当前已是最新。'
                : '预览完成；请核对后确认写入。'
              : '预览失败。',
          actionError: preview.status === 'error' ? preview.error : null,
          focusTarget: 'preview',
        })
      } catch (error) {
        update({ busy: null, actionNotice: '', actionError: describeError(error) })
      }
    }

    async function runApply() {
      const current = stateRef.current
      const currentPreview = current.preview
      const pending = current.pendingApply
      if (!currentPreview || currentPreview.status !== 'ready' || !currentPreview.planHash) {
        update({ actionError: '没有可应用的预览计划。' })
        return
      }
      if (!currentPreview.canApply) {
        update({ actionError: '预览结果不可应用（存在阻断项）。' })
        return
      }
      if (!pending || pending.planHash !== currentPreview.planHash) {
        update({ actionError: '请先点「应用并验证」生成可确认的计划。' })
        return
      }
      if (current.previewKey !== samePreviewKey(buildPreviewPayload(current.form))) {
        update({
          actionError: '表单在预览之后发生了变化，请重新预览。',
          preview: null,
          previewKey: null,
          pendingApply: null,
        })
        return
      }
      update({ busy: 'apply', actionError: null, actionNotice: BUSY_LABELS.apply })
      try {
        const result = normalizeApply(
          await apiApply(
            buildApplyPayload({
              ...current.form,
              planHash: pending.planHash,
              clientRequestId: pending.clientRequestId,
            }),
          ),
        )
        if (!mountedRef.current) return
        if (!result.confirmed) {
          update({
            busy: null,
            applyResult: result,
            focusTarget: 'apply',
            actionNotice: '',
            actionError: result.error ?? 'Host 未确认应用；请查看返回与回滚。',
          })
          return
        }
        const readback = result.readback
        const noOp = result.status === 'no-op' || result.status === 'noop' || result.status === 'unchanged'
          || result.raw.noOp === true
        update({
          busy: null,
          applyResult: result,
          preview: null,
          previewKey: null,
          pendingApply: null,
          focusTarget: 'apply',
          actionNotice:
            noOp
              ? '已是最新，之后的新对话使用当前设置。'
              : !readback.present
                ? '写入完成，但 Host 未返回回读结果。'
                : readback.matched === false
                  ? '写入完成，但 Host 回读未匹配；请查看回读。'
                  : '写入完成，Host 已完成回读校验。之后的新对话默认生效。',
          actionError: null,
        })
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : null
        if (code === 'PLAN_STALE' || code === 'PLAN_MISMATCH' || code === 'PLAN_UNKNOWN' || code === 'PLAN_EXPIRED') {
          update({
            busy: null,
            preview: null,
            previewKey: null,
            pendingApply: null,
            actionError: null,
            actionNotice: '计划已过期或设置已改动，正在重新预览…',
          })
          await runPreview()
          return
        }
        update({
          busy: null,
          actionNotice: '写入未完成；重试将复用同一 id 与 planHash。',
          actionError: describeError(error),
        })
      }
    }

    async function runReadback() {
      update({ busy: 'readback', actionError: null, actionNotice: BUSY_LABELS.readback, advancedOpen: true })
      try {
        const readback = normalizeReadback(await apiReadback({}))
        if (!mountedRef.current) return
        update({
          busy: null,
          readbackResult: readback,
          actionNotice:
            readback.matched === true
              ? '回读匹配。'
              : readback.matched === false
                ? '回读不匹配。'
                : '回读完成；Host 未报告是否匹配。',
          focusTarget: 'readback',
        })
      } catch (error) {
        update({ busy: null, actionNotice: '', actionError: describeError(error) })
      }
    }

    async function createAndBind() {
      const remote = getService(ctx, 'remote')
      const sessionApi = remote ? remote.session : undefined
      if (!sessionApi || typeof sessionApi.create !== 'function') {
        update({
          actionError:
            '当前无法新建 Session：remote.session.create 不可用；本页不会伪称已创建。',
        })
        return
      }
      const form = stateRef.current.form
      update({
        busy: 'bind',
        actionError: null,
        actionNotice: '正在创建 Session…',
        bindResult: null,
        newSessionId: null,
        sessionEntered: false,
      })
      let sessionId = null
      try {
        const created = await sessionApi.create({})
        if (!created || created.ok === false) {
          throw new Error(created && created.error ? describeError(created.error) : 'Host 拒绝了 session.create')
        }
        sessionId = created.ok === true ? created.value && created.value.sessionId : created.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('session.create 未返回 sessionId')
      } catch (error) {
        update({ busy: null, actionNotice: '', actionError: `新建 Session 失败：${describeError(error)}` })
        return
      }
      update({ newSessionId: sessionId, actionNotice: 'Session 已创建，正在 HTTP bind 协调者路由…' })
      try {
        const result = normalizeBind(
          await apiBind(
            buildBindPayload({
              sessionId,
              coordinatorRoute: form.coordinatorRoute,
              clientRequestId: createClientRequestId(),
            }),
          ),
        )
        if (!mountedRef.current) return
        update({ busy: null, bindResult: result, focusTarget: 'bind' })
        if (result.bound) {
          update({ actionNotice: 'Session 已创建并绑定；成功后才可进入。', actionError: null })
        } else {
          update({
            actionNotice: '',
            actionError: `Session 已创建（${sessionId}），但绑定未确认：${result.message ?? result.status ?? 'Host 未返回 bound'}。不要进入该 Session。`,
          })
        }
      } catch (error) {
        update({
          busy: null,
          actionNotice: '',
          actionError: `Session 已创建（${sessionId}），但绑定失败：${describeError(error)}。不要进入该 Session。`,
        })
      }
    }

    async function enterSession() {
      const current = stateRef.current
      if (!current.newSessionId || !current.bindResult || !current.bindResult.bound) {
        update({ actionError: '只有绑定成功后才能进入 Session。' })
        return
      }
      const workspace = getService(ctx, 'uiWorkspace')
      if (!workspace || typeof workspace.openSession !== 'function') {
        update({
          actionError: `无法自动打开；请在会话列表手动打开 ${current.newSessionId}。`,
        })
        return
      }
      update({ busy: 'bind', actionError: null, actionNotice: '正在切换到新 Session…' })
      try {
        await openSessionWithRetry((id) => workspace.openSession(id), current.newSessionId)
        if (!mountedRef.current) return
        update({ busy: null, sessionEntered: true, actionNotice: '已切换到新 Session。' })
      } catch (error) {
        update({
          busy: null,
          actionNotice: '',
          actionError: `打开 Session 失败：${describeError(error)}；可在会话列表手动打开 ${current.newSessionId}。`,
        })
      }
    }

    async function recordSnapshot(phase) {
      const current = stateRef.current
      if (current.busy) return
      const validation = validateSnapshotInput({
        acceptedDeliveries: current.snapshotAcceptedDeliveries,
        redispatches: current.snapshotRedispatches,
        workerFailures: current.snapshotWorkerFailures,
        rootRequests: current.snapshotRootRequests,
        rootRawToolResultReads: current.snapshotRootRawToolResultReads,
        replicate: current.snapshotReplicate,
        arm: current.snapshotArm,
      })
      if (validation.errors.length > 0) {
        update({
          actionError: `快照未提交：${validation.errors.join(' ')}`,
          actionNotice: '',
          focusTarget: 'snapshot',
        })
        return
      }
      const busyKey = phase === 'end' ? 'snapshot-end' : 'snapshot-start'
      update({ busy: busyKey, actionError: null, actionNotice: BUSY_LABELS[busyKey] })
      let evidence
      try {
        evidence = await createSessionUsageCollector(getService(ctx, 'sessions')).collect()
      } catch (error) {
        if (!mountedRef.current) return
        update({
          busy: null,
          actionNotice: '',
          actionError: `usage 证据采集失败，未提交快照：${describeError(error)}`,
          focusTarget: 'snapshot',
        })
        return
      }
      try {
        const result = normalizeSnapshot(
          await apiSnapshot(
            buildSnapshotPayload({
              phase,
              arm: current.snapshotArm,
              fixture: current.snapshotFixture,
              scenario: current.snapshotScenario.trim(),
              replicate: validation.replicate,
              wave: current.snapshotWave.trim(),
              acceptedDeliveries: validation.counts.acceptedDeliveries,
              redispatches: validation.counts.redispatches,
              workerFailures: validation.counts.workerFailures,
              rootRequests: validation.counts.rootRequests,
              rootRawToolResultReads: validation.counts.rootRawToolResultReads,
              root: evidence.root,
              workers: evidence.workers,
              clientRequestId: createClientRequestId(),
            }),
          ),
        )
        if (!mountedRef.current) return
        update({
          busy: null,
          snapshotResult: result,
          actionNotice: result.recorded ? `${phase === 'start' ? '开始' : '结束'}快照已记录。` : 'Host 未确认快照记录。',
          actionError: result.recorded ? null : result.message ?? '快照未被确认记录，请查看返回。',
          focusTarget: 'snapshot',
        })
      } catch (error) {
        update({ busy: null, actionNotice: '', actionError: describeError(error) })
      }
    }

    const {
      load,
      loadError,
      diagnostics,
      catalog,
      catalogStatus,
      catalogError,
      form,
      busy,
      actionError,
      actionNotice,
      preview,
      previewKey,
      pendingApply,
      advancedOpen,
      applyResult,
      readbackResult,
      newSessionId,
      bindResult,
      sessionEntered,
      snapshotResult,
    } = state

    function snapshotField(field) {
      const controlProps = {
        id: field.id,
        className: field.options ? 'dma-select' : 'dma-input',
        value: state[field.key],
        disabled,
        onChange: (event) => update({ [field.key]: event.target.value }),
      }
      const control = field.options
        ? h(
            'select',
            controlProps,
            field.options.map(([value, text]) => h('option', { key: value, value }, text)),
          )
        : h('input', {
            ...controlProps,
            type: 'text',
            ...(field.numeric ? { inputMode: 'numeric' } : {}),
            placeholder: field.placeholder,
          })
      return h(Field, { key: field.key, label: field.label, htmlFor: field.id, hint: field.hint }, control)
    }

    const disabled = busy !== null
    const currentKey = samePreviewKey(buildPreviewPayload(form))
    const stale = preview !== null && previewKey !== null && previewKey !== currentKey
    const canApply =
      preview !== null &&
      preview.status === 'ready' &&
      Boolean(preview.planHash) &&
      preview.canApply === true &&
      pendingApply !== null &&
      pendingApply.planHash === preview.planHash &&
      preview.changed !== false &&
      !stale &&
      busy === null
    const applyNoOp = applyResult !== null && (
      applyResult.status === 'no-op'
      || applyResult.status === 'noop'
      || applyResult.status === 'unchanged'
      || applyResult.raw.noOp === true
    )
    const shownReadback = readbackResult ?? (applyResult && applyResult.readback.present ? applyResult.readback : null)
    const usage = diagnostics ? diagnostics.usage : null
    const liveText = busy !== null ? BUSY_LABELS[busy] : actionNotice

    const catalogHint =
      catalogStatus === 'ready'
        ? '模型目录可用；也可直接手输。'
        : catalogStatus === 'loading'
          ? '正在读取模型目录…（仍可手输）'
          : catalogStatus === 'error'
            ? `模型目录不可用：${catalogError}；请手输。`
            : '无 modelCatalog；请手输 Provider / Model。'
    const failures = catalogStatus === 'ready' ? catalogFailures(catalog) : []

    return h(
      'div',
      { className: 'dma-setup' },
      h(
        'header',
        { className: 'dma-header' },
        h(
          'div',
          { className: 'dma-header-main' },
          h('h2', { className: 'dma-title' }, '多 Agent 编排 · 设置与诊断'),
          h(
            'p',
            { className: 'dma-subtitle' },
            '先预览差异，再确认写入；之后的新对话默认生效。',
          ),
        ),
        h(
          'div',
          { className: 'dma-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'dma-button',
              disabled: disabled || load === 'loading',
              onClick: () => void refresh(false),
            },
            busy === 'refresh' ? '正在读取…' : '重新读取诊断',
          ),
        ),
      ),
      h(
        'p',
        { className: 'dma-live', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
        liveText,
      ),
      loadError
        ? h(
            Banner,
            {
              tone: 'error',
              title: '读取诊断失败',
              action: h(
                'button',
                { type: 'button', className: 'dma-button', disabled, onClick: () => void refresh(false) },
                '重试',
              ),
            },
            loadError,
          )
        : null,
      actionError ? h(Banner, { tone: 'error', title: '操作失败' }, actionError) : null,
      load === 'loading' && !diagnostics ? h('p', { className: 'dma-muted' }, '正在读取 Host 诊断…') : null,

      h(
        Section,
        {
          id: 'dma-section-routes',
          title: '全局路由设置',
          description: '协调者、worker 路由与默认 effort；本步只预览，不写入。',
          actions: h(
            'button',
            {
              type: 'button',
              className: preview ? 'dma-button' : 'dma-button dma-button--primary',
              disabled,
              onClick: () => void runPreview(),
            },
            busy === 'preview' ? '正在预览…' : preview ? '重新预览' : '应用并验证',
          ),
        },
        h('p', { className: 'dma-caption' }, catalogHint),
        failures.length > 0
          ? h(Banner, { tone: 'warn', title: '部分 Provider 目录不可用' }, h(List, { items: failures.map((item) => `${item.name}：${item.message}`) }))
          : null,
        h(RouteEditor, {
          form,
          catalog: catalogStatus === 'ready' ? catalog : null,
          disabled,
          onPatch: patchForm,
        }),
        h(
          'label',
          { className: 'dma-confirm', htmlFor: 'dma-route-lock' },
          h('input', {
            id: 'dma-route-lock',
            type: 'checkbox',
            checked: form.routeLockEnabled,
            disabled,
            onChange: (event) => patchForm({ routeLockEnabled: event.target.checked }),
          }),
          h(
            'span',
            null,
            '启用路由锁（推荐）；未命中时回落到第一条允许模型。关闭不等于放行旧 Session。',
          ),
        ),
      ),

      preview
        ? h(
            Section,
            {
              id: 'dma-section-preview',
              title: '预览差异',
              description: '核对差异后再确认；按钮本身不构成 Host 授权。',
              focusedRef: previewRef,
              actions:
                preview.status === 'ready'
                  ? h(
                      'div',
                      { className: 'dma-inline' },
                      h(
                        Badge,
                        { tone: stale ? 'warn' : preview.changed === false ? 'ok' : 'brand' },
                        stale ? '预览已过期' : preview.changed === false ? '已是最新' : '待确认',
                      ),
                      preview.changed === false
                        ? null
                        : h(
                            'button',
                            {
                              type: 'button',
                              className: 'dma-button dma-button--primary',
                              disabled: !canApply,
                              onClick: () => void runApply(),
                            },
                            busy === 'apply' ? '正在写入并验证…' : '确认写入并验证',
                          ),
                    )
                  : h(Badge, { tone: 'error' }, '预览失败'),
            },
            preview.status === 'error' ? h(Banner, { tone: 'error', title: '预览失败' }, preview.error) : null,
            stale
              ? h(
                  Banner,
                  { tone: 'warn', title: '预览已过期' },
                  '表单已变化，请重新预览。',
                )
              : null,
            preview.rows.length > 0
              ? h(
                  'div',
                  { className: 'dma-table-wrap' },
                  h(
                    'table',
                    { className: 'dma-table' },
                    h('caption', { className: 'dma-sr-only' }, '预览差异'),
                    h(
                      'thead',
                      null,
                      h(
                        'tr',
                        null,
                        h('th', { scope: 'col' }, '字段'),
                        h('th', { scope: 'col' }, '变更前'),
                        h('th', { scope: 'col' }, '变更后'),
                        h('th', { scope: 'col' }, '说明'),
                      ),
                    ),
                    h(
                      'tbody',
                      null,
                      preview.rows.map((row) =>
                        h(
                          'tr',
                          { key: row.key },
                          h('th', { scope: 'row' }, row.label),
                          h('td', { className: 'dma-diff-before dma-route-value' }, formatValue(row.before)),
                          h('td', { className: 'dma-diff-after dma-route-value' }, formatValue(row.after)),
                          h('td', { className: 'dma-caption' }, row.detail || '—'),
                        ),
                      ),
                    ),
                  ),
                )
              : h(
                  Banner,
                  { tone: preview.changed === false ? 'ok' : 'warn', title: preview.changed === false ? '没有变更（no-op）' : '未返回差异行' },
                  preview.changed === false
                    ? '目标与当前生效值一致，不会新建偏好层。'
                    : 'Host 未返回差异行；请以回读为准。',
                ),
            preview.blockers.length > 0
              ? h(Banner, { tone: 'error', title: '阻断项' }, h(List, { items: preview.blockers }))
              : null,
            preview.warnings.length > 0
              ? h(Banner, { tone: 'warn', title: '警告' }, h(List, { items: preview.warnings }))
              : null,
            h(
              'p',
              { className: 'dma-caption' },
              sessionImpactNotice(preview),
            ),
          )
        : null,

      applyResult
        ? h(
            Section,
            {
              id: 'dma-section-apply',
              title: '应用结果',
              description: 'Host 已在 apply 内回读；以 confirmed/readback 为准。',
              focusedRef: applyRef,
              actions: h(
                Badge,
                { tone: applyResult.confirmed ? 'ok' : 'error' },
                applyResult.confirmed ? (applyNoOp ? '已是最新' : 'Host 已确认写入') : '未确认写入',
              ),
            },
            applyResult.error ? h(Banner, { tone: 'error', title: '应用错误' }, applyResult.error) : null,
            applyResult.confirmed
              ? h(
                  Banner,
                  { tone: 'ok', title: applyNoOp ? '当前已是最新' : '写入完成' },
                  applyNoOp
                    ? '无需写入；之后的新对话使用当前设置。'
                    : '之后的新对话默认生效。',
                )
              : null,
            applyResult.applied.length > 0
              ? h(Banner, { tone: 'ok', title: applyNoOp ? '写入明细' : '已写入' }, h(List, { items: applyResult.applied }))
              : null,
            applyResult.confirmed
              ? h(
                  'p',
                  { className: 'dma-caption' },
                  '显式模型选择优先；旧 Session 不会追溯生效。',
                )
              : null,
            applyResult.rollback
              ? h(Banner, { tone: 'warn', title: `回滚：${applyResult.rollback.status ?? '已尝试'}` },
                  applyResult.rollback.error ?? (applyResult.rollback.gaps.length > 0
                    ? `恢复缺口：${applyResult.rollback.gaps.join('；')}`
                    : 'Host 未报告回滚明细。'))
              : null,
            applyResult.confirmed && !applyResult.readback.present
              ? h(Banner, { tone: 'warn', title: 'Host 未返回回读' }, '不要当作已验证；请手动回读。')
              : null,
            applyResult.readback.present
              ? h(
                  'div',
                  { className: 'dma-caption' },
                  h(
                    Badge,
                    {
                      tone: applyResult.readback.matched === true ? 'ok' : applyResult.readback.matched === false ? 'error' : 'warn',
                    },
                    applyResult.readback.matched === true
                      ? '回读匹配'
                      : applyResult.readback.matched === false
                        ? '回读不匹配'
                        : 'Host 未报告 matched',
                  ),
                  ' ',
                  `协调者 ${routeLabel(applyResult.readback.coordinatorRoute)} · 默认 effort ${applyResult.readback.defaultWorkerReasoningEffort || '未指定'}`,
                )
              : null,
          )
        : null,

      h(
        Section,
        {
          id: 'dma-section-session',
          title: '新建协调者 Session',
          description: '顺序固定 create → HTTP bind → 进入；绑定失败不显示成功。',
          focusedRef: bindRef,
          actions: h(
            'button',
            { type: 'button', className: 'dma-button dma-button--primary', disabled, onClick: () => void createAndBind() },
            busy === 'bind' ? '正在处理…' : '现在新建对话',
          ),
        },
        h('p', { className: 'dma-caption' }, `当前路由：${routeLabel(form.coordinatorRoute)}`),
        newSessionId ? h(KeyValue, { label: 'Session id', value: newSessionId }) : null,
        bindResult
          ? h(
              'div',
              null,
              h(
                'div',
                { className: 'dma-inline' },
                h(Badge, { tone: bindResult.bound ? 'ok' : 'error' }, bindResult.bound ? '已绑定' : '未绑定'),
                bindResult.verified === true ? h(Badge, { tone: 'ok' }, '模型已验证') : null,
                bindResult.status ? h('span', { className: 'dma-caption' }, `status ${bindResult.status}`) : null,
              ),
              bindResult.message ? h('p', { className: 'dma-caption' }, bindResult.message) : null,
            )
          : null,
        bindResult && !bindResult.bound
          ? h(Banner, { tone: 'error', title: '绑定未成功' }, '已创建但未绑定，不要进入或发送 prompt。')
          : null,
        h(
          'div',
          { className: 'dma-inline' },
          h(
            'button',
            {
              type: 'button',
              className: 'dma-button',
              disabled: disabled || !bindResult || !bindResult.bound || sessionEntered,
              onClick: () => void enterSession(),
            },
            sessionEntered ? '已进入' : '进入 Session',
          ),
          sessionEntered ? h(Badge, { tone: 'ok' }, '已切换') : null,
        ),
      ),

      h(
        'details',
        {
          className: 'dma-advanced',
          open: advancedOpen,
          onToggle: (event) => update({ advancedOpen: event.currentTarget.open }),
        },
        h('summary', { className: 'dma-advanced-summary' }, '高级诊断 / 实验诊断（回读、实际路由、token、scenario/wave）'),
        h(
          'div',
          { className: 'dma-advanced-body' },
          h(
            Section,
            {
              id: 'dma-section-readback',
              title: '回读验证',
              description: '核对设置值与 currentSelection()；只有 Host 明确匹配才算验证。',
              focusedRef: readbackRef,
              actions: h(
                'button',
                { type: 'button', className: 'dma-button', disabled, onClick: () => void runReadback() },
                busy === 'readback' ? '正在回读…' : '立即回读',
              ),
            },
            shownReadback
              ? h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'dma-inline' },
                    h(
                      Badge,
                      { tone: shownReadback.matched === true ? 'ok' : shownReadback.matched === false ? 'error' : 'warn' },
                      shownReadback.matched === true ? '匹配' : shownReadback.matched === false ? '不匹配' : 'Host 未报告匹配',
                    ),
                    shownReadback.checkedAt ? h('span', { className: 'dma-caption' }, `checkedAt ${shownReadback.checkedAt}`) : null,
                    shownReadback.revision !== null ? h('span', { className: 'dma-caption' }, `revision ${shownReadback.revision}`) : null,
                    shownReadback.source ? h('span', { className: 'dma-caption' }, `来源 ${shownReadback.source}`) : null,
                  ),
                  h(
                    'p',
                    { className: 'dma-caption' },
                    `协调者 ${routeLabel(shownReadback.coordinatorRoute)} · worker ${shownReadback.workerRoutes.length} 条 · 默认 effort ${shownReadback.defaultWorkerReasoningEffort || '未指定'} · currentSelection ${routeLabel(shownReadback.currentSelection)} · 路由锁 ${shownReadback.routeLockEnabled === true ? 'enabled' : shownReadback.routeLockEnabled === false ? 'disabled' : '未返回'}`,
                  ),
                  shownReadback.matched !== true
                    ? h('p', { className: 'dma-warn-text' }, 'Host 未返回 matched=true，不能视为已验证。')
                    : null,
                )
              : h(Empty, null, '尚未回读；apply 成功时 Host 已内部回读。'),
          ),

      h(
        Section,
        {
          id: 'dma-section-actual',
          title: '实际路由',
          description: 'Host 读回的实际路由；不一致时以此为准。',
        },
        diagnostics && (diagnostics.actualCoordinator || diagnostics.actualWorkers.length > 0 || diagnostics.actualRouteLock)
          ? h('p', { className: 'dma-caption' }, `协调者 ${routeLabel(diagnostics.actualCoordinator)} · worker ${diagnostics.actualWorkers.length} 条 · 路由锁 ${diagnostics.actualRouteLock ?? '未返回'}`)
          : h(Empty, null, 'Host 尚未返回实际路由读回。'),
        diagnostics
          ? h(
              'div',
              { className: 'dma-caption' },
              [
                diagnostics.settingsRevision !== null ? `settings revision ${diagnostics.settingsRevision}` : null,
                diagnostics.settingsSource ? `来源层 ${diagnostics.settingsSource}` : null,
                diagnostics.updatedAt ? `更新时间 ${diagnostics.updatedAt}` : null,
              ]
                .filter(Boolean)
                .join(' · ') || '暂无设置元数据',
            )
          : null,
      ),

      h(
        Section,
        {
          id: 'dma-section-tokens',
          title: '四类 token 摘要',
          description: '四类 token 分别报告；缺失为 not_run，不估算。',
        },
        usage
          ? h(
              'div',
              null,
              h(UsageTable, { usage }),
              h(
                'div',
                { className: 'dma-inline' },
                h('span', { className: 'dma-caption' }, `root 请求数 ${formatCount(usage.counts.rootRequests)}`),
                h('span', { className: 'dma-caption' }, `接受交付 ${formatCount(usage.counts.acceptedDeliveries)}`),
                h('span', { className: 'dma-caption' }, `重派 ${formatCount(usage.counts.redispatches)}`),
                h('span', { className: 'dma-caption' }, `worker 失败 ${formatCount(usage.counts.workerFailures)}`),
                h('span', { className: 'dma-caption' }, `raw tool reads ${formatCount(usage.counts.rawToolReads)}`),
              ),
              usage.counts.acceptedDeliveries !== null &&
              usage.counts.acceptedDeliveries > 0 &&
              usage.root &&
              usage.root.status === 'ok'
                ? h(
                    'p',
                    { className: 'dma-caption' },
                    `每条被接受交付平均 ${(usage.root.total / usage.counts.acceptedDeliveries).toFixed(1)} tokens；未缓存+输出平均 ${(
                      (usage.root.buckets.uncachedInput + usage.root.buckets.output) /
                      usage.counts.acceptedDeliveries
                    ).toFixed(1)} tokens。`,
                  )
                : usage.counts.acceptedDeliveries === 0 && usage.root && usage.root.status === 'ok'
                  ? h(
                      'p',
                      { className: 'dma-caption' },
                      'per-delivery not_run（acceptedDeliveries 为 0）；原始 token 保留，不算成功。',
                    )
                  : null,
              usage.scenario || usage.wave
                ? h('p', { className: 'dma-caption' }, `当前摘要：scenario ${usage.scenario ?? '—'} · wave ${usage.wave ?? '—'}`)
                : null,
            )
          : h(Empty, null, 'Host 未返回 token 摘要（not_run）。本页不会估算。'),
      ),

      h(
        Section,
        {
          id: 'dma-section-snapshots',
          title: 'Scenario / Wave 快照',
          description: '开始/结束各记一次；Host 保存，本页只展示。',
          focusedRef: snapshotRef,
        },
        h('div', { className: 'dma-grid' }, SNAPSHOT_FIELDS.slice(0, 6).map(snapshotField)),
        h('div', { className: 'dma-grid' }, SNAPSHOT_FIELDS.slice(6).map(snapshotField)),
        h(
          'p',
          { className: 'dma-caption' },
          '采集顺序：活动视图 → 根 → catalog → worker projections；失败不提交。',
        ),
        h(
          'div',
          { className: 'dma-inline' },
          h(
            'button',
            {
              type: 'button',
              className: 'dma-button',
              disabled,
              onClick: () => void recordSnapshot('start'),
            },
            busy === 'snapshot-start' ? '正在记录…' : '记录开始快照',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dma-button',
              disabled,
              onClick: () => void recordSnapshot('end'),
            },
            busy === 'snapshot-end' ? '正在记录…' : '记录结束快照',
          ),
        ),
        snapshotResult
          ? h(
              'div',
              { className: 'dma-inline' },
              h(Badge, { tone: snapshotResult.recorded ? 'ok' : 'warn' }, snapshotResult.recorded ? '已记录' : '未确认'),
              snapshotResult.status ? h('span', { className: 'dma-caption' }, `status ${snapshotResult.status}`) : null,
              snapshotResult.message ? h('span', { className: 'dma-caption' }, snapshotResult.message) : null,
            )
          : null,
        diagnostics && diagnostics.snapshots.length > 0
          ? h(
              'div',
              { className: 'dma-table-wrap' },
              h(
                'table',
                { className: 'dma-table' },
                h('caption', { className: 'dma-sr-only' }, '已读回的快照'),
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { scope: 'col' }, 'Arm'),
                    h('th', { scope: 'col' }, 'Fixture'),
                    h('th', { scope: 'col' }, 'Scenario'),
                    h('th', { scope: 'col', className: 'dma-num' }, 'Replicate'),
                    h('th', { scope: 'col' }, 'Wave'),
                    h('th', { scope: 'col' }, '阶段'),
                    h('th', { scope: 'col' }, '状态'),
                    h('th', { scope: 'col', className: 'dma-num' }, '接受交付'),
                    h('th', { scope: 'col' }, '时间'),
                    h('th', { scope: 'col', className: 'dma-num' }, '根四类 Tokens'),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  diagnostics.snapshots.map((snapshot) =>
                    h(
                      'tr',
                      { key: snapshot.id },
                      h('td', null, snapshot.arm ?? '—'),
                      h('td', null, snapshot.fixture ?? '—'),
                      h('td', null, snapshot.scenario ?? '—'),
                      h('td', { className: 'dma-num' }, snapshot.replicate === null ? '—' : String(snapshot.replicate)),
                      h('td', null, snapshot.wave ?? '—'),
                      h('td', null, snapshot.phase ?? '—'),
                      h('td', null, snapshot.status ?? '—'),
                      h(
                        'td',
                        { className: 'dma-num' },
                        snapshot.acceptedDeliveries === null ? '—' : formatCount(snapshot.acceptedDeliveries),
                      ),
                      h('td', { className: 'dma-caption' }, snapshot.capturedAt ?? '—'),
                      h('td', { className: 'dma-num' }, snapshot.total === null ? 'not_run' : formatCount(snapshot.total)),
                    ),
                  ),
                ),
              ),
            )
          : h(Empty, null, '尚未读回快照记录。'),
      ),

      h(
        Section,
        {
          id: 'dma-section-capabilities',
          title: 'Host 能力与版本',
          description: '诊断检查项来自 Host；未知状态不会显示为通过。',
        },
        diagnostics && diagnostics.checks.length > 0
          ? h(
              'ul',
              { className: 'dma-list' },
              diagnostics.checks.map((check, index) =>
                h(
                  'li',
                  { key: `${index}-${check.label}` },
                  h(StateBadge, { state: check.state }, check.state === 'ok' ? '通过' : check.state === 'fail' ? '失败' : check.state === 'unknown' ? '未知' : '信息'),
                  ' ',
                  check.label,
                  check.detail ? h('span', { className: 'dma-caption' }, ` · ${check.detail}`) : null,
                ),
              ),
            )
          : h(Empty, null, 'Host 未返回能力检查项。'),
        h(
          'div',
          { className: 'dma-grid' },
          h(KeyValue, { label: 'Host 版本', value: diagnostics ? diagnostics.hostVersion : null }),
          h(KeyValue, { label: '投影版本', value: diagnostics ? diagnostics.projectionVersion : null }),
        ),
        diagnostics && diagnostics.notice ? h(Banner, { tone: 'info', title: 'Host 提示' }, diagnostics.notice) : null,
      ),
        ),
      ),
    )
  }

  class ErrorBoundary extends React.Component {
    constructor(props) {
      super(props)
      this.state = { error: null }
      this.reset = this.reset.bind(this)
    }

    static getDerivedStateFromError(error) {
      return { error }
    }

    componentDidCatch(error, info) {
      try {
        console.error('[dma] setup page crashed', error, info)
      } catch {
        // Console may be unavailable; the fallback below is the user-facing path.
      }
    }

    reset() {
      this.setState({ error: null })
    }

    render() {
      if (this.state.error) {
        return h(
          'div',
          { className: 'dma-setup' },
          h(
            'div',
            { className: 'dma-banner dma-banner--error', role: 'alert' },
            h('div', { className: 'dma-banner-title' }, '设置与诊断页面崩溃'),
            h(
              'div',
              { className: 'dma-banner-body' },
              `${describeError(this.state.error)}。已保留其他页面状态；可以尝试重新挂载本页。`,
            ),
            h(
              'div',
              { className: 'dma-actions' },
              h('button', { type: 'button', className: 'dma-button', onClick: this.reset }, '重新挂载'),
            ),
          ),
        )
      }
      return this.props.children
    }
  }

  function SetupPageBoundary() {
    useEffect(() => installStyles(), [])
    return h(ErrorBoundary, null, h(SetupPage))
  }

  return { SetupPage: SetupPageBoundary, ErrorBoundary }
}
