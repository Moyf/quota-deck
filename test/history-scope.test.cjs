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
