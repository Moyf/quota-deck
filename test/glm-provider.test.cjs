'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { parseGlmPayload } = require('../src/quota.cjs')
const { glmConfig, glmData, isUnmodifiedGlmExample, migrateGlmExamplePreferences, loadGlmCredential } = require('../desktop/glm-provider.cjs')

test('GLM JSON 映射保留旧卡片及缺失字段处理', () => {
  const samples = [
    { success: true, data: { level: 'lite', limits: [{ type: 'TOKENS_LIMIT', percentage: 47, nextResetTime: 1900000000000 }, { type: 'TIME_LIMIT', usage: 100, currentValue: 12, remaining: 88 }] } },
    { success: true, data: { limits: [{ type: 'TOKENS_LIMIT' }] } },
    { success: true, data: { limits: [{ type: 'TOKENS_LIMIT', percentage: '12.5', nextResetTime: '1900000000' }] } },
    { success: true, data: { limits: [{ type: 'TOKENS_LIMIT', percentage: -5, nextResetTime: 'bad' }, { type: 'TOKENS_LIMIT', percentage: 60 }] } },
    { success: true, data: { limits: [] } },
    { success: true, data: {} }
  ]
  for (const payload of samples) assert.deepEqual(glmData(glmConfig, payload), parseGlmPayload(payload))
  assert.throws(() => glmData(glmConfig, { success: false }), /查询失败/)
})

test('仅去重原样 JSON 示例，用户修改的配置保留', () => {
  const example = structuredClone(glmConfig)
  assert.equal(isUnmodifiedGlmExample(example), true)
  delete example.plan; delete example.details; delete example.success.truthy
  delete example.slots[0].optional; delete example.slots[0].used.legacyNumber; delete example.slots[0].used.optional
  delete example.slots[0].reset.legacyNumber; delete example.slots[0].reset.optional; example.slots[0].reset.unit = 'unix-ms'
  assert.equal(isUnmodifiedGlmExample(example), true)
  example.name = 'custom'
  assert.equal(isUnmodifiedGlmExample(example), false)
})

test('GLM Key 按环境变量、旧加密、新示例加密、项目文件的顺序读取', async () => {
  const inputs = { env: {}, readStored: async () => '', readExtra: async () => '', readFile: async () => 'GLM_API_KEY=file-value\n', projectDir: '.' }
  assert.equal((await loadGlmCredential(inputs)).key, 'file-value')
  inputs.readExtra = async () => 'extra-value'
  assert.equal((await loadGlmCredential(inputs)).key, 'extra-value')
  inputs.readStored = async () => 'stored-value'
  assert.equal((await loadGlmCredential(inputs)).key, 'stored-value')
  inputs.env.GLM_API_KEY = 'env-value'
  assert.equal((await loadGlmCredential(inputs)).key, 'env-value')
  inputs.env.GLM_API_KEY = ''
  inputs.readStored = async () => { throw new Error('unreadable') }
  await assert.rejects(loadGlmCredential(inputs), /unreadable/)
})


test('合并原样示例时保留旧 GLM 偏好与其他卡片', () => {
  const before = { visible: ['glm-json', 'codex'], order: ['codex', 'glm', 'glm-json'], collapsed: { glm: true, 'glm-json': false }, showMcp: true }
  const after = migrateGlmExamplePreferences(before)
  assert.deepEqual(after.visible, ['codex', 'glm'])
  assert.deepEqual(after.order, ['codex', 'glm'])
  assert.deepEqual(after.collapsed, { glm: true })
  assert.equal(after.showMcp, true)
  assert.ok(before.visible.includes('glm-json'), 'original settings are not mutated')
})
