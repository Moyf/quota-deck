'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

async function usable(safeStorage) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return false
  if (process.platform !== 'linux') return true
  return !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
}

function createGlmKeyStore(file, safeStorage) {
  return {
    async read() {
      try {
        const encrypted = await fs.readFile(file)
        if (!encrypted.length) return ''
        if (!(await usable(safeStorage))) throw new Error()
        const { result } = await safeStorage.decryptStringAsync(encrypted)
        return result
      } catch (error) {
        if (error.code === 'ENOENT') return ''
        throw new Error('无法读取本机保存的 GLM API Key，请重新配置')
      }
    },
    async write(key) {
      if (key && !(await usable(safeStorage)))
        throw new Error('系统加密不可用，请通过 GLM_API_KEY 环境变量配置')
      const temp = `${file}.${randomUUID()}.tmp`
      try {
        const data = key ? await safeStorage.encryptStringAsync(key) : Buffer.alloc(0)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(temp, data, { mode: 0o600, flag: 'wx' })
        await fs.rename(temp, file)
      } catch {
        await fs.unlink(temp).catch(() => {})
        throw new Error('无法保存 GLM API Key，请检查用户数据目录的写入权限')
      }
    }
  }
}

module.exports = { createGlmKeyStore }
