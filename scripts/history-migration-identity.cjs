'use strict'
// This helper returns the account scope only in memory. It never creates a key or accesses the network.
const { TextDecoder } = require('node:util')
const { codexHistoryIdentity } = require('../src/quota.cjs')
const { createHistoryScopeStore } = require('../desktop/history-scope.cjs')
const MAX_AUTH_BYTES = 1024 * 1024
async function existingHistoryScope({ authBytes, keyFile, safeStorage }) {
  if (!Buffer.isBuffer(authBytes) || authBytes.length > MAX_AUTH_BYTES) throw new Error('无法确认当前账号')
  let tokens
  try { tokens = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(authBytes)).tokens } catch { throw new Error('无法确认当前账号') }
  const accountId = typeof tokens?.account_id === 'string' ? tokens.account_id.trim() : ''
  const accessToken = typeof tokens?.access_token === 'string' ? tokens.access_token.trim() : ''
  const identity = accessToken && accountId ? codexHistoryIdentity(tokens, accountId) : null
  if (!identity) throw new Error('无法确认当前账号')
  try { return await createHistoryScopeStore(keyFile, safeStorage).forExistingAccount(identity) }
  catch { throw new Error('无法读取现有历史分组密钥') }
}
module.exports = { existingHistoryScope }
