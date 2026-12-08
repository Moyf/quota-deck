'use strict'

const path = require('node:path')
const { mapResponse } = require('../src/extra-providers.cjs')
const example = require('./extra-example.cjs')

// The stable card ID and stored key remain unchanged for existing installations.
const glmConfig = Object.freeze(structuredClone(example))

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}
function isUnmodifiedGlmExample(config) {
  const current = structuredClone(example)
  const candidate = structuredClone(config)
  // Older shipped examples predate the optional display and compatibility fields.
  for (const item of [candidate, current]) {
    delete item.plan; delete item.details
    if (item.success) delete item.success.truthy
    for (const slot of item.slots || []) {
      delete slot.optional
      if (slot.used) { delete slot.used.legacyNumber; delete slot.used.optional }
      if (slot.reset) { delete slot.reset.legacyNumber; delete slot.reset.optional; if (slot.reset.unit === 'unix-auto') slot.reset.unit = 'unix-ms' }
      for (const part of [...(slot.used?.path || []), ...(slot.reset?.path || [])]) if (part && typeof part === 'object') delete part.first
    }
  }
  return JSON.stringify(canonical(candidate)) === JSON.stringify(canonical(current))
}
function migrateGlmExamplePreferences(value) {
  const next = structuredClone(value)
  if (Array.isArray(next.visible) && next.visible.includes('glm-json') && !next.visible.includes('glm')) next.visible.push('glm')
  if (Array.isArray(next.visible)) next.visible = next.visible.filter(id => id !== 'glm-json')
  if (Array.isArray(next.order)) next.order = next.order.filter(id => id !== 'glm-json')
  if (next.collapsed) delete next.collapsed['glm-json']
  return next
}
function adaptGlm(mapped) {
  const first = mapped.windows[0]
  return {
    level: mapped.planType || '',
    tokenWindow: first ? { usedPercent: first.usedPercent, resetAt: first.resetAt, periodMs: first.periodMs } : null,
    others: mapped.details || []
  }
}
function glmData(config, payload) { return adaptGlm(mapResponse(config, payload)) }
async function loadGlmCredential({ env, readStored, readExtra, readFile, projectDir }) {
  const fromEnv = typeof env?.GLM_API_KEY === 'string' ? env.GLM_API_KEY.trim() : ''
  if (fromEnv) return { key: fromEnv, source: '环境变量 GLM_API_KEY' }
  const stored = await readStored()
  if (stored) return { key: stored, source: '本机加密保存的 API Key' }
  const extra = await readExtra()
  if (extra) return { key: extra, source: '本机加密保存的 JSON 示例 API Key' }
  try {
    const text = await readFile(path.join(projectDir, '.env'))
    let value = ''
    for (const line of String(text).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const index = trimmed.indexOf('=')
      if (index >= 0 && trimmed.slice(0, index).trim() === 'GLM_API_KEY') {
        value = trimmed.slice(index + 1).trim()
      }
    }
    if (value) return { key: value, source: '项目 .env' }
  } catch { /* Missing project environment file is normal. */ }
  return { key: '', source: '' }
}
module.exports = { glmConfig, glmData, adaptGlm, isUnmodifiedGlmExample, migrateGlmExamplePreferences, loadGlmCredential }
