'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { approvalIdentity, createExtraApprovalStore } = require('../desktop/extra-approval-store.cjs')

function fixture() {
  const files = new Map()
  const factory = file => ({ read: async () => files.get(file) || '', write: async value => { files.set(file, value) } })
  const store = () => createExtraApprovalStore('isolated', {}, factory)
  return { files, store }
}
const config = { id: 'fictional', request: { url: 'https://example.com/' }, auth: { env: 'FICTIONAL_KEY', header: 'Authorization' } }
const record = { version: 1, ...approvalIdentity(config, 'stored\0fictional-key'), addresses: ['10.0.0.1', '8.8.8.8'] }

test('重启恢复记录前先消费，配置和密钥变化产生不同身份', async () => {
  const f = fixture()
  await f.store().save('fictional', record)
  const restarted = f.store()
  assert.deepEqual(await restarted.consume('fictional'), record)
  assert.equal(await f.store().consume('fictional'), null, 'consumed record cannot survive another restart')
  assert.deepEqual(approvalIdentity({ ...config, name: 'changed' }, 'stored\0fictional-key'), approvalIdentity(config, 'stored\0fictional-key'))
  assert.notDeepEqual(approvalIdentity({ ...config, request: { url: 'https://other.example/path' } }, 'stored\0fictional-key'), approvalIdentity(config, 'stored\0fictional-key'))
  assert.notDeepEqual(approvalIdentity(config, 'stored\0other-key'), approvalIdentity(config, 'stored\0fictional-key'))
})

test('撤销和过期的异步保存不能恢复授权', async () => {
  const f = fixture(), store = f.store()
  await store.save('fictional', record)
  await store.clear('fictional')
  assert.equal(await f.store().consume('fictional'), null)
  assert.equal(await store.save('fictional', record, () => false), false)
  assert.equal(await f.store().consume('fictional'), null)
  await assert.rejects(store.save('fictional', { ...record, addresses: [] }))
})

test('展示字段不影响授权身份，请求目标、网络策略和认证均影响身份', () => {
  const original = approvalIdentity(config, 'source\0key')
  for (const patch of [{ name: 'changed' }, { website: 'https://example.com/path' }, { visible: false }, { slots: [{ label: 'changed' }] }, { display: { balance: true } }]) {
    assert.deepEqual(approvalIdentity({ ...config, ...patch }, 'source\0key'), original)
  }
  for (const patch of [
    { request: { url: 'https://example.com/other' } },
    { request: { url: 'https://other.example/' } },
    { request: { ...config.request, allowPrivate: false } },
    { auth: { ...config.auth, header: 'X-API-Key' } },
    { auth: { ...config.auth, env: 'OTHER_KEY' } },
    { auth: { ...config.auth, prefix: 'Bearer ' } }
  ]) assert.notDeepEqual(approvalIdentity({ ...config, ...patch }, 'source\0key'), original)
  assert.notDeepEqual(approvalIdentity(config, 'other-source\0key'), original)
})

test('无法持久撤销时不返回授权记录', async () => {
  const f = fixture()
  await f.store().save('fictional', record)
  const broken = createExtraApprovalStore('isolated', {}, file => ({ read: async () => f.files.get(file), write: async () => { throw new Error('denied') } }))
  await assert.rejects(broken.consume('fictional'), /denied/)
})
