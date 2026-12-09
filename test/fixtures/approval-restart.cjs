'use strict'
const fs = require('node:fs/promises')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { approvalIdentity, createExtraApprovalStore } = require('../../desktop/extra-approval-store.cjs')
const { requestJson } = require('../../src/extra-providers.cjs')
const config = { id: 'synthetic', name: 'Synthetic', auth: { env: 'SYNTHETIC_KEY', header: 'Authorization' }, request: { url: 'https://example.com/usage' }, slots: [{ id: 'primary', label: 'Day', used: { path: ['used'], unit: 'percent' } }] }
const identity = approvalIdentity(config, 'synthetic-source\0synthetic-key')
const factory = file => ({ read: async () => { try { return await fs.readFile(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return ''; throw e } }, write: value => fs.writeFile(file, value) })
const store = createExtraApprovalStore(process.env.SYNTHETIC_APPROVAL_DIR, null, factory)
const record = { version: 1, ...identity, addresses: ['8.8.8.8'] }
async function main() {
  const phase = process.argv[2]
  if (phase === 'authorize') return store.save('synthetic', record)
  if (phase === 'clear-fails') {
    const broken = createExtraApprovalStore(process.env.SYNTHETIC_APPROVAL_DIR, null, file => ({ ...factory(file), write: async () => { throw new Error('synthetic write failure') } }))
    try { await broken.clear('synthetic'); throw new Error('clear unexpectedly succeeded') }
    catch (error) { if (error.message !== 'synthetic write failure') throw error }
    return
  }
  if (phase === 'clear-retry') return store.clear('synthetic')
  const saved = await store.consume('synthetic')
  if (phase === 'revoked') { if (saved !== null) throw new Error('consent unexpectedly survived'); return }
  if (!saved || saved.config !== identity.config || saved.credential !== identity.credential) throw new Error('consent missing or changed')
  let requests = 0
  const request = () => {
    requests++
    const req = new EventEmitter()
    req.end = () => queueMicrotask(() => { const res = new PassThrough(); res.statusCode = 200; res.headers = {}; req.callback(res); res.end('{"used":1}') })
    req.destroy = () => {}
    return req
  }
  const transport = (_url, _options, callback) => { const req = request(); req.callback = callback; return req }
  if (phase === 'restore') {
    await requestJson(config, 'synthetic-key', { approvedAddresses: saved.addresses, resolve4: async () => ['8.8.8.8'], request: transport })
    if (requests !== 1) throw new Error('synthetic request missing')
    await store.save('synthetic', saved)
  } else if (phase === 'dns-change') {
    try { await requestJson(config, 'synthetic-key', { approvedAddresses: saved.addresses, resolve4: async () => ['127.0.0.1'], request: transport }); throw new Error('DNS change accepted') }
    catch (error) { if (error.code !== 'EXTRA_DNS_CHANGED') throw error }
    if (requests !== 0) throw new Error('network attempted after DNS change')
  } else throw new Error('unknown phase')
}
main().catch(error => { process.stderr.write(`Synthetic restart phase failed: ${error.message}\n`); process.exitCode = 1 })
