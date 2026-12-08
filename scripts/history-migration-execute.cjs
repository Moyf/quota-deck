'use strict'
// Run under Electron to use the same OS-backed encryption as the desktop app.
const { app, safeStorage } = require('electron')
const readline = require('node:readline')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execute } = require('./history-migration-executor.cjs')
if (!app || !safeStorage || process.platform !== 'win32') throw new Error('请使用 Windows Electron 运行此工具')
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'quota-migration-electron-')))
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
async function line() {
  const next = await input.next()
  if (next.done || next.value.length > 16384) throw new Error('输入无效')
  return next.value
}
;(async () => {
  await app.whenReady()
  const args = JSON.parse(await line())
  if (args.userConfirmedStopped !== true || args.acceptLegacyOwnership !== true) throw new Error('必须确认已知写入程序停写且旧历史属于当前账号')
  const report = await execute({ ...args, safeStorage, confirm: async summary => {
    process.stdout.write(JSON.stringify({ report: summary, action: '请输入 CONFIRM 执行；其他输入取消' }) + '\n')
    return (await line()) === 'CONFIRM'
  } })
  process.stdout.write(JSON.stringify({ ok: true, report }) + '\n')
})().catch(e => { process.stderr.write('迁移未完成；请检查停写条件和本机备份，勿覆盖任何文件。\n'); process.exitCode = 1 }).finally(() => app.quit())
