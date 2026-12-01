/**
 * Route form + read-only route display.
 *
 * Provider/model are always free-text inputs. When the Host model catalog is
 * available the same inputs get a `<datalist>` of options, so typing stays
 * possible and nothing is silently forced to a hard-coded id.
 */
import { catalogEfforts, catalogModels, catalogProviders } from './model.js'

function safeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]+/g, '_')
}

export function createRouteEditor(h, ui) {
  const { Field, Badge } = ui

  function routeValue(route, key) {
    return typeof route?.[key] === 'string' ? route[key] : ''
  }

  function renderRoute({ idPrefix, title, route, disabled, catalog, withDatalists, showEffort = true, onChange, badge, onRemove }) {
    const providerId = `${idPrefix}-provider`
    const modelId = `${idPrefix}-model`
    const effortId = `${idPrefix}-effort`
    const provider = routeValue(route, 'provider')
    const model = routeValue(route, 'model')
    const effort = routeValue(route, 'reasoningEffort')
    const providers = catalogProviders(catalog)
    const models = catalogModels(catalog, provider)
    const efforts = catalogEfforts(catalog, provider, model)
    const providerList = withDatalists && providers.length > 0 ? 'dma-provider-options' : undefined
    const modelList = withDatalists && models.length > 0 ? `dma-model-options-${safeId(provider)}` : undefined
    const effortHint =
      efforts.length > 0
        ? `可选：${efforts.map((item) => item.id).join(' / ')}`
        : provider !== '' && model !== ''
          ? '该模型未声明 reasoning effort；可留空或手输。'
          : '可留空；按所选模型支持的 effort 填写。'

    return h(
      'div',
      { className: 'dma-route-row', key: idPrefix },
      h(
        'div',
        { className: 'dma-route-head' },
        h('span', { className: 'dma-route-title' }, title),
        badge ?? null,
        h('span', { className: 'dma-spacer' }),
        onRemove
          ? h(
              'button',
              {
                type: 'button',
                className: 'dma-button dma-button--tiny dma-button--danger',
                disabled,
                onClick: onRemove,
                'aria-label': `移除 ${title}`,
              },
              '移除',
            )
          : null,
      ),
      h(
        'div',
        { className: 'dma-route-grid' },
        h(
          Field,
          { label: 'Provider', htmlFor: providerId },
          h('input', {
            id: providerId,
            className: 'dma-input',
            type: 'text',
            value: provider,
            list: providerList,
            placeholder: '例如 deepseek',
            autoComplete: 'off',
            spellCheck: false,
            disabled,
            onChange: (event) => onChange('provider', event.target.value),
          }),
        ),
        h(
          Field,
          { label: 'Model', htmlFor: modelId },
          h('input', {
            id: modelId,
            className: 'dma-input',
            type: 'text',
            value: model,
            list: modelList,
            placeholder: '例如 deepseek-chat',
            autoComplete: 'off',
            spellCheck: false,
            disabled,
            onChange: (event) => onChange('model', event.target.value),
          }),
        ),
        showEffort
          ? h(
              Field,
              { label: 'Reasoning effort', htmlFor: effortId, hint: effortHint },
              h('input', {
                id: effortId,
                className: 'dma-input',
                type: 'text',
                value: effort,
                placeholder: '留空则默认',
                autoComplete: 'off',
                spellCheck: false,
                disabled,
                onChange: (event) => onChange('reasoningEffort', event.target.value),
              }),
            )
          : null,
      ),
    )
  }

  function RouteEditor({ form, catalog, disabled, onPatch }) {
    const coordinatorRoute = form.coordinatorRoute
    const workerRoutes = form.workerRoutes
    const providers = catalogProviders(catalog)
    const workerEfforts = []
    const seenEfforts = new Set()
    for (const route of workerRoutes) {
      for (const item of catalogEfforts(catalog, routeValue(route, 'provider'), routeValue(route, 'model'))) {
        if (!seenEfforts.has(item.id)) {
          seenEfforts.add(item.id)
          workerEfforts.push(item)
        }
      }
    }

    function patchCoordinator(key, value) {
      onPatch({ coordinatorRoute: { ...coordinatorRoute, [key]: value } })
    }

    function patchWorker(index, key, value) {
      const next = workerRoutes.map((route, routeIndex) =>
        routeIndex === index ? { ...route, [key]: value } : route,
      )
      onPatch({ workerRoutes: next })
    }

    function addWorker() {
      onPatch({ workerRoutes: [...workerRoutes, { provider: '', model: '', reasoningEffort: '' }] })
    }

    function removeWorker(index) {
      if (workerRoutes.length <= 1) return
      onPatch({ workerRoutes: workerRoutes.filter((_, routeIndex) => routeIndex !== index) })
    }

    const datalists = []
    if (providers.length > 0) {
      datalists.push(
        h(
          'datalist',
          { id: 'dma-provider-options' },
          providers.map((provider) => h('option', { key: provider, value: provider })),
        ),
      )
    }
    for (const provider of providers) {
      const models = catalogModels(catalog, provider)
      if (models.length === 0) continue
      datalists.push(
        h(
          'datalist',
          { id: `dma-model-options-${safeId(provider)}` },
          models.map((item) => h('option', { key: item.id, value: item.id }, item.name === item.id ? undefined : item.name)),
        ),
      )
    }

    return h(
      'div',
      { className: 'dma-route-list' },
      renderRoute({
        idPrefix: 'dma-coordinator',
        title: '协调者',
        route: coordinatorRoute,
        disabled,
        catalog,
        withDatalists: true,
        onChange: patchCoordinator,
      }),
      h('div', { className: 'dma-route-title' }, 'Worker 路由（首个有效行默认）'),
      workerRoutes.map((route, index) =>
        renderRoute({
          idPrefix: `dma-worker-${index}`,
          title: `Worker ${index + 1}`,
          route,
          disabled,
          catalog,
          withDatalists: false,
          showEffort: false,
          badge: index === 0 && (route?.provider?.trim?.() || route?.model?.trim?.())
            ? h(Badge, { tone: 'brand' }, '默认')
            : null,
          onChange: (key, value) => patchWorker(index, key, value),
          onRemove: workerRoutes.length > 1 ? () => removeWorker(index) : null,
        }),
      ),
      h(
        Field,
        {
          label: 'Worker 默认 Reasoning effort',
          htmlFor: 'dma-worker-effort',
          hint: workerEfforts.length > 0
            ? `可选：${workerEfforts.map((item) => item.id).join(' / ')}；显式委派 effort 优先。`
            : '可留空；显式委派 effort 优先，按所选模型支持的 effort 填写。',
        },
        h('input', {
          id: 'dma-worker-effort',
          className: 'dma-input',
          type: 'text',
          value: typeof form.defaultWorkerReasoningEffort === 'string' ? form.defaultWorkerReasoningEffort : '',
          list: workerEfforts.length > 0 ? 'dma-worker-effort-options' : undefined,
          placeholder: '留空则不指定',
          autoComplete: 'off',
          spellCheck: false,
          disabled,
          onChange: (event) => onPatch({ defaultWorkerReasoningEffort: event.target.value }),
        }),
      ),
      h(
        'div',
        { className: 'dma-inline' },
        h(
          'button',
          { type: 'button', className: 'dma-button', disabled, onClick: addWorker },
          '添加 worker 路由',
        ),
        h('span', { className: 'dma-caption' }, '启用锁需一条；空行忽略；显式委派 effort 优先。'),
      ),
      workerEfforts.length > 0
        ? h(
            'datalist',
            { id: 'dma-worker-effort-options' },
            workerEfforts.map((item) => h('option', { key: item.id, value: item.id }, item.name === item.id ? undefined : item.name)),
          )
        : null,
      datalists,
    )
  }

  return { RouteEditor }
}
