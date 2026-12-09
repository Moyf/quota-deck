'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { requestIdentity } = require('./extra-request-identity.cjs')

// This record contains only a request-identity hash and DNS addresses, never a
// credential. Keep it when a provider disappears so reusing its ID is checked.
function createExtraNetworkGuard(dir) {
  const queues = new Map()
  function schedule(id, operation) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(id) || id === 'codex' || id === 'constructor') throw new Error('无效的供应商 ID')
    const job = (queues.get(id) || Promise.resolve()).catch(() => {}).then(operation)
    const tail = job.catch(() => {})
    queues.set(id, tail)
    void tail.then(() => { if (queues.get(id) === tail) queues.delete(id) })
    return job
  }
  const filename = id => path.join(dir, `extra-network-binding-${id}.json`)
  async function read(id) {
    let handle
    try {
      handle = await fs.open(filename(id), 'r')
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 8192) throw new Error()
      const bytes = Buffer.alloc(8193)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      if (bytesRead > 8192) throw new Error()
      const value = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'))
      if (value.version === 1 && value.reset === true && /^[0-9a-f]{64}$/.test(value.config) && Object.keys(value).length === 3) return value
      if (value.version !== 1 || !/^[0-9a-f]{64}$/.test(value.config) || !Array.isArray(value.addresses) ||
          !value.addresses.length || value.addresses.length > 100 || value.addresses.some(a => typeof a !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(a)) ||
          value.addresses.some((a, i) => i > 0 && value.addresses[i - 1] >= a)) throw new Error()
      return value
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new Error('无法读取网络绑定，请检查用户数据目录')
    } finally { await handle?.close() }
  }
  async function write(id, value) {
    await fs.mkdir(dir, { recursive: true })
    const target = filename(id)
    const temp = `${target}.${randomUUID()}.tmp`
    await fs.writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    await fs.rename(temp, target)
  }
  return {
    check(id, config, addresses, current, legacy) { return schedule(id, async () => {
      if (!current()) return false
      let record = await read(id)
      const reset = record?.reset === true
      const identity = requestIdentity(config)
      if (reset && record.config !== identity) throw new Error('请求目标或认证方式已变化，请检查后选择测试连接')
      if (reset) record = null
      let imported = false
      if (!record && !reset && legacy) { record = await legacy(); imported = Boolean(record) }
      if (!current()) return false
      if (record && record.config !== identity) throw new Error('请求目标或认证方式已变化，请检查后选择测试连接')
      if (record && (record.addresses.length !== addresses.length || record.addresses.some((a, i) => a !== addresses[i])))
        throw new Error('域名解析地址已变化，请检查后选择测试连接')
      if (!record || imported) await write(id, { version: 1, config: identity, addresses })
      return current()
    }) },
    rebind(id, config, addresses, current = () => true) { return schedule(id, async () => {
      if (!current()) return false
      await write(id, { version: 1, config: requestIdentity(config), addresses })
      return current()
    }) },
    pending() { return Promise.all([...queues.values()]) }
  }
}
module.exports = { createExtraNetworkGuard }
