'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHmac, randomBytes, randomUUID } = require('node:crypto')

// 只有随机密钥经过系统加密后落盘；账号只在主进程短暂参与 HMAC。
function createHistoryScopeStore(file, safeStorage) {
  let pendingKey

  async function loadKey() {
    if (!(await safeStorage.isAsyncEncryptionAvailable()) ||
        (process.platform === 'linux' &&
          ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())))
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
    async forAccount(accountId) {
      if (typeof accountId !== 'string' || !accountId) throw new Error('无有效账号')
      if (!pendingKey) pendingKey = loadKey().catch(error => { pendingKey = null; throw error })
      const key = await pendingKey
      return createHmac('sha256', Buffer.from(key, 'hex')).update(accountId).digest('hex')
    }
  }
}

module.exports = { createHistoryScopeStore }
