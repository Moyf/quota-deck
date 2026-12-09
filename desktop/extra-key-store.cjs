'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { createGlmKeyStore } = require('./glm-key-store.cjs')
const ID = /^[a-z][a-z0-9-]{0,39}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function legacyIdentity(config) {
  return createHash('sha256').update(JSON.stringify([config.id, config.name, config.request.url, config.auth.env, config.auth.header, config.auth.prefix ?? ''])).digest('hex')
}
function identity(config) {
  return createHash('sha256').update(JSON.stringify([config.id, config.request.url, config.auth.env, config.auth.header, config.auth.prefix ?? ''])).digest('hex')
}
function createExtraKeyStore(dir, safeStorage, makeStore = createGlmKeyStore) {
  const queues = new Map()
  const quarantined = new Set()
  const pendingInvalidations = new Set()
  const unverified = new Set()
  const markerPath = id => path.join(dir, `extra-key-binding-${id}.json`)
  function schedule(id, fn) {
    if (!ID.test(id) || ['glm', 'codex', 'constructor'].includes(id)) return Promise.reject(new Error('无效的供应商 ID'))
    const result = (queues.get(id) || Promise.resolve()).catch(() => {}).then(fn)
    const tail = result.catch(() => {})
    queues.set(id, tail)
    void tail.then(() => { if (queues.get(id) === tail) queues.delete(id) })
    return result
  }
  async function readMarker(id) {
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
    const validToken = value => value === null || (typeof value === 'string' && UUID.test(value))
    const validV1 = data?.version === 1 && validToken(data.token) && Object.keys(data).every(key => ['version', 'token'].includes(key))
    const validV2 = data?.version === 2 && validToken(data.token) && ['staging', 'cleanup', 'blocked'].includes(data.phase) && validToken(data.candidate) && (data.phase !== 'staging' || data.candidate !== null) && (data.phase === 'staging' || data.candidate === null) && (data.phase !== 'staging' || data.candidate !== data.token) && (data.blockedBefore === undefined || (data.phase === 'staging' && data.blockedBefore === true)) && (data.invalidated === undefined || (data.phase !== 'blocked' && data.invalidated === true)) && Object.keys(data).every(key => ['version', 'token', 'phase', 'candidate', 'blockedBefore', 'invalidated'].includes(key))
    if (!validV1 && !validV2) throw new Error('密钥绑定无效')
    return data
  }
  async function marker(id) {
    try { return await readMarker(id) }
    catch {
      const error = new Error('无法读取供应商密钥绑定')
      error.code = 'EXTRA_KEY_MARKER_UNREADABLE'
      throw error
    }
  }
  async function setMarker(id, token, phase, candidate = null, blockedBefore = false, invalidated = false) {
    await fs.mkdir(dir, { recursive: true })
    const file = markerPath(id)
    const temp = `${file}.${randomUUID()}.tmp`
    await fs.writeFile(temp, JSON.stringify(phase ? { version: 2, token, phase, candidate, ...(blockedBefore ? { blockedBefore: true } : {}), ...(invalidated ? { invalidated: true } : {}) } : { version: 1, token }) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    await fs.rename(temp, file)
  }
  const encryptedPath = (id, token) => path.join(dir, `extra-key-v2-${id}-${token}.enc`)
  async function eraseBoundFiles(id, preserve = null, only = null) {
    let files
    try { files = await fs.readdir(dir) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    const prefix = `extra-key-v2-${id}-`
    for (const name of files) {
      if (!name.startsWith(prefix) || !name.endsWith('.enc') || !UUID.test(name.slice(prefix.length, -4))) continue
      const token = name.slice(prefix.length, -4)
      if (token === preserve || (only && token !== only)) continue
      // Replace the directory entry without following a symlink; preserve unrelated and legacy files.
      const file = path.join(dir, name)
      const temp = `${file}.${randomUUID()}.tmp`
      await fs.writeFile(temp, '', { flag: 'wx', mode: 0o600, flush: true })
      await fs.rename(temp, file)
    }
  }
  async function readBound(config, { strictLegacy = false } = {}) {
      const current = await marker(config.id)
      if (!current?.token) return ''
      const text = await makeStore(encryptedPath(config.id, current.token), safeStorage).read()
      if (!text) return ''
      let data
      try { data = JSON.parse(text) } catch { throw new Error('密钥绑定无效') }
      if (!data || data.token !== current.token || typeof data.key !== 'string') return ''
      if (data.version === 1 && data.identity === legacyIdentity(config)) {
        // Upgrade only after the complete legacy identity has matched; the
        // encrypted file is atomically replaced by the underlying key store.
        await makeStore(encryptedPath(config.id, current.token), safeStorage).write(JSON.stringify({ version: 2, token: current.token, identity: identity(config), key: data.key }))
      } else if (data.version === 1 && strictLegacy) {
        const error = new Error('旧版密钥绑定需要原配置才能安全升级')
        error.code = 'LEGACY_BINDING_UNVERIFIED'
        throw error
      } else if (data.version !== 2 || data.identity !== identity(config)) return ''
      return data.key
  }
  async function recover(id, current) {
    if (current?.phase === 'staging') {
      await eraseBoundFiles(id, current.token, current.candidate)
      await setMarker(id, current.invalidated ? null : current.token, !current.invalidated && current.blockedBefore ? 'blocked' : undefined)
    } else if (current?.phase === 'cleanup') {
      await eraseBoundFiles(id, current.token)
      await setMarker(id, current.invalidated ? null : current.token)
    }
  }
  async function invalidate(id, old, block = false) {
    pendingInvalidations.add(id)
    try {
      if (old?.token && old.phase !== 'blocked' && !old.invalidated) {
        if (old.phase) await setMarker(id, old.token, old.phase, old.candidate, old.blockedBefore, true)
        else if (block) await setMarker(id, old.token, 'blocked')
        else await setMarker(id, null)
      }
      pendingInvalidations.delete(id)
    } catch {
      const error = new Error('无法保存来源身份变更，配置未生效，请检查用户数据目录权限')
      error.code = 'EXTRA_KEY_INVALIDATION_FAILED'
      throw error
    }
  }
  return {
    read(config) { return schedule(config.id, async () => {
      const state = await marker(config.id)
      if (pendingInvalidations.has(config.id) || quarantined.has(config.id) || state?.phase === 'blocked' || state?.invalidated) throw new Error('此供应商的密钥绑定不可用，请重新配置')
      return readBound(config)
    }) },
    write(config, key) { return schedule(config.id, async () => {
      if (pendingInvalidations.has(config.id)) throw new Error('密钥绑定撤销尚未保存，请先重试加载配置')
      let current = await marker(config.id)
      await recover(config.id, current)
      current = await marker(config.id)
      const oldToken = current?.token ?? null
      const token = key ? randomUUID() : null
      if (key) {
        await setMarker(config.id, oldToken, 'staging', token, current?.phase === 'blocked')
        try {
          const payload = JSON.stringify({ version: 2, token, identity: identity(config), key })
          await makeStore(encryptedPath(config.id, token), safeStorage).write(payload)
        } catch (error) {
          try { await recover(config.id, await marker(config.id)) } catch {}
          throw error
        }
      }
      // The marker switch is the commit point; previous ciphertext is untouched until then.
      await setMarker(config.id, token, 'cleanup')
      quarantined.delete(config.id)
      try { await recover(config.id, await marker(config.id)) }
      catch { throw new Error('新设置已保存，但旧密钥清理失败；请检查权限后重试') }
    }) },
    reconcile(configs) { return (async () => {
      let entries
      try { entries = await fs.readdir(dir) } catch (error) { if (error.code === 'ENOENT') entries = []; else throw error }
      const active = new Map(configs.map(config => [config.id, config]))
      const candidates = new Set([...queues.keys(), ...pendingInvalidations])
      for (const name of entries) {
        const match = /^extra-key-binding-([a-z][a-z0-9-]{0,39})\.json$/.exec(name)
        if (match) candidates.add(match[1])
      }
      for (const id of candidates) {
        try {
          await schedule(id, async () => {
            try {
              let old = await marker(id)
              if (pendingInvalidations.has(id)) { await invalidate(id, old); old = await marker(id) }
              if (old?.phase === 'blocked') { quarantined.add(id); unverified.delete(id); return }
              // Persist an observed change before recovery: cleanup may fail or be interrupted.
              if (old?.token && !old.invalidated) {
                let matches = false
                try { matches = active.has(id) && Boolean(await readBound(active.get(id), { strictLegacy: true })) }
                catch (error) {
                  if (error.code === 'EXTRA_KEY_MARKER_UNREADABLE') throw error
                  if (error.code === 'LEGACY_BINDING_UNVERIFIED') { quarantined.add(id); unverified.add(id); return }
                  if (old.phase) await invalidate(id, old)
                  throw error
                }
                if (!matches) {
                  await invalidate(id, old)
                  old = await marker(id)
                }
              }
              await recover(id, old)
              quarantined.delete(id)
              unverified.delete(id)
            } catch (error) {
              quarantined.add(id)
              if (error.code === 'EXTRA_KEY_INVALIDATION_FAILED') throw error
              if (error.code === 'EXTRA_KEY_MARKER_UNREADABLE') { pendingInvalidations.add(id); unverified.add(id); return }
              try {
                const old = await marker(id)
                if (old?.token && !old.phase) await invalidate(id, old, true)
              } catch (failure) {
                if (failure.code === 'EXTRA_KEY_INVALIDATION_FAILED') throw failure
                if (failure.code === 'EXTRA_KEY_MARKER_UNREADABLE') { pendingInvalidations.add(id); unverified.add(id) }
              }
            }
          })
        } catch (error) {
          quarantined.add(id)
          if (error.code === 'EXTRA_KEY_INVALIDATION_FAILED') throw error
        }
      }
      return new Set(unverified)
    })() }
  }
}
module.exports = { createExtraKeyStore }
