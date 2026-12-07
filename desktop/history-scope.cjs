'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHmac, randomBytes, randomUUID } = require('node:crypto')

function validIdentityPart(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\s\u0000-\u001f\u007f]/u.test(value)
}

// 只有随机密钥经过系统加密后落盘；成员及工作区仅在主进程参与 HMAC。
function createHistoryScopeStore(file, safeStorage) {
  let pendingKey

  async function loadKey() {
    // Linux 的同步后端名称不能证明异步 provider 不会退回固定密钥。
    if (process.platform === 'linux' || !(await safeStorage.isAsyncEncryptionAvailable()))
      throw new Error('系统加密不可用')

    let encrypted
    try {
      encrypted = await fs.readFile(file)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      const key = randomBytes(32).toString('hex')
      const temp = `${file}.${randomUUID()}.tmp`
      try {
        encrypted = await safeStorage.encryptStringAsync(key)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' })
        await fs.rename(temp, file)
        return key
      } finally {
        await fs.unlink(temp).catch(() => {})
      }
    }
    const { result } = await safeStorage.decryptStringAsync(encrypted)
    if (typeof result !== 'string' || !/^[a-f0-9]{64}$/.test(result))
      throw new Error('历史加密密钥无效')
    return result
  }

  return {
    async forAccount(identity) {
      if (!identity || !validIdentityPart(identity.workspaceId) || !validIdentityPart(identity.userId))
        throw new Error('无有效成员或工作区')
      if (!pendingKey) pendingKey = loadKey().catch(error => { pendingKey = null; throw error })
      const key = await pendingKey
      // 前缀使旧的仅工作区分组绝不与新版成员分组匹配。
      return 'v2:' + createHmac('sha256', Buffer.from(key, 'hex'))
        .update(JSON.stringify(['quota-deck-history-v2', identity.workspaceId, identity.userId])).digest('hex')
    }
  }
}

module.exports = { createHistoryScopeStore }
