'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { createExtraKeyStore } = require('../desktop/extra-key-store.cjs')
const makeStore = file => ({
  async read() { try { return await fs.readFile(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return ''; throw e } },
  async write(value) { await fs.writeFile(file, value, { flag: 'wx' }) }
})
const example = { id: 'sample', name: 'Example', request: { url: 'https://example.com/usage' }, auth: { env: 'EXAMPLE_KEY', header: 'Authorization' } }
test('密钥绑定来源，旧文件保留，删除和复用 ID 不能继承', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-binding-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const legacy = path.join(dir, 'extra-key-sample.enc')
  await fs.writeFile(legacy, 'synthetic-legacy')
  let store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), '', 'legacy key has no provenance')
  await store.write(example, 'synthetic-new')
  assert.equal(await store.read(example), 'synthetic-new')
  const changed = structuredClone(example)
  changed.request.url = 'https://other.example/usage'
  assert.equal(await store.read(changed), '', 'changed endpoint cannot read key')
  const changedName = { ...example, name: 'Other source' }
  assert.equal(await store.read(changedName), '')
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), 'synthetic-new', 'binding survives restart')
  await store.invalidateAbsent([])
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), '', 'deleted and identical ID re-added requires new key')
  assert.equal(await store.read(changed), '', 'reused ID cannot inherit key')
  await store.write(changed, 'synthetic-other')
  assert.equal(await store.read(changed), 'synthetic-other')
  assert.equal(await store.read(example), '')
  assert.equal(await fs.readFile(legacy, 'utf8'), 'synthetic-legacy')
  assert.equal((await fs.readdir(dir)).filter(name => name.startsWith('extra-key-v2-')).length, 2)
})
test('并发删除使正在保存的绑定失效', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-binding-race-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let resume, started
  const ready = new Promise(resolve => { started = resolve })
  const pausedStore = file => ({ ...makeStore(file), async write(value) { started(); await new Promise(resolve => { resume = resolve }); await makeStore(file).write(value) } })
  const store = createExtraKeyStore(dir, null, pausedStore)
  const saving = store.write(example, 'synthetic-key')
  await ready
  const deleting = store.invalidateAbsent([])
  resume()
  await Promise.all([saving, deleting])
  assert.equal(await store.read(example), '')
})
