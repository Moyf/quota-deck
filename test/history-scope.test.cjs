'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require('node:crypto')
const { createHistoryScopeStore } = require('../desktop/history-scope.cjs')
const { createGlmKeyStore } = require('../desktop/glm-key-store.cjs')

const MAX_KEY_BYTES = 64 * 1024
const identity = { workspaceId: 'fictional-workspace', userId: 'fictional-member' }

function fakeSafeStorage() {
  const key = randomBytes(32)
  return {
    async isAsyncEncryptionAvailable() { return true },
    getSelectedStorageBackend() { return 'test' },
    async encryptStringAsync(value) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), body])
    },
    async decryptStringAsync(data) {
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      decipher.setAuthTag(data.subarray(12, 28))
      return { result: Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8') }
    }
  }
}

test('同工作区不同成员分组隔离，重启后稳定，磁盘不写身份或凭据', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-scope-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'scope.enc')
  const storage = fakeSafeStorage()
  const store = createHistoryScopeStore(file, storage)
  const firstIdentity = { workspaceId: 'fictional-workspace', userId: 'fictional-member-a' }
  const secondIdentity = { workspaceId: 'fictional-workspace', userId: 'fictional-member-b' }
  const first = await store.forAccount(firstIdentity)
  const second = await store.forAccount(secondIdentity)
  assert.notEqual(first, second)
  assert.match(first, /^v2:[0-9a-f]{64}$/)
  assert.notEqual(first, first.slice(3), 'old workspace-only scopes cannot match')
  assert.notEqual(first, await store.forAccount({ ...firstIdentity, workspaceId: 'other-workspace' }))
  assert.equal(await createHistoryScopeStore(file, storage).forAccount(firstIdentity), first)
  const disk = await fs.readFile(file)
  const { result: key } = await storage.decryptStringAsync(disk)
  const legacy = createHmac('sha256', Buffer.from(key, 'hex')).update(firstIdentity.workspaceId).digest('hex')
  assert.notEqual(first, legacy, 'legacy workspace-only group is not reused')
  assert.equal(disk.includes('fictional-workspace'), false)
  assert.equal(disk.includes('fictional-member-a'), false)
  assert.equal(disk.includes('fictional-member-b'), false)
})

test('加密不可用或密钥损坏时拒绝明文降级，且保留损坏的原文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-scope-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'scope.enc')
  const unavailable = { async isAsyncEncryptionAvailable() { return false } }
  const identity = { workspaceId: 'fictional-workspace', userId: 'fictional-member' }
  await assert.rejects(createHistoryScopeStore(file, unavailable).forAccount(identity))
  await assert.rejects(fs.access(file), { code: 'ENOENT' })
  await fs.writeFile(file, 'broken')
  await assert.rejects(createHistoryScopeStore(file, fakeSafeStorage()).forAccount(identity))
  assert.equal(await fs.readFile(file, 'utf8'), 'broken')
})

test('密钥文件限制实际读取，过大、空文件及解密异常不覆盖原文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-key-limit-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'scope.enc')
  let decryptions = 0
  const storage = {
    async isAsyncEncryptionAvailable() { return true },
    async decryptStringAsync(data) {
      decryptions++
      assert.equal(data.length, MAX_KEY_BYTES)
      return { result: 'a'.repeat(64) }
    }
  }
  await fs.writeFile(file, Buffer.alloc(MAX_KEY_BYTES, 1))
  assert.match(await createHistoryScopeStore(file, storage).forAccount(identity), /^v2:/)
  assert.equal(decryptions, 1)
  for (const size of [0, MAX_KEY_BYTES + 1, 64 * 1024 * 1024]) {
    const handle = await fs.open(file, 'w')
    await handle.truncate(size)
    await handle.close()
    const store = createHistoryScopeStore(file, storage)
    for (let attempt = 0; attempt < 2; attempt++)
      await assert.rejects(store.forAccount(identity))
    assert.equal((await fs.stat(file)).size, size)
  }
  assert.equal(decryptions, 1, 'invalid lengths never reach the decryptor')
  await fs.writeFile(file, 'corrupt')
  const corrupt = {
    ...storage,
    async decryptStringAsync() { throw new Error('fictional-secret-in-provider-error') }
  }
  await assert.rejects(createHistoryScopeStore(file, corrupt).forAccount(identity),
    error => !error.message.includes('fictional-secret-in-provider-error'))
  assert.equal(await fs.readFile(file, 'utf8'), 'corrupt')
})

test('并发生成历史密钥时只使用一个赢家，不覆盖已出现的文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-key-race-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'scope.enc')
  const storage = fakeSafeStorage()
  const encrypt = storage.encryptStringAsync
  const count = 4
  let entered = 0, release
  const barrier = new Promise(resolve => { release = resolve })
  storage.encryptStringAsync = async key => {
    if (++entered === count) release()
    await barrier
    return encrypt(key)
  }
  const scopes = await Promise.all(Array.from({ length: count }, () =>
    createHistoryScopeStore(file, storage).forAccount(identity)))
  assert.equal(new Set(scopes).size, 1)
  assert.equal(await createHistoryScopeStore(file, storage).forAccount(identity), scopes[0])
  assert.deepEqual((await fs.readdir(dir)).sort(), ['scope.enc'])

  const competingFile = path.join(dir, 'competing.enc')
  const competitor = fakeSafeStorage()
  const competitorEncrypt = competitor.encryptStringAsync
  competitor.encryptStringAsync = async key => {
    await fs.writeFile(competingFile, 'fictional-existing-file', { flag: 'wx' })
    return competitorEncrypt(key)
  }
  await assert.rejects(createHistoryScopeStore(competingFile, competitor).forAccount(identity))
  assert.equal(await fs.readFile(competingFile, 'utf8'), 'fictional-existing-file')
  assert.deepEqual((await fs.readdir(dir)).sort(), ['competing.enc', 'scope.enc'])
})

test('GLM 密钥文件过大时拒绝读取并保留原文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-glm-limit-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'glm.enc')
  await fs.writeFile(file, Buffer.alloc(MAX_KEY_BYTES + 1, 7))
  let decryptions = 0
  const storage = {
    async isAsyncEncryptionAvailable() { return true },
    async decryptStringAsync() { decryptions++; return { result: 'fictional-key' } }
  }
  await assert.rejects(createGlmKeyStore(file, storage).read())
  assert.equal(decryptions, 0)
  assert.equal((await fs.stat(file)).size, MAX_KEY_BYTES + 1)
})

test('密钥读取限制不依赖事前文件大小，分次读取时增长也不能越界', async () => {
  const file = require.resolve('../desktop/bounded-key-file.cjs')
  const module = { exports: {} }
  let available = 3, read = 0, closed = false
  const handle = {
    async stat() { return { size: 3, isFile: () => true } },
    async read(buffer, offset, length) {
      const bytesRead = Math.min(length, available - read, 4096)
      buffer.fill(7, offset, offset + bytesRead)
      read += bytesRead
      if (read === 3) available = MAX_KEY_BYTES * 2
      return { bytesRead }
    },
    async close() { closed = true }
  }
  const realRequire = createRequire(file)
  vm.runInNewContext(require('node:fs').readFileSync(file, 'utf8'), {
    module, exports: module.exports, Buffer,
    require: spec => spec === 'node:fs/promises' ? { open: async () => handle } : realRequire(spec)
  }, { filename: file })
  assert.equal(module.exports.MAX_ENCRYPTED_KEY_BYTES, MAX_KEY_BYTES)
  await assert.rejects(module.exports.readEncryptedKeyFile('fictional-file'), /过大/)
  assert.equal(read, MAX_KEY_BYTES + 1)
  assert.equal(closed, true)
})

test('异常加密结果不能覆盖已有密钥或创建不可读取的密钥', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-key-write-limit-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const storage = {
    async isAsyncEncryptionAvailable() { return true },
    async encryptStringAsync() { return Buffer.alloc(MAX_KEY_BYTES + 1) }
  }
  const scopeFile = path.join(dir, 'scope.enc')
  await assert.rejects(createHistoryScopeStore(scopeFile, storage).forAccount(identity))
  await assert.rejects(fs.access(scopeFile), { code: 'ENOENT' })
  const glmFile = path.join(dir, 'glm.enc')
  await fs.writeFile(glmFile, 'fictional-old-ciphertext')
  await assert.rejects(createGlmKeyStore(glmFile, storage).write('fictional-key'))
  assert.equal(await fs.readFile(glmFile, 'utf8'), 'fictional-old-ciphertext')
  storage.encryptStringAsync = async () => Buffer.alloc(0)
  await assert.rejects(createGlmKeyStore(glmFile, storage).write('fictional-key'))
  assert.equal(await fs.readFile(glmFile, 'utf8'), 'fictional-old-ciphertext')
})

test('临时文件名发生冲突时不删除其他进程已有文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-key-temp-race-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  function loadWithCollision(relative) {
    const file = require.resolve(relative)
    const module = { exports: {} }
    const realRequire = createRequire(file)
    vm.runInNewContext(require('node:fs').readFileSync(file, 'utf8'), {
      module, exports: module.exports, Buffer, process: { platform: 'win32' },
      require: spec => spec === 'node:crypto'
        ? { ...require('node:crypto'), randomUUID: () => 'fictional-collision' }
        : realRequire(spec)
    }, { filename: file })
    return module.exports
  }
  const storage = fakeSafeStorage()
  const scopeFile = path.join(dir, 'scope.enc')
  const scopeTemp = scopeFile + '.fictional-collision.tmp'
  await fs.writeFile(scopeTemp, 'other-process-scope-temp')
  const { createHistoryScopeStore: createScope } = loadWithCollision('../desktop/history-scope.cjs')
  await assert.rejects(createScope(scopeFile, storage).forAccount(identity))
  assert.equal(await fs.readFile(scopeTemp, 'utf8'), 'other-process-scope-temp')
  await assert.rejects(fs.access(scopeFile), { code: 'ENOENT' })

  const glmFile = path.join(dir, 'glm.enc')
  const glmTemp = glmFile + '.fictional-collision.tmp'
  await fs.writeFile(glmTemp, 'other-process-glm-temp')
  const { createGlmKeyStore: createGlm } = loadWithCollision('../desktop/glm-key-store.cjs')
  await assert.rejects(createGlm(glmFile, storage).write('fictional-key'))
  assert.equal(await fs.readFile(glmTemp, 'utf8'), 'other-process-glm-temp')
  await assert.rejects(fs.access(glmFile), { code: 'ENOENT' })
})

test('Linux 不信任同步后端名称，禁止异步固定密钥回退且不覆盖旧数据', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-linux-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let encryptions = 0
  const storage = {
    async isAsyncEncryptionAvailable() { return true },
    getSelectedStorageBackend() { return 'gnome_libsecret' },
    async encryptStringAsync() { encryptions++; return Buffer.from('v10-fixture') },
    async decryptStringAsync() { throw new Error('must not decrypt') }
  }
  function loadLinuxModule(relative) {
    const file = require.resolve(relative)
    const module = { exports: {} }
    vm.runInNewContext(require('node:fs').readFileSync(file, 'utf8'), {
      module, exports: module.exports, require: createRequire(file),
      process: { platform: 'linux' }, Buffer
    }, { filename: file })
    return module.exports
  }
  const { createHistoryScopeStore: createLinuxHistory } = loadLinuxModule('../desktop/history-scope.cjs')
  const scopeFile = path.join(dir, 'scope.enc')
  const identity = { workspaceId: 'fictional-workspace', userId: 'fictional-member' }
  await assert.rejects(createLinuxHistory(scopeFile, storage).forAccount(identity))
  await assert.rejects(fs.access(scopeFile), { code: 'ENOENT' })
  await fs.writeFile(scopeFile, 'old-encrypted-history-key')
  await assert.rejects(createLinuxHistory(scopeFile, storage).forAccount(identity))
  assert.equal(await fs.readFile(scopeFile, 'utf8'), 'old-encrypted-history-key')

  const { createGlmKeyStore } = loadLinuxModule('../desktop/glm-key-store.cjs')
  const glmFile = path.join(dir, 'glm.enc')
  await fs.writeFile(glmFile, 'old-encrypted-key')
  const glm = createGlmKeyStore(glmFile, storage)
  await assert.rejects(glm.read(), /GLM_API_KEY/)
  await assert.rejects(glm.write('fictional-key'), /GLM_API_KEY/)
  assert.equal(await fs.readFile(glmFile, 'utf8'), 'old-encrypted-key')
  await assert.rejects(glm.write(''), /GLM_API_KEY/)
  assert.equal(await fs.readFile(glmFile, 'utf8'), 'old-encrypted-key')
  const newGlmFile = path.join(dir, 'new-glm.enc')
  await assert.rejects(createGlmKeyStore(newGlmFile, storage).write('fictional-key'), /GLM_API_KEY/)
  await assert.rejects(createGlmKeyStore(newGlmFile, storage).write(''), /GLM_API_KEY/)
  await assert.rejects(fs.access(newGlmFile), { code: 'ENOENT' })
  assert.equal(encryptions, 0)
})
