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
const config = { id: 'fictional', request: { url: 'https://example.com/' } }
const record = { version: 1, ...approvalIdentity(config, 'stored\0fictional-key'), addresses: ['10.0.0.1', '8.8.8.8'] }

test('重启恢复记录前先消费，配置和密钥变化产生不同身份', async () => {
  const f = fixture()
  await f.store().save('fictional', record)
  const restarted = f.store()
  assert.deepEqual(await restarted.consume('fictional'), record)
  assert.equal(await f.store().consume('fictional'), null, 'consumed record cannot survive another restart')
  assert.notDeepEqual(approvalIdentity({ ...config, name: 'changed' }, 'stored\0fictional-key'), approvalIdentity(config, 'stored\0fictional-key'))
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

test('无法持久撤销时不返回授权记录', async () => {
  const f = fixture()
  await f.store().save('fictional', record)
  const broken = createExtraApprovalStore('isolated', {}, file => ({ read: async () => f.files.get(file), write: async () => { throw new Error('denied') } }))
  await assert.rejects(broken.consume('fictional'), /denied/)
})
