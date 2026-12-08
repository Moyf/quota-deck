'use strict'

// Exact shipped templates. Keep these snapshots immutable when the current example changes.
const oldest = {
  id: 'glm-json', name: 'GLM JSON 示例', website: 'https://www.bigmodel.cn/',
  auth: { env: 'GLM_API_KEY', header: 'Authorization' },
  request: { url: 'https://open.bigmodel.cn/api/monitor/usage/quota/limit' },
  success: { path: ['success'], equals: true },
  slots: [{
    id: 'primary', label: '5h 窗口',
    used: { path: ['data', 'limits', { field: 'type', equals: 'TOKENS_LIMIT' }, 'percentage'], unit: 'percent' },
    reset: { path: ['data', 'limits', { field: 'type', equals: 'TOKENS_LIMIT' }, 'nextResetTime'], unit: 'unix-ms' },
    period: { value: 5, unit: 'hours' }
  }]
}
const visible = { ...structuredClone(oldest), visible: true }
const detailed = {
  ...structuredClone(visible),
  plan: { path: ['data', 'level'] },
  details: {
    path: ['data', 'limits'], typeField: 'type', exclude: ['TOKENS_LIMIT'],
    labels: { TIME_LIMIT: 'MCP 余额', MCP_LIMIT: 'MCP 调用配额' },
    currentField: 'currentValue', totalField: 'usage', remainingField: 'remaining'
  }
}
const current = structuredClone(detailed)
current.success.truthy = true
current.slots[0].optional = true
current.slots[0].used.legacyNumber = true
current.slots[0].used.optional = true
current.slots[0].used.path[2].first = true
current.slots[0].reset.unit = 'unix-auto'
current.slots[0].reset.legacyNumber = true
current.slots[0].reset.optional = true
current.slots[0].reset.path[2].first = true
module.exports = { knownExamples: [oldest, visible, detailed, current] }
