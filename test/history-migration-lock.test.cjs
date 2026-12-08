'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

test('Windows 共享锁的真实路径替换边界', { skip: process.platform !== 'win32' }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-history-lock-proof-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const script = String.raw`
$target = Join-Path $env:QUOTA_TEST_LOCK_DIR 'history'
$moved = Join-Path $env:QUOTA_TEST_LOCK_DIR 'moved'
$candidate = Join-Path $env:QUOTA_TEST_LOCK_DIR 'candidate'
$backup = Join-Path $env:QUOTA_TEST_LOCK_DIR 'backup'
[IO.File]::WriteAllText($target, 'old')
[IO.File]::WriteAllText($candidate, 'new')
$share = [IO.FileShare]::Read -bor [IO.FileShare]::Delete
$lock = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
try {
  try { $w = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite); $w.Dispose(); $blocked = $false } catch { $blocked = $true }
  [IO.File]::Move($target, $moved)
  [IO.File]::WriteAllText($target, 'concurrent')
  $bypass = [IO.File]::ReadAllText($target) -eq 'concurrent'
} finally { $lock.Dispose() }
$lock = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try { try { [IO.File]::Replace($candidate, $target, $backup); $cannotReplace = $false } catch { $cannotReplace = $true } }
finally { $lock.Dispose() }
$lock = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
try { try { [IO.File]::Replace($candidate, $target, $backup); $canReplace = $true } catch { $canReplace = $false } }
finally { $lock.Dispose() }
if (!$blocked -or !$bypass -or !$cannotReplace -or !$canReplace) { exit 1 }
`
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, QUOTA_TEST_LOCK_DIR: dir }, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.equal(result.status, 0, 'share lock did not exhibit the expected safety boundary')
})
