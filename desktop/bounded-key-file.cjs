'use strict'

const fs = require('node:fs/promises')
const { constants } = require('node:fs')

// 系统加密的短密钥远小于此上限；多读一个字节以识别超限。
const MAX_ENCRYPTED_KEY_BYTES = 64 * 1024

async function readEncryptedKeyFile(file) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK || 0))
  try {
    if (!(await handle.stat()).isFile()) throw new Error('密钥文件无效')
    const buffer = Buffer.allocUnsafe(MAX_ENCRYPTED_KEY_BYTES + 1)
    let used = 0
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used > MAX_ENCRYPTED_KEY_BYTES) throw new Error('密钥文件过大')
    return buffer.subarray(0, used)
  } finally {
    await handle.close()
  }
}

module.exports = { MAX_ENCRYPTED_KEY_BYTES, readEncryptedKeyFile }
