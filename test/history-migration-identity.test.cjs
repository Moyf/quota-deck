'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHistoryScopeStore } = require('../desktop/history-scope.cjs')
const { existingHistoryScope } = require('../scripts/history-migration-identity.cjs')
const jwt = claims => 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature'
const auth = (workspace = 'fictional-workspace', member = 'fictional-member') => Buffer.from(JSON.stringify({ tokens: {
  account_id: workspace, access_token: 'fictional-opaque',
  id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_user_id: member } })
} }))
const storage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => Buffer.from(text),
  decryptStringAsync: async data => ({ result: data.toString() })
}
test('现有身份分组与应用相同，不创建或覆盖密钥', { skip: process.platform === 'linux' }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-history-id-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const keyFile = path.join(dir, 'scope.enc')
  await assert.rejects(existingHistoryScope({ authBytes: auth(), keyFile, safeStorage: storage }))
  await assert.rejects(fs.stat(keyFile), { code: 'ENOENT' })
  const original = Buffer.from('a'.repeat(64))
  await fs.writeFile(keyFile, original)
  const scope = await existingHistoryScope({ authBytes: auth(), keyFile, safeStorage: storage })
  const expected = await createHistoryScopeStore(keyFile, storage).forAccount({ workspaceId: 'fictional-workspace', userId: 'fictional-member' })
  assert.equal(scope, expected)
  assert.deepEqual(await fs.readFile(keyFile), original)
  const different = await existingHistoryScope({ authBytes: auth('fictional-workspace', 'different-member'), keyFile, safeStorage: storage })
  assert.notEqual(scope, different)
  await assert.rejects(existingHistoryScope({ authBytes: auth(), keyFile, safeStorage: { isAsyncEncryptionAvailable: async () => false } }))
  assert.deepEqual(await fs.readFile(keyFile), original)
})
test('不完整、不匹配及过大的认证数据安全拒绝且不读取密钥', async () => {
  let attempts = 0
  const safeStorage = { async isAsyncEncryptionAvailable() { attempts++; return true } }
  for (const authBytes of [Buffer.from('{}'), Buffer.from('bad'), Buffer.alloc(1024 * 1024 + 1), Buffer.from(JSON.stringify({ tokens: { account_id: 'different', access_token: 'opaque', id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace', chatgpt_user_id: 'member' } }) } }))]) {
    await assert.rejects(existingHistoryScope({ authBytes, keyFile: 'unused', safeStorage }), /无法确认当前账号/)
  }
  assert.equal(attempts, 0)
})
