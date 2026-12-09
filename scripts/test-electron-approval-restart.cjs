'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const electron = require('electron')
const script = path.join(__dirname, '..', 'test', 'fixtures', 'electron-approval-restart.cjs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-electron-approval-restart-'))
const env = { ...process.env, SYNTHETIC_APPROVAL_DIR: dir }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_NO_ATTACH_CONSOLE
for (const phase of ['authorize', 'restore', 'revoke', 'revoked']) {
  const result = spawnSync(electron, [script, phase], { env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
  if (result.status !== 0) throw new Error(`Synthetic Electron ${phase} failed: ${result.stderr}`)
}
console.log('Synthetic Electron approval restart and revocation passed')
