'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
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

test('不同账号历史分组隔离，重启后稳定，磁盘不写账号或凭据', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-scope-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'scope.enc')
  const storage = fakeSafeStorage()
  const store = createHistoryScopeStore(file, storage)
  const first = await store.forAccount('fictional-account-a')
  const second = await store.forAccount('fictional-account-b')
  assert.notEqual(first, second)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(await createHistoryScopeStore(file, storage).forAccount('fictional-account-a'), first)
  const disk = await fs.readFile(file)
  assert.equal(disk.includes('fictional-account-a'), false)
  assert.equal(disk.includes('fictional-account-b'), false)
})

test('加密不可用或密钥损坏时拒绝明文降级，且保留损坏的原文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-scope-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'scope.enc')
  const unavailable = { async isAsyncEncryptionAvailable() { return false } }
  await assert.rejects(createHistoryScopeStore(file, unavailable).forAccount('fictional-account'))
  await assert.rejects(fs.access(file), { code: 'ENOENT' })
  await fs.writeFile(file, 'broken')
  await assert.rejects(createHistoryScopeStore(file, fakeSafeStorage()).forAccount('fictional-account'))
  assert.equal(await fs.readFile(file, 'utf8'), 'broken')
})
