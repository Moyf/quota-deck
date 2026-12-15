'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { validateConfig, mapResponse, requestJson, connectExtra, MAX_RESPONSE, publicV4 } = require('../src/extra-providers.cjs')
const { normalizePreferences, applyPreferencesPatch, effectiveVisible } = require('../desktop/preferences.cjs')
const glm = require('../examples/glm-json.json')
const response = require('../examples/glm-response.fixture.json')

const copy = value => structuredClone(value)
const simple = () => ({
  id: 'example', name: 'Example', auth: { env: 'EXAMPLE_KEY', header: 'Authorization', prefix: 'Bearer ' },
  request: { url: 'https://quota.example.com/usage' },
  slots: [{ id: 'primary', label: '今日', used: { path: ['used'], unit: 'count' }, limit: { path: ['limit'], unit: 'count' }, reset: { path: ['reset'], unit: 'in-seconds' } }]
})
function fakeRequest({ status = 200, body = '{"used":2,"limit":10,"reset":60}', headers = {}, onRequest = () => {} } = {}) {
  return (url, options, callback) => {
    onRequest(url, options)
    const req = new EventEmitter()
    req.end = () => queueMicrotask(() => {
      const res = new PassThrough()
      res.statusCode = status
      res.headers = headers
      callback(res)
      if (!res.destroyed) res.end(body)
    })
    req.destroy = () => {}
    return req
  }
}
const resolve4 = async () => ['8.8.8.8']

test('缺省私网配置在已绑定时可请求，拒绝变化地址和明确禁用', async () => {
  const config = simple()
  let sent = 0
  const request = fakeRequest({ onRequest: () => { sent++ } })
  const options = { approvedAddresses: ['10.1.2.3'], allowPreviouslyApprovedPrivate: true, resolve4: async () => ['10.1.2.3'], request }
  await requestJson(config, 'synthetic-secret', options)
  assert.equal(sent, 1)
  await assert.rejects(requestJson(config, 'synthetic-secret', { ...options, resolve4: async () => ['10.1.2.4'] }), /已变化/)
  config.request.allowPrivate = false
  await assert.rejects(requestJson(config, 'synthetic-secret', options), /非公网/)
  assert.equal(sent, 1)
})

test('自动查询允许明确配置的私网并固定本次解析，拒绝保留地址', async () => {
  const config = simple()
  config.request.allowPrivate = true
  let connected = 0
  const request = fakeRequest({ onRequest: (_url, options) => {
    connected++
    options.lookup('quota.example.com', {}, (_error, ip) => assert.equal(ip, '192.168.44.9'))
  } })
  await requestJson(config, 'synthetic-secret', { approvedAddresses: ['192.168.44.9'], resolve4: async () => ['192.168.44.9'], request })
  assert.equal(connected, 1)
  for (const ip of ['127.0.0.1', '169.254.169.254', '100.64.0.1']) {
    await assert.rejects(requestJson(config, 'synthetic-secret', { approvedAddresses: [ip], resolve4: async () => [ip], request }))
  }
  config.request.allowPrivate = false
  await assert.rejects(requestJson(config, 'synthetic-secret', { approvedAddresses: ['192.168.44.9'], resolve4: async () => ['192.168.44.9'], request }))
  assert.equal(connected, 1)
})

test('配置校验拒绝额外字段、内嵌凭据和非法映射', () => {
  assert.equal(validateConfig(glm), glm)
  assert.equal(validateConfig({ ...glm, visible: false }).visible, false)
  assert.equal(validateConfig({ ...glm, display: { daily: true, balance: true, rate: false } }).display.daily, true)
  assert.throws(() => validateConfig({ ...glm, display: { daily: 'yes' } }), /display/)
  assert.throws(() => validateConfig({ ...glm, visible: 'false' }), /visible/)
  for (const change of [
    c => { c.auth.secret = 'secret' }, c => { c.request.url = 'http://example.com/' },
    c => { c.request.url = 'https://name:pass@example.com/' }, c => { c.request.url = 'https://example.com/?key=secret' },
    c => { c.request.url = 'https://127.0.0.1/' }, c => { c.request.url = 'https://example.com:443/' },
    c => { c.request.url = 'https://example.com/?' }, c => { c.id = 'constructor' },
    c => { c.slots[0].used.path = ['__proto__'] }, c => { c.slots[0].reset = null },
    c => { c.slots[0].used.unit = 'script' }, c => { c.success = null }
  ]) {
    const config = copy(glm); change(config)
    assert.throws(() => validateConfig(config))
  }
  const secretKey = copy(glm); secretKey.auth['synthetic-secret'] = true
  assert.throws(() => validateConfig(secretKey), error => !error.message.includes('synthetic-secret'))
})

test('网站可使用 HTTPS 路径并保留地址安全限制', () => {
  assert.doesNotThrow(() => validateConfig({ ...simple(), website: 'https://example.com/ui/credits' }))
  for (const website of ['http://example.com/ui', 'https://user@example.com/ui', 'https://example.com:443/ui', 'https://127.0.0.1/ui', 'https://example.com/ui?x=y', 'https://example.com/ui#fragment']) {
    assert.throws(() => validateConfig({ ...simple(), website }))
  }
})

test('GLM 合成响应映射、错误响应及数组筛选', () => {
  assert.deepEqual(mapResponse(glm, response).windows[0], { id: 'primary', label: '5h 窗口', usedPercent: 42, resetAt: 1900000000000, periodMs: 18000000 })
  assert.throws(() => mapResponse(glm, { success: false, data: response.data }), /接口报告查询失败/)
  assert.deepEqual(mapResponse(glm, { success: true, data: { limits: [] } }).windows, [])
  const strict = copy(glm); delete strict.slots[0].used.path[2].first
  assert.throws(() => mapResponse(strict, { success: true, data: { limits: [response.data.limits[0], response.data.limits[0]] } }), /筛选/)
})

test('单位、时间与额外窗口换算，不猜测缺失值', () => {
  const config = simple()
  config.slots[0].used.unit = 'megabytes'; config.slots[0].limit.unit = 'gigabytes'
  config.slots.push({ id: 'weekly', label: '每周', used: { path: ['weekly'], unit: 'percent' }, reset: { path: ['date'], unit: 'iso' }, period: { value: 7, unit: 'days' } })
  config.slots.push({ id: 'monthly', label: '每月', used: { path: ['monthly'], unit: 'percent' }, reset: { path: ['epoch'], unit: 'unix-seconds' } })
  const windows = mapResponse(config, { used: 500, limit: 1, reset: 60, weekly: 30, date: '2030-01-01T00:00:00Z', monthly: 50, epoch: 1900000000 }, 100000).windows
  assert.equal(windows[0].usedPercent, 50); assert.equal(windows[0].resetAt, 160000)
  assert.equal(windows[1].periodMs, 604800000); assert.equal(windows[1].resetAt, Date.parse('2030-01-01T00:00:00Z'))
  assert.equal(windows[2].resetAt, 1900000000000)
  assert.throws(() => mapResponse(config, { used: 1, limit: 0, reset: 1 }), /上限/)
  assert.throws(() => mapResponse(simple(), { used: '1', limit: 3, reset: 1 }), /非负数字/)
})

test('只连接解析后的公网 IPv4，TLS 使用原始域名，凭据只进入指定请求头', async () => {
  const config = simple(); let calls = 0
  const payload = await requestJson(config, 'synthetic-secret', { resolve4, request: fakeRequest({ onRequest(url, options) {
    calls++
    assert.equal(url.hostname, 'quota.example.com')
    assert.equal(options.headers.Authorization, 'Bearer synthetic-secret')
    assert.equal(options.family, 4)
    options.lookup('quota.example.com', {}, (error, ip, family) => { assert.equal(error, null); assert.equal(ip, '8.8.8.8'); assert.equal(family, 4) })
    assert.equal(options.agent, false)
  } }) })
  assert.equal(calls, 1)
  assert.equal(mapResponse(config, payload, 100000).windows[0].usedPercent, 20)
  assert.doesNotMatch(JSON.stringify(mapResponse(config, payload)), /synthetic-secret/)
  for (const ip of ['127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '192.168.1.1', '198.18.0.1', '203.0.113.1', '::1']) assert.equal(publicV4(ip), false)
  await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: async () => ['8.8.8.8', '127.0.0.1'], request: fakeRequest({ onRequest: () => assert.fail('must not request') }) }), /非公网/)
  await assert.rejects(requestJson(config, 'bad\nsecret', { resolve4, request: fakeRequest() }), /API Key/)
})

test('重定向、错误响应、压缩、过大和无效 JSON 均安全失败', async () => {
  for (const fixture of [
    { status: 302, headers: { location: 'https://evil.example/secret' } },
    { status: 401, body: 'synthetic-secret' }, { headers: { 'content-encoding': 'gzip' } },
    { headers: { 'content-length': String(MAX_RESPONSE + 1) } },
    { body: 'x'.repeat(MAX_RESPONSE + 1) }, { body: 'synthetic-secret' }
  ]) {
    let calls = 0
    await assert.rejects(requestJson(simple(), 'synthetic-secret', { resolve4, request: fakeRequest({ ...fixture, onRequest: () => { calls++ } }) }), error => {
      assert.doesNotMatch(error.message, /synthetic-secret|evil\.example/)
      return true
    })
    assert.equal(calls, 1)
  }
})

test('额外来源与原有卡片偏好共存', () => {
  const restored = normalizePreferences({ order: ['codex', 'glm'], visible: ['codex'] }, ['example'])
  assert.deepEqual(restored.order, ['codex', 'glm', 'antigravity', 'example'])
  assert.deepEqual(restored.visible, ['codex', 'example'])
  const updated = applyPreferencesPatch(restored, { collapsed: { example: true }, order: ['example', 'codex', 'glm', 'antigravity'] }, ['example'])
  assert.equal(updated.collapsed.example, true)
  assert.deepEqual(updated.order, ['example', 'codex', 'glm', 'antigravity'])
})

test('模拟完整连接流程：确认之前不联网，成功后只返回展示数据', async () => {
  const config = simple()
  const events = []
  const transport = (provider, secret) => {
    events.push('network')
    return requestJson(provider, secret, { resolve4, request: fakeRequest() })
  }
  const denied = await connectExtra(config, 'synthetic-secret', async info => {
    events.push('confirm')
    assert.deepEqual(info, { domain: 'quota.example.com', header: 'Authorization', addresses: ['8.8.8.8'] })
    return false
  }, transport, { resolve4 })
  assert.equal(denied, null)
  assert.deepEqual(events, ['confirm'])
  const result = await connectExtra(config, 'synthetic-secret', async () => { events.push('confirm'); return true }, transport, { resolve4 })
  assert.deepEqual(events, ['confirm', 'confirm', 'network'])
  assert.equal(result.windows[0].usedPercent, 20)
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/)
})

test('DNS 进行中或刚返回时撤销授权，绝不会创建 HTTPS 请求', async () => {
  for (const abortAfterDns of [false, true]) {
    const controller = new AbortController()
    let resolveDns
    let requests = 0
    const pending = requestJson(simple(), 'synthetic-secret', {
      signal: controller.signal,
      resolve4: () => new Promise(resolve => { resolveDns = resolve }),
      request: fakeRequest({ onRequest: () => { requests++ } })
    })
    if (abortAfterDns) resolveDns(['8.8.8.8'])
    controller.abort()
    await assert.rejects(pending, /授权已撤销/)
    if (!abortAfterDns) resolveDns(['8.8.8.8'])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests, 0)
  }
})

test('撤销会传递给 HTTPS 请求，连接测试不会在确认后使用已撤销凭据', async () => {
  const controller = new AbortController()
  let passedSignal
  let sendCount = 0
  const request = (_url, options) => {
    passedSignal = options.signal
    const req = new EventEmitter()
    req.destroy = () => {}
    req.end = () => { sendCount++; options.signal.addEventListener('abort', () => req.emit('error', new Error('aborted'))) }
    return req
  }
  const pending = requestJson(simple(), 'synthetic-secret', { signal: controller.signal, resolve4, request })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sendCount, 1)
  controller.abort()
  assert.equal(passedSignal.aborted, true)
  await assert.rejects(pending, /授权已撤销/)
  const duringConfirm = new AbortController()
  await assert.rejects(connectExtra(simple(), 'synthetic-secret', async () => { duringConfirm.abort(); return true }, () => assert.fail('must not request'), { signal: duringConfirm.signal, resolve4 }), /授权已撤销/)
})

test('隐藏唯一可见来源时临时显示内置卡片，恢复后不改变原偏好', () => {
  const selected = ['example']
  assert.deepEqual(effectiveVisible(selected, [{ id: 'example', visible: false }]), ['glm'])
  assert.deepEqual(selected, ['example'])
  assert.deepEqual(effectiveVisible(selected, [{ id: 'example', visible: true }]), ['example'])
  assert.deepEqual(effectiveVisible(['codex', 'example'], [{ id: 'example', visible: false }]), ['codex'])
})


test('私网需要显式配置并确认实际地址，DNS 变化后拒绝发送密钥', async () => {
  const config = simple()
  const noRequest = fakeRequest({ onRequest: () => assert.fail('must not request') })
  const privateDns = async () => ['192.168.44.9']
  await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: privateDns, request: noRequest }), /非公网/)
  config.request.allowPrivate = true
  await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: privateDns, request: noRequest }), /网络绑定/)
  for (const ip of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '203.0.113.1', '::1']) {
    await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: async () => [ip], approvedAddresses: [ip], request: noRequest }), /不支持/)
  }
  let requests = 0
  let approved
  const transport = async (provider, secret, options) => requestJson(provider, secret, { ...options, resolve4: privateDns, request: fakeRequest({ onRequest: (_url, opts) => {
    requests++
    opts.lookup('quota.example.com', {}, (_error, ip) => assert.equal(ip, '192.168.44.9'))
  } }) })
  assert.equal(await connectExtra(config, 'synthetic-secret', async info => { assert.deepEqual(info.addresses, ['192.168.44.9']); return false }, transport, { resolve4: privateDns }), null)
  assert.equal(requests, 0)
  await connectExtra(config, 'synthetic-secret', async info => { approved = info.addresses; return true }, transport, { resolve4: privateDns })
  assert.equal(requests, 1)
  await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: async () => ['192.168.44.10'], approvedAddresses: approved, request: noRequest }), /已变化/)
  for (const changed of [['127.0.0.1'], ['192.168.44.9', '169.254.169.254'], []]) {
    await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: async () => changed, approvedAddresses: approved, request: noRequest }), error => error.code === 'EXTRA_DNS_CHANGED')
  }
})

test('未配置私网选项时仍须在连接流程确认地址，明确禁用时拒绝', async () => {
  const config = simple()
  const privateDns = async () => ['10.8.7.6']
  const noRequest = fakeRequest({ onRequest: () => assert.fail('must not request') })
  await assert.rejects(requestJson(config, 'synthetic-secret', { resolve4: privateDns, request: noRequest }), /非公网/)
  let calls = 0
  const transport = (provider, secret, options) => requestJson(provider, secret, { ...options, resolve4: privateDns, request: fakeRequest({ onRequest: (_url, opts) => {
    calls++
    assert.equal(opts.headers.Authorization, 'Bearer synthetic-secret')
    opts.lookup('quota.example.com', {}, (_err, ip) => assert.equal(ip, '10.8.7.6'))
  } }) })
  assert.equal(await connectExtra(config, 'synthetic-secret', async info => { assert.deepEqual(info.addresses, ['10.8.7.6']); return false }, transport, { resolve4: privateDns }), null)
  assert.equal(calls, 0)
  await connectExtra(config, 'synthetic-secret', async () => true, transport, { resolve4: privateDns })
  assert.equal(calls, 1)
  await assert.rejects(connectExtra(config, 'synthetic-secret', async () => true, (provider, secret, options) => requestJson(provider, secret, { ...options, resolve4: async () => ['10.8.7.7'], request: noRequest }), { resolve4: privateDns }), /已变化/)
  config.request.allowPrivate = false
  await assert.rejects(connectExtra(config, 'synthetic-secret', async () => assert.fail('must not confirm'), transport, { resolve4: privateDns }), /非公网/)
  for (const ip of ['100.64.0.1', '127.0.0.1', '169.254.169.254', '203.0.113.1']) {
    delete config.request.allowPrivate
    await assert.rejects(connectExtra(config, 'synthetic-secret', async () => assert.fail('must not confirm'), transport, { resolve4: async () => ['10.8.7.6', ip] }), /非公网/)
  }
})


test('GLM JSON 映射套餐与动态明细，缺失可选字段不影响主窗口', () => {
  const fixture = copy(response)
  fixture.data.level = 'sample-plan'
  fixture.data.limits.push({ type: 'TIME_LIMIT', usage: 100, currentValue: 12, remaining: 88 })
  fixture.data.limits.push({ type: 'OTHER', usage: 9, currentValue: 3, remaining: 6 })
  const result = mapResponse(glm, fixture)
  assert.equal(result.planType, 'sample-plan')
  assert.deepEqual(result.details, [
    { type: 'TIME_LIMIT', label: 'MCP 余额', current: 12, total: 100, remaining: 88 },
    { type: 'OTHER', label: 'OTHER', current: 3, total: 9, remaining: 6 }
  ])
  assert.equal(result.windows[0].usedPercent, 42)
  assert.deepEqual(mapResponse(glm, response).details, [])
  const invalid = copy(glm); invalid.details.currentField = '__proto__'
  assert.throws(() => validateConfig(invalid), /字段名无效/)
})
