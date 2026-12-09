'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createExtraNetworkGuard } = require('../desktop/extra-network-guard.cjs')
const { requestIdentity } = require('../desktop/extra-request-identity.cjs')

const config = () => ({ id: 'example', request: { url: 'https://example.com/usage' }, auth: { env: 'EXAMPLE_KEY', header: 'Authorization' } })
const valid = () => true
async function guard() { return createExtraNetworkGuard(await fs.mkdtemp(path.join(os.tmpdir(), 'quota-network-guard-test-'))) }

test('跨重启阻止目标变更与 DNS 重绑定，配置 API 后仅接受选定目标', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-network-guard-test-'))
  const first = createExtraNetworkGuard(dir)
  const original = config()
  assert.equal(await first.check('example', original, ['8.8.8.8'], valid), true)
  const restarted = createExtraNetworkGuard(dir)
  await assert.rejects(restarted.check('example', original, ['10.1.2.3'], valid), /解析地址已变化/)
  const changed = config(); changed.request.url = 'https://other.example/usage'
  await assert.rejects(restarted.check('example', changed, ['8.8.8.8'], valid), /请求目标或认证方式已变化/)
  await restarted.rebind('example', changed, ['8.8.4.4'])
  await assert.rejects(restarted.check('example', original, ['8.8.8.8'], valid), /请求目标或认证方式已变化/)
  assert.equal(await restarted.check('example', changed, ['8.8.4.4'], valid), true)
})

test('旧授权的地址和目标会迁移，过期操作不能创建绑定', async () => {
  const store = await guard()
  const original = config()
  const previous = { config: requestIdentity(original), addresses: ['8.8.8.8'] }
  await assert.rejects(store.check('example', original, ['10.0.0.2'], valid, async () => previous), /解析地址已变化/)
  const changed = config(); changed.request.url = 'https://other.example/usage'
  await assert.rejects(store.check('example', changed, ['8.8.8.8'], valid, async () => previous), /请求目标或认证方式已变化/)
  assert.equal(await store.check('example', original, ['8.8.8.8'], () => false, async () => previous), false)
  assert.equal(await store.check('example', original, ['8.8.8.8'], valid, async () => previous), true)
  await assert.rejects(store.check('example', original, ['8.8.4.4'], valid), /解析地址已变化/)
})
