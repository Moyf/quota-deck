'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { createGlmKeyStore } = require('./glm-key-store.cjs')
const ID = /^[a-z][a-z0-9-]{0,39}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function identity(config) {
  // Only fields which identify the recipient and credential use; presentation and mapping may change.
  return createHash('sha256').update(JSON.stringify([config.id, config.name, config.request.url, config.auth.env, config.auth.header, config.auth.prefix ?? ''])).digest('hex')
}
function createExtraKeyStore(dir, safeStorage, makeStore = createGlmKeyStore) {
  const queues = new Map()
  const markerPath = id => path.join(dir, `extra-key-binding-${id}.json`)
  function schedule(id, fn) {
    if (!ID.test(id) || ['glm', 'codex', 'constructor'].includes(id)) return Promise.reject(new Error('无效的供应商 ID'))
    const result = (queues.get(id) || Promise.resolve()).catch(() => {}).then(fn)
    const tail = result.catch(() => {})
    queues.set(id, tail)
    void tail.then(() => { if (queues.get(id) === tail) queues.delete(id) })
    return result
  }
  async function marker(id) {
    let handle
    let text
    try {
      handle = await fs.open(markerPath(id), 'r')
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 512) throw new Error('密钥绑定无效')
      const buffer = Buffer.alloc(513)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead > 512) throw new Error('密钥绑定无效')
      text = buffer.subarray(0, bytesRead).toString('utf8')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    finally { await handle?.close() }
    const data = JSON.parse(text)
    if (!data || data.version !== 1 || (data.token !== null && (typeof data.token !== 'string' || !UUID.test(data.token))) || Object.keys(data).some(key => !['version', 'token'].includes(key))) throw new Error('密钥绑定无效')
    return data
  }
  async function setMarker(id, token) {
    await fs.mkdir(dir, { recursive: true })
    const file = markerPath(id)
    const temp = `${file}.${randomUUID()}.tmp`
    await fs.writeFile(temp, JSON.stringify({ version: 1, token }) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    await fs.rename(temp, file)
  }
  const encryptedPath = (id, token) => path.join(dir, `extra-key-v2-${id}-${token}.enc`)
  async function eraseBoundFiles(id) {
    let files
    try { files = await fs.readdir(dir) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    const prefix = `extra-key-v2-${id}-`
    for (const name of files) {
      if (!name.startsWith(prefix) || !name.endsWith('.enc') || !UUID.test(name.slice(prefix.length, -4))) continue
      // Replace the directory entry without following a symlink; preserve unrelated and legacy files.
      const file = path.join(dir, name)
      const temp = `${file}.${randomUUID()}.tmp`
      await fs.writeFile(temp, '', { flag: 'wx', mode: 0o600, flush: true })
      await fs.rename(temp, file)
    }
  }
  async function readBound(config) {
      const current = await marker(config.id)
      if (!current?.token) return ''
      const text = await makeStore(encryptedPath(config.id, current.token), safeStorage).read()
      if (!text) return ''
      let data
      try { data = JSON.parse(text) } catch { throw new Error('密钥绑定无效') }
      if (!data || data.version !== 1 || data.token !== current.token || data.identity !== identity(config) || typeof data.key !== 'string') return ''
      return data.key
  }
  return {
    read(config) { return schedule(config.id, () => readBound(config)) },
    write(config, key) { return schedule(config.id, async () => {
      // Verify an existing marker before replacing it, preserving invalid files for recovery.
      await marker(config.id)
      await setMarker(config.id, null)
      await eraseBoundFiles(config.id)
      if (!key) return
      const token = randomUUID()
      const payload = JSON.stringify({ version: 1, token, identity: identity(config), key })
      await makeStore(encryptedPath(config.id, token), safeStorage).write(payload)
      await setMarker(config.id, token)
    }) },
    reconcile(configs) { return (async () => {
      let entries
      try { entries = await fs.readdir(dir) } catch (error) { if (error.code === 'ENOENT') return; throw error }
      const active = new Map(configs.map(config => [config.id, config]))
      const candidates = new Set(queues.keys())
      for (const name of entries) {
        const match = /^extra-key-binding-([a-z][a-z0-9-]{0,39})\.json$/.exec(name)
        if (match) candidates.add(match[1])
      }
      for (const id of candidates) {
        await schedule(id, async () => {
          const old = await marker(id)
          if (old?.token && (!active.has(id) || !(await readBound(active.get(id))))) await setMarker(id, null)
        })
      }
    })() }
  }
}
module.exports = { createExtraKeyStore }
