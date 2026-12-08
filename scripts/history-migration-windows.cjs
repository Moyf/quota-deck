'use strict'
const { spawn, spawnSync } = require('node:child_process')
const { createInterface } = require('node:readline')
const path = require('node:path')

async function openGuard() {
  if (process.platform !== 'win32') throw new Error('仅支持 Windows 离线迁移')
  const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'history-migration-guard.ps1')], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const lines = createInterface({ input: child.stdout })
  let pending, ended = false
  const fail = () => { ended = true; if (pending) { pending.reject(new Error('停写锁或文件操作失败')); pending = null } }
  child.on('error', fail)
  child.on('exit', fail)
  lines.on('line', line => {
    if (!pending) return
    const p = pending; pending = null
    try { if (JSON.parse(line).ok === true) p.resolve(); else p.reject(new Error('停写锁或文件操作失败')) } catch { p.reject(new Error('停写锁或文件操作失败')) }
  })
  function request(value) {
    if (ended || pending) return Promise.reject(new Error('停写锁不可用'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); fail() }, 30000)
      pending = { resolve: () => { clearTimeout(timer); resolve() }, reject: e => { clearTimeout(timer); reject(e) } }
      child.stdin.write(JSON.stringify(value) + '\n', e => { if (e) fail() })
    })
  }
  return {
    lock: paths => request({ op: 'lock', paths }),
    secure: directory => request({ op: 'secure', directory }),
    secureFile: file => request({ op: 'secure-file', file }),
    replace: (target, candidate, backup) => request({ op: 'replace', target, candidate, backup }),
    async close() { if (!ended) { try { await request({ op: 'quit' }) } catch {} } child.stdin.end() }
  }
}
// Never return process paths or command lines to the caller.
const scanScript = String.raw`
$ErrorActionPreference = 'Stop'
$p = @(Get-CimInstance Win32_Process -ErrorAction Stop)
$own = [Collections.Generic.HashSet[uint32]]::new()
[void]$own.Add([uint32]$env:QUOTA_MIGRATION_OWN_PID)
do { $changed = $false; foreach ($x in $p) { if ($own.Contains([uint32]$x.ParentProcessId) -and $own.Add([uint32]$x.ProcessId)) { $changed = $true } } } while ($changed)
foreach ($x in $p) {
  if ($own.Contains([uint32]$x.ProcessId)) { continue }
  if ($x.Name -ieq 'Quota Deck.exe' -or $x.Name -ieq 'QuotaDeck.exe') { exit 2 }
  if ($x.Name -ieq 'electron.exe') {
    if (!$x.CommandLine -or !$x.ExecutablePath) { exit 2 }
    if (($x.CommandLine + ' ' + $x.ExecutablePath) -match '(?i)quota[ -]?deck') { exit 2 }
  }
}
exit 0`
function checkWriters() {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', scanScript], { encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, QUOTA_MIGRATION_OWN_PID: String(process.pid) } })
  if (result.status !== 0) throw new Error('无法确认已知 Quota Deck 进程停写，请检查进程及自动启动')
}
module.exports = { openGuard, checkWriters }
