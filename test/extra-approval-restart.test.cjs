'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

test('独立进程重启后恢复授权，DNS 变化后不联网且再次重启不恢复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-approval-restart-'))
  const script = path.join(__dirname, 'fixtures', 'approval-restart.cjs')
  for (const phase of ['authorize', 'restore', 'dns-change', 'revoked']) {
    const result = spawnSync(process.execPath, [script, phase], { env: { ...process.env, SYNTHETIC_APPROVAL_DIR: dir }, encoding: 'utf8' })
    assert.equal(result.status, 0, `${phase}: ${result.stderr}`)
  }
})

test('撤销写入失败必须报告，修复权限并重试后重启不恢复授权', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-approval-revoke-'))
  const script = path.join(__dirname, 'fixtures', 'approval-restart.cjs')
  for (const phase of ['authorize', 'clear-fails', 'clear-retry', 'revoked']) {
    const result = spawnSync(process.execPath, [script, phase], { env: { ...process.env, SYNTHETIC_APPROVAL_DIR: dir }, encoding: 'utf8' })
    assert.equal(result.status, 0, `${phase}: ${result.stderr}`)
  }
})
