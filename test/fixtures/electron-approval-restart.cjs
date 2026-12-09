'use strict'
const path = require('node:path')
const { app, safeStorage } = require('electron')
const { approvalIdentity, createExtraApprovalStore } = require('../../desktop/extra-approval-store.cjs')
const dir = process.env.SYNTHETIC_APPROVAL_DIR
app.setPath('userData', dir)
const store = createExtraApprovalStore(dir, safeStorage)
const config = { id: 'synthetic', request: { url: 'https://example.com/usage' }, auth: { env: 'SYNTHETIC_KEY', header: 'Authorization' } }
const record = { version: 1, ...approvalIdentity(config, 'synthetic-source\0synthetic-key'), addresses: ['8.8.8.8'] }
app.whenReady().then(async () => {
  const phase = process.argv[2]
  if (phase === 'authorize') await store.save('synthetic', record)
  else if (phase === 'fixture-revoked') { if (await store.consume('fixture')) throw new Error('retried revocation survived restart') }
  else if (phase === 'restore') {
    const result = await store.consume('synthetic')
    if (JSON.stringify(result) !== JSON.stringify(record)) throw new Error('restored record mismatch')
    await store.save('synthetic', result)
  } else if (phase === 'revoke') await store.clear('synthetic')
  else if (phase === 'revoked') { if (await store.consume('synthetic')) throw new Error('revoked record survived') }
  else throw new Error('invalid synthetic phase')
  app.exit(0)
}).catch(error => { process.stderr.write(`Synthetic Electron restart failed: ${error.message}\n`); app.exit(1) })
