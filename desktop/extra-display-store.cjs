'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const KEYS = ['daily', 'balance', 'rate']
const MAX_BYTES = 256 * 1024
const ID = /^[a-z][a-z0-9-]{0,39}$/

function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || Object.keys(value).some(key => !['version', 'providers'].includes(key)) || !value.providers || typeof value.providers !== 'object' || Array.isArray(value.providers)) throw new Error('视图设置格式无效')
  const entries = Object.entries(value.providers)
  if (entries.length > 500) throw new Error('视图设置过多')
  const providers = Object.create(null)
  for (const [id, settings] of entries) {
    if (!ID.test(id) || ['glm', 'codex', 'constructor'].includes(id) || !settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('视图设置格式无效')
    const values = Object.entries(settings)
    if (!values.length || values.some(([key, flag]) => !KEYS.includes(key) || typeof flag !== 'boolean')) throw new Error('视图设置格式无效')
    providers[id] = Object.fromEntries(values)
  }
  return { version: 1, providers }
}
function effectiveDisplay(config, overrides) {
  const result = {}
  for (const key of KEYS) result[key] = overrides?.[config.id]?.[key] ?? config.display?.[key] ?? false
  return result
}
function createExtraDisplayStore(file) {
  let current = { version: 1, providers: Object.create(null) }
  let baseline = null
  let loaded = false
  let tail = Promise.resolve()
  async function read() {
    let handle
    try {
      handle = await fs.open(file, 'r')
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_BYTES) throw new Error('视图设置文件无效')
      const data = Buffer.alloc(MAX_BYTES + 1)
      const { bytesRead } = await handle.read(data, 0, data.length, 0)
      if (bytesRead > MAX_BYTES) throw new Error('视图设置文件过大')
      return data.subarray(0, bytesRead).toString('utf8')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    finally { await handle?.close() }
  }
  async function load() {
    const data = await read()
    const parsed = data === null ? { version: 1, providers: {} } : JSON.parse(data)
    current = validate(parsed)
    baseline = data
    loaded = true
    return structuredClone(current.providers)
  }
  function update(id, key, value) {
    const job = tail.catch(() => {}).then(async () => {
      if (!loaded || !ID.test(id) || ['glm', 'codex', 'constructor'].includes(id) || (key !== null && (!KEYS.includes(key) || typeof value !== 'boolean'))) throw new Error('视图设置不可写')
      const next = structuredClone(current)
      if (key === null) delete next.providers[id]
      else next.providers[id] = { ...next.providers[id], [key]: value }
      validate(next)
      if (await read() !== baseline) throw new Error('视图设置文件已在外部更改，请重启应用后重试')
      const text = JSON.stringify(next, null, 2) + '\n'
      await fs.mkdir(path.dirname(file), { recursive: true })
      const temp = `${file}.${randomUUID()}.tmp`
      await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600, flush: true })
      await fs.rename(temp, file)
      current = next
      baseline = text
      return structuredClone(current.providers)
    })
    tail = job.catch(() => {})
    return job
  }
  return { load, update, pending: () => tail }
}
module.exports = { createExtraDisplayStore, effectiveDisplay }
