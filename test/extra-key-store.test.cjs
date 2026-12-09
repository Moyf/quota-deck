'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { createExtraKeyStore } = require('../desktop/extra-key-store.cjs')
const makeStore = file => ({
  async read() { try { return await fs.readFile(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return ''; throw e } },
  async write(value) { await fs.writeFile(file, value, { flag: 'wx' }) }
})
const example = { id: 'sample', name: 'Example', request: { url: 'https://example.com/usage' }, auth: { env: 'EXAMPLE_KEY', header: 'Authorization' } }
test('旧版名称绑定先验证原身份再迁移，迁移后可修改显示名称', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-legacy-binding-'))
  const token = '11111111-1111-4111-8111-111111111111'
  const legacy = createHash('sha256').update(JSON.stringify([example.id, example.name, example.request.url, example.auth.env, example.auth.header, ''])).digest('hex')
  await fs.writeFile(path.join(dir, 'extra-key-binding-sample.json'), JSON.stringify({ version: 1, token }))
  const encryptedFile = path.join(dir, `extra-key-v2-sample-${token}.enc`)
  await fs.writeFile(encryptedFile, JSON.stringify({ version: 1, token, identity: legacy, key: 'synthetic-key' }))
  const replaceStore = file => ({ read: async () => fs.readFile(file, 'utf8'), write: async value => fs.writeFile(file, value) })
  const store = createExtraKeyStore(dir, null, replaceStore)
  assert.equal(await store.read({ ...example, name: 'changed too early' }), '', 'legacy record needs the original name')
  const before = await fs.readFile(encryptedFile, 'utf8')
  assert.ok((await store.reconcile([{ ...example, name: 'changed too early' }])).has('sample'))
  assert.equal(await fs.readFile(encryptedFile, 'utf8'), before, 'unverifiable legacy identity is preserved')
  assert.equal((await store.reconcile([example])).size, 0, 'original identity can be safely migrated')
  assert.equal(await store.read(example), 'synthetic-key')
  assert.equal(JSON.parse(await fs.readFile(encryptedFile, 'utf8')).version, 2)
  assert.equal(await createExtraKeyStore(dir, null, replaceStore).read({ ...example, name: 'new display name' }), 'synthetic-key')
  assert.equal(await store.read({ ...example, request: { url: 'https://other.example/usage' } }), '')
})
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
  await store.reconcile([changed])
  store = createExtraKeyStore(dir, null, makeStore)
  await store.reconcile([example])
  assert.equal(await store.read(example), '', 'A to B to A cannot resurrect a key after restart')
  await store.write(example, 'synthetic-new')
  const changedName = { ...example, name: 'Other source' }
  assert.equal(await store.read(changedName), 'synthetic-new', 'display name does not change credential recipient')
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), 'synthetic-new', 'binding survives restart')
  await store.reconcile([])
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), '', 'deleted and identical ID re-added requires new key')
  assert.equal(await store.read(changed), '', 'reused ID cannot inherit key')
  await store.write(changed, 'synthetic-other')
  assert.equal(await store.read(changed), 'synthetic-other')
  assert.equal(await store.read(example), '')
  assert.equal(await fs.readFile(legacy, 'utf8'), 'synthetic-legacy')
  const files = (await fs.readdir(dir)).filter(name => name.startsWith('extra-key-v2-'))
  const contents = await Promise.all(files.map(name => fs.readFile(path.join(dir, name), 'utf8')))
  assert.equal(contents.filter(text => text.includes('synthetic-new')).length, 0, 'replacement erases prior bound ciphertext')
  assert.equal(contents.filter(text => text.includes('synthetic-other')).length, 1)
  await store.write(changed, '')
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(changed), '')
  const cleared = await Promise.all(files.map(name => fs.readFile(path.join(dir, name), 'utf8')))
  assert.ok(cleared.every(text => text === ''), 'clearing erases every bound ciphertext')
  assert.equal(await fs.readFile(legacy, 'utf8'), 'synthetic-legacy', 'unbound legacy file is preserved')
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
  const deleting = store.reconcile([])
  resume()
  await Promise.all([saving, deleting])
  assert.equal(await store.read(example), '')
})

test('加密失败和提交失败保留原密钥，重启恢复未完成的暂存', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-transaction-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'old-key')
  const failing = file => ({ ...makeStore(file), async write() { throw new Error('synthetic encryption failure') } })
  store = createExtraKeyStore(dir, null, failing)
  await assert.rejects(store.write(example, 'new-key'))
  assert.equal(await store.read(example), 'old-key')
  const realRename = fs.rename
  let markerRenames = 0
  fs.rename = async (from, to) => {
    if (String(to).endsWith('extra-key-binding-sample.json') && ++markerRenames === 2) throw new Error('synthetic commit failure')
    return realRename(from, to)
  }
  try { await assert.rejects(createExtraKeyStore(dir, null, makeStore).write(example, 'new-key')) }
  finally { fs.rename = realRename }
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), 'old-key', 'interrupted stage retains old key')
  await store.reconcile([example])
  assert.equal(await store.read(example), 'old-key', 'restart recovery keeps old key')
})

test('提交后的清理失败明确报错并在重启时完成清理', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-cleanup-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'old-key')
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (String(to).endsWith('.enc') && String(from).endsWith('.tmp')) throw new Error('synthetic cleanup failure')
    return rename(from, to)
  }
  try { await assert.rejects(store.write(example, 'new-key'), /已保存.*清理失败/) }
  finally { fs.rename = rename }
  store = createExtraKeyStore(dir, null, makeStore)
  assert.equal(await store.read(example), 'new-key')
  await store.reconcile([example])
  const files = (await fs.readdir(dir)).filter(name => /^extra-key-v2-.*\.enc$/.test(name))
  const contents = await Promise.all(files.map(name => fs.readFile(path.join(dir, name), 'utf8')))
  assert.equal(contents.filter(value => value.includes('old-key')).length, 0)
  assert.equal(await store.read(example), 'new-key')
})

test('损坏的供应商密钥与其他供应商隔离', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-isolation-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const bad = { ...example, id: 'broken' }
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(bad, 'bad-key')
  await store.write(example, 'good-key')
  const failingRead = file => ({ ...makeStore(file), async read() { if (path.basename(file).startsWith('extra-key-v2-broken-')) throw new Error('synthetic decrypt failure'); return makeStore(file).read() } })
  store = createExtraKeyStore(dir, null, failingRead)
  await store.reconcile([bad, example])
  await assert.rejects(store.read(bad))
  assert.equal(await store.read(example), 'good-key')
  store = createExtraKeyStore(dir, null, makeStore)
  await store.reconcile([bad, example])
  await assert.rejects(store.read(bad), /不可用/)
  assert.equal(await store.read(example), 'good-key')
  await store.write(bad, 'replacement-key')
  assert.equal(await store.read(bad), 'replacement-key')
})

test('系统加密服务失败时保留先前已保存的密钥', { skip: process.platform === 'linux' }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-real-encrypt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let failEncryption = false
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async text => { if (failEncryption) throw new Error('synthetic encryption failure'); return Buffer.from(text, 'utf8') },
    decryptStringAsync: async buffer => ({ result: buffer.toString('utf8') })
  }
  let store = createExtraKeyStore(dir, storage)
  await store.write(example, 'old-key')
  failEncryption = true
  await assert.rejects(store.write(example, 'new-key'))
  store = createExtraKeyStore(dir, storage)
  await store.reconcile([example])
  assert.equal(await store.read(example), 'old-key')
})

test('清理持续失败时观察到 B，重启恢复 A 不得重新启用凭据', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-change-cleanup-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'old-a')
  const other = { ...example, request: { url: 'https://other.example/usage' } }
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (String(to).endsWith('.enc') && String(from).endsWith('.tmp')) throw new Error('synthetic cleanup failure')
    return rename(from, to)
  }
  try {
    await assert.rejects(store.write(example, 'new-a'), /清理失败/)
    await store.reconcile([other])
    const record = JSON.parse(await fs.readFile(path.join(dir, 'extra-key-binding-sample.json'), 'utf8'))
    assert.equal(record.phase, 'cleanup')
    assert.equal(record.invalidated, true, 'identity change persisted before failed cleanup')
    store = createExtraKeyStore(dir, null, makeStore)
    await store.reconcile([other])
    await assert.rejects(store.read(example), /不可用/)
  } finally { fs.rename = rename }
  store = createExtraKeyStore(dir, null, makeStore)
  await store.reconcile([example])
  assert.equal(await store.read(example), '', 'recovery cannot revive A')
  const record = JSON.parse(await fs.readFile(path.join(dir, 'extra-key-binding-sample.json'), 'utf8'))
  assert.equal(record.token, null)
  const files = (await fs.readdir(dir)).filter(name => /^extra-key-v2-.*\.enc$/.test(name))
  const contents = await Promise.all(files.map(name => fs.readFile(path.join(dir, name), 'utf8')))
  assert.ok(contents.some(value => value.includes('new-a')), 'invalidated committed ciphertext is retained for recovery')
  await store.write(example, 'fresh-a')
  assert.equal(await store.read(example), 'fresh-a')
})

test('暂存失败恢复受阻时观察到身份变更仍持久撤销旧绑定', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-change-staging-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'old-a')
  const other = { ...example, request: { url: 'https://other.example/usage' } }
  const rename = fs.rename
  let markerWrites = 0
  fs.rename = async (from, to) => {
    if (String(to).endsWith('extra-key-binding-sample.json') && ++markerWrites === 2) throw new Error('synthetic commit failure')
    if (String(to).endsWith('.enc') && String(from).endsWith('.tmp')) throw new Error('synthetic cleanup failure')
    return rename(from, to)
  }
  try {
    await assert.rejects(store.write(example, 'candidate-a'))
    await store.reconcile([other])
    const record = JSON.parse(await fs.readFile(path.join(dir, 'extra-key-binding-sample.json'), 'utf8'))
    assert.equal(record.phase, 'staging')
    assert.equal(record.invalidated, true)
  } finally { fs.rename = rename }
  store = createExtraKeyStore(dir, null, makeStore)
  await store.reconcile([example])
  assert.equal(await store.read(example), '')
})
for (const pendingCleanup of [false, true]) {
  test(`失效标记写入失败拒绝身份切换并保留待撤销状态 ${pendingCleanup ? '待清理' : '正常'}`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-invalidation-fail-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    let store = createExtraKeyStore(dir, null, makeStore)
    await store.write(example, 'synthetic-old')
    const other = { ...example, request: { url: 'https://other.example/usage' } }
    const rename = fs.rename
    if (pendingCleanup) {
      fs.rename = async (from, to) => {
        if (String(to).endsWith('.enc') && String(from).endsWith('.tmp')) throw new Error('synthetic cleanup failure')
        return rename(from, to)
      }
      try { await assert.rejects(store.write(example, 'synthetic-new'), /清理失败/) }
      finally { fs.rename = rename }
    }
    fs.rename = async (from, to) => {
      if (String(to).endsWith('extra-key-binding-sample.json')) throw new Error('synthetic marker failure')
      return rename(from, to)
    }
    try {
      await assert.rejects(store.reconcile([other]), { code: 'EXTRA_KEY_INVALIDATION_FAILED' })
      await assert.rejects(store.read(example), /不可用/)
      await assert.rejects(store.reconcile([example]), { code: 'EXTRA_KEY_INVALIDATION_FAILED' })
      await assert.rejects(store.write(example, 'other-key'), /撤销尚未保存/)
      const restarted = createExtraKeyStore(dir, null, makeStore)
      await assert.rejects(restarted.reconcile([other]), { code: 'EXTRA_KEY_INVALIDATION_FAILED' })
    } finally { fs.rename = rename }
    await store.reconcile([example])
    assert.equal(await store.read(example), '')
    store = createExtraKeyStore(dir, null, makeStore)
    await store.reconcile([example])
    assert.equal(await store.read(example), '', 'persisted invalidation survives restart')
  })
}

test('完全无法写入且重启后先恢复 A 时无法记住未提交的 B', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-invalidation-boundary-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'synthetic-a')
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (String(to).endsWith('extra-key-binding-sample.json')) throw new Error('synthetic marker failure')
    return rename(from, to)
  }
  try { await assert.rejects(store.reconcile([{ ...example, request: { url: 'https://other.example/usage' } }]), { code: 'EXTRA_KEY_INVALIDATION_FAILED' }) }
  finally { fs.rename = rename }
  store = createExtraKeyStore(dir, null, makeStore)
  await store.reconcile([example])
  assert.equal(await store.read(example), 'synthetic-a', 'no process can recover an observation that was never persisted')
})

test('解密失败且无法持久隔离时拒绝继续加载', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-quarantine-fail-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await createExtraKeyStore(dir, null, makeStore).write(example, 'synthetic-a')
  const failingRead = file => ({ ...makeStore(file), async read() { throw new Error('synthetic decrypt failure') } })
  const store = createExtraKeyStore(dir, null, failingRead)
  const rename = fs.rename
  fs.rename = async (from, to) => {
    if (String(to).endsWith('extra-key-binding-sample.json')) throw new Error('synthetic marker failure')
    return rename(from, to)
  }
  try { await assert.rejects(store.reconcile([example]), { code: 'EXTRA_KEY_INVALIDATION_FAILED' }) }
  finally { fs.rename = rename }
  await store.reconcile([example])
  assert.equal(await store.read(example), '')
})

test('绑定标记不可读时只阻止该来源，恢复后先撤销旧绑定', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-marker-read-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const healthy = { ...example, id: 'healthy' }
  const other = { ...example, request: { url: 'https://other.example/usage' } }
  let store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'old-a')
  await store.write(healthy, 'good')
  const open = fs.open
  fs.open = async (file, ...args) => {
    if (String(file).endsWith('extra-key-binding-sample.json')) throw Object.assign(new Error('synthetic read denial'), { code: 'EACCES' })
    return open(file, ...args)
  }
  try {
    let blocked = await store.reconcile([other, healthy])
    assert.deepEqual([...blocked], ['sample'])
    assert.equal(await store.read(healthy), 'good')
    await assert.rejects(store.read(example))
    await assert.rejects(store.write(example, 'new-a'), /撤销尚未保存/)
    blocked = await store.reconcile([example, healthy])
    assert.ok(blocked.has('sample'), 'changing back cannot clear unverified state')
    const restarted = createExtraKeyStore(dir, null, makeStore)
    blocked = await restarted.reconcile([other, healthy])
    assert.ok(blocked.has('sample'), 'startup with B also rejects unverified identity')
  } finally { fs.open = open }
  assert.equal((await store.reconcile([example, healthy])).size, 0)
  assert.equal(await store.read(example), '')
  store = createExtraKeyStore(dir, null, makeStore)
  await store.reconcile([example, healthy])
  assert.equal(await store.read(example), '')
  assert.equal(await store.read(healthy), 'good')
})

test('复核过程中标记变为不可读也拒绝该身份', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-marker-race-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = createExtraKeyStore(dir, null, makeStore)
  await store.write(example, 'old-a')
  const open = fs.open
  let reads = 0
  fs.open = async (file, ...args) => {
    if (String(file).endsWith('extra-key-binding-sample.json') && ++reads === 2) throw Object.assign(new Error('synthetic read race'), { code: 'EACCES' })
    return open(file, ...args)
  }
  try { assert.ok((await store.reconcile([{ ...example, request: { url: 'https://other.example/usage' } }])).has('sample')) }
  finally { fs.open = open }
  await store.reconcile([example])
  assert.equal(await store.read(example), '')
})
