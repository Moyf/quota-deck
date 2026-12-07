'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { MAX_ENCRYPTED_KEY_BYTES, readEncryptedKeyFile } = require('./bounded-key-file.cjs')

async function usable(safeStorage) {
  // 同步后端标识无法证明 Linux 异步 provider 不会使用公开的固定回退密钥。
  return process.platform !== 'linux' && await safeStorage.isAsyncEncryptionAvailable()
}

function createGlmKeyStore(file, safeStorage) {
  return {
    async read() {
      try {
        const encrypted = await readEncryptedKeyFile(file)
        if (!encrypted.length) return ''
        if (!(await usable(safeStorage))) throw new Error('系统加密不可用，请通过 GLM_API_KEY 环境变量配置')
        const { result } = await safeStorage.decryptStringAsync(encrypted)
        return result
      } catch (error) {
        if (error.code === 'ENOENT') return ''
        if (error.message === '系统加密不可用，请通过 GLM_API_KEY 环境变量配置') throw error
        throw new Error('无法读取本机保存的 GLM API Key，请重新配置')
      }
    },
    async write(key) {
      if ((process.platform === 'linux' || key) && !(await usable(safeStorage)))
        throw new Error('系统加密不可用，请通过 GLM_API_KEY 环境变量配置')
      const temp = `${file}.${randomUUID()}.tmp`
      let tempCreated = false
      try {
        const data = key ? await safeStorage.encryptStringAsync(key) : Buffer.alloc(0)
        if (!Buffer.isBuffer(data) || (key && !data.length) || data.length > MAX_ENCRYPTED_KEY_BYTES)
          throw new Error()
        await fs.mkdir(path.dirname(file), { recursive: true })
        const handle = await fs.open(temp, 'wx', 0o600)
        tempCreated = true
        try {
          await handle.writeFile(data)
        } finally {
          await handle.close()
        }
        await fs.rename(temp, file)
        tempCreated = false
      } catch {
        if (tempCreated) await fs.unlink(temp).catch(() => {})
        throw new Error('无法保存 GLM API Key，请检查用户数据目录的写入权限')
      }
    }
  }
}

module.exports = { createGlmKeyStore }
