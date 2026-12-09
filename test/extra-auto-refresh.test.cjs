'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// Exercise the actual desktop orchestration with synthetic dependencies; no
// Electron process, credentials, user data or real network are involved.
function harness() {
  const source = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8')
  const begin = source.indexOf('function refreshExtraAutomatically(')
  const end = source.indexOf('\n// Extra providers never hold', begin)
  assert.ok(begin >= 0 && end > begin)
  const config = { id: 'fixture' }
  const context = {
    config, AbortController, Map, Date, Promise,
    shutdownStarted: false, keySaving: false, keyDialogProvider: null,
    extraConfigError: null, extraConfigTransition: false, blockedExtraIds: new Set(),
    automaticExtraRefreshes: new Map(), automaticCredentialIdentities: new Map(), extraRevisions: new Map(),
    extraProviders: [config], providers: {}, intervalMinutes: 5, displayOverrides: {},
    providerId: value => value.id, knownConfig: value => value === config,
    currentCredential: async () => ({ credential: 'synthetic-key', source: 'fixture' }),
    approvalIdentity: (_config, value) => ({ credential: value }),
    requestJson: async () => ({ used: 10 }), mapResponse: (_config, payload) => ({ windows: [{ usedPercent: payload.used }] }),
    effectiveDisplay: () => ({ balance: false, rate: false }), extraHistory: { clear() {}, add() {} },
    publish() {}, appendHistory: async () => {}, extraReloadTail: Promise.resolve()
  }
  vm.runInNewContext(source.slice(begin, end), context)
  return context
}

test('自动查询无确认，失败可见且再次刷新恢复', async () => {
  const h = harness()
  let options
  await h.refreshExtraAutomatically(h.config, async (_config, _key, value) => { options = value; return { used: 42 } })
  assert.equal(options.allowPrivateUnconfirmed, true)
  assert.equal(h.providers.fixture.data.windows[0].usedPercent, 42)
  await h.refreshExtraAutomatically(h.config, async () => { throw new Error('synthetic failure') })
  assert.equal(h.providers.fixture.error, 'synthetic failure')
  await h.refreshExtraAutomatically(h.config, async () => ({ used: 12 }))
  assert.equal(h.providers.fixture.error, null)
  assert.equal(h.providers.fixture.data.windows[0].usedPercent, 12)
})

test('配置或凭据变化使异步读取和旧响应失效', async () => {
  const h = harness()
  let releaseRead
  let requests = 0
  const pendingRead = h.refreshExtraAutomatically(h.config, async () => { requests++; return { used: 1 } }, () => new Promise(resolve => { releaseRead = resolve }))
  h.extraRevisions.set('fixture', 1)
  h.automaticExtraRefreshes.get('fixture').controller.abort()
  releaseRead({ credential: 'synthetic-key', source: 'fixture' })
  await pendingRead
  assert.equal(requests, 0)
  let releaseResponse
  const pendingResponse = h.refreshExtraAutomatically(h.config, () => new Promise(resolve => { releaseResponse = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  h.extraRevisions.set('fixture', 2)
  h.automaticExtraRefreshes.get('fixture').controller.abort()
  releaseResponse({ used: 99 })
  await pendingResponse
  assert.equal(h.providers.fixture, undefined)
  await h.refreshExtraAutomatically(h.config, async () => ({ used: 2 }))
  assert.equal(h.providers.fixture.data.windows[0].usedPercent, 2)
  await h.refreshExtraAutomatically(h.config, async () => { throw new Error('offline') }, async () => ({ credential: 'new-key', source: 'fixture' }))
  assert.equal(h.providers.fixture.data, null, 'a changed credential cannot retain an old snapshot')
})
