'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHmac, randomBytes, randomUUID } = require('node:crypto')
const { MAX_ENCRYPTED_KEY_BYTES, readEncryptedKeyFile } = require('./bounded-key-file.cjs')

function validIdentityPart(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\s\u0000-\u001f\u007f]/u.test(value)
}

// 只有随机密钥经过系统加密后落盘；成员及工作区仅在主进程参与 HMAC。
function createHistoryScopeStore(file, safeStorage) {
  let pendingKey

  async function readKey() {
    const encrypted = await readEncryptedKeyFile(file)
    if (!encrypted.length) throw new Error('历史加密密钥无效')
    let result
    try {
      const decrypted = await safeStorage.decryptStringAsync(encrypted)
      result = decrypted?.result
    } catch {
      throw new Error('历史加密密钥无效')
    }
    if (typeof result !== 'string' || !/^[a-f0-9]{64}$/.test(result))
      throw new Error('历史加密密钥无效')
    return result
  }

  async function loadKey() {
    // Linux 的同步后端名称不能证明异步 provider 不会退回固定密钥。
    if (process.platform === 'linux' || !(await safeStorage.isAsyncEncryptionAvailable()))
      throw new Error('系统加密不可用')

    try {
      return await readKey()
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const key = randomBytes(32).toString('hex')
    const temp = `${file}.${randomUUID()}.tmp`
    let tempCreated = false
    try {
      let encrypted
      try {
        encrypted = await safeStorage.encryptStringAsync(key)
      } catch {
        throw new Error('无法加密历史密钥')
      }
      if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > MAX_ENCRYPTED_KEY_BYTES)
        throw new Error('历史加密密钥无效')
      await fs.mkdir(path.dirname(file), { recursive: true })
      const handle = await fs.open(temp, 'wx', 0o600)
      tempCreated = true
      try {
        await handle.writeFile(encrypted)
      } finally {
        await handle.close()
      }
      try {
        // 同目录硬链接原子创建目标，不覆盖其他进程在读取后创建的文件。
        await fs.link(temp, file)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        return await readKey()
      }
      return key
    } finally {
      if (tempCreated) await fs.unlink(temp).catch(() => {})
    }
  }

  function derive(identity, key) {
    if (!identity || !validIdentityPart(identity.workspaceId) || !validIdentityPart(identity.userId))
      throw new Error('无有效成员或工作区')
    return 'v2:' + createHmac('sha256', Buffer.from(key, 'hex'))
      .update(JSON.stringify(['quota-deck-history-v2', identity.workspaceId, identity.userId])).digest('hex')
  }
  return {
    async forAccount(identity) {
      if (!identity || !validIdentityPart(identity.workspaceId) || !validIdentityPart(identity.userId))
        throw new Error('无有效成员或工作区')
      if (!pendingKey) pendingKey = loadKey().catch(error => { pendingKey = null; throw error })
      return derive(identity, await pendingKey)
    },
    async forExistingAccount(identity) {
      if (!identity || !validIdentityPart(identity.workspaceId) || !validIdentityPart(identity.userId))
        throw new Error('无有效成员或工作区')
      if (process.platform === 'linux' || !(await safeStorage.isAsyncEncryptionAvailable()))
        throw new Error('系统加密不可用')
      // Offline migration must never generate or replace the existing scope key.
      return derive(identity, await readKey())
    }
  }
}

module.exports = { createHistoryScopeStore }
