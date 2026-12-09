'use strict'

const path = require('node:path')
const { createHash } = require('node:crypto')
const { createGlmKeyStore } = require('./glm-key-store.cjs')
const { requestIdentity } = require('./extra-request-identity.cjs')
const ID = /^[a-z][a-z0-9-]{0,39}$/
const digest = value => createHash('sha256').update(value).digest('hex')

function approvalIdentity(config, credential) {
  return {
    config: requestIdentity(config),
    credential: digest(credential)
  }
}

// Each provider has an independent encrypted record and a serialized write queue.
// Consuming a record clears it before any network request is made.
function createExtraApprovalStore(dir, safeStorage, makeStore = createGlmKeyStore) {
  const tails = new Map()
  const store = id => {
    if (!ID.test(id) || id === 'codex' || id === 'constructor') throw new Error('无效的供应商 ID')
    return makeStore(path.join(dir, `extra-approval-${id}.enc`), safeStorage)
  }
  function enqueue(id, action) {
    const job = (tails.get(id) || Promise.resolve()).catch(() => {}).then(action)
    const tail = job.catch(() => {})
    tails.set(id, tail)
    void tail.then(() => { if (tails.get(id) === tail) tails.delete(id) })
    return job
  }
  function valid(value) {
    return value && value.version === 1 && /^[a-f0-9]{64}$/.test(value.config) &&
      /^[a-f0-9]{64}$/.test(value.credential) && Array.isArray(value.addresses) &&
      value.addresses.length > 0 && value.addresses.length <= 100 &&
      value.addresses.every(address => typeof address === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) &&
      new Set(value.addresses).size === value.addresses.length &&
      value.addresses.every((address, i) => i === 0 || value.addresses[i - 1] < address)
  }
  return {
    read(id) { return enqueue(id, async () => {
      const text = await store(id).read()
      if (!text) return null
      let value
      try { value = JSON.parse(text) } catch { throw new Error('原网络绑定无效') }
      if (!valid(value)) throw new Error('原网络绑定无效')
      return value
    }) },
    consume(id) { return enqueue(id, async () => {
      const target = store(id)
      const text = await target.read()
      if (!text) return null
      // Clear before interpreting or using it, including when the record is malformed.
      await target.write('')
      let value
      try { value = JSON.parse(text) } catch { return null }
      return valid(value) ? value : null
    }) },
    clear(id) { return enqueue(id, () => store(id).write('')) },
    save(id, record, current = () => true) { return enqueue(id, async () => {
      if (!valid(record)) throw new Error('授权记录无效')
      if (!current()) return false
      await store(id).write(JSON.stringify(record))
      if (!current()) { await store(id).write(''); return false }
      return true
    }) },
    async pending() { await Promise.all([...tails.values()]) }
  }
}
module.exports = { approvalIdentity, createExtraApprovalStore }
