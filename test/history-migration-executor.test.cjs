'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execute } = require('../scripts/history-migration-executor.cjs')
const { openGuard } = require('../scripts/history-migration-windows.cjs')
const jwt = c => 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify(c)).toString('base64url') + '.signature'
const storage = { isAsyncEncryptionAvailable: async () => true, decryptStringAsync: async b => ({ result: b.toString() }) }
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-migration-fixture-'))
  const source = path.join(dir, 'source'), target = path.join(dir, 'target'), authFile = path.join(dir, 'auth'), keyFile = path.join(dir, 'key'), bundle = path.join(dir, 'bundle')
  const beforeSource = Buffer.from('{"provider":"codex","timestampMs":1,"value":10}\n')
  const beforeTarget = Buffer.from('{"provider":"codex","timestampMs":2,"value":20}\n')
  const auth = { tokens: { account_id: 'workspace', access_token: 'fictional', id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace', chatgpt_user_id: 'member' } }) } }
  await Promise.all([fs.writeFile(source, beforeSource), fs.writeFile(target, beforeTarget), fs.writeFile(authFile, JSON.stringify(auth)), fs.writeFile(keyFile, 'a'.repeat(64))])
  return { dir, source, target, authFile, keyFile, bundle, beforeSource, beforeTarget, safeStorage: storage, checkWriters: () => {}, confirm: () => true }
}
const win = { skip: process.platform !== 'win32' }
test('离线合并和回滚保留源文件、备份及原子替换前内容', win, async () => {
  const x = await fixture()
  const result = await execute({ ...x, mode: 'merge' })
  assert.equal(result.bound, 1)
  assert.deepEqual(await fs.readFile(x.source), x.beforeSource)
  assert.deepEqual(await fs.readFile(path.join(x.bundle, 'target.backup')), x.beforeTarget)
  const merged = await fs.readFile(x.target)
  assert.notDeepEqual(merged, x.beforeTarget)
  assert.match(merged.toString(), /historyScope/)
  await execute({ ...x, mode: 'rollback' })
  assert.deepEqual(await fs.readFile(x.target), x.beforeTarget)
  assert.deepEqual(await fs.readFile(path.join(x.bundle, 'rollback-before.backup')), merged)
  const files = await fs.readdir(x.dir)
  assert.equal(files.filter(s => s.endsWith('.original')).length, 2)
})
test('确认期间普通并发追加被阻止，取消不会替换', win, async () => {
  const x = await fixture()
  await assert.rejects(execute({ ...x, mode: 'merge', confirm: async () => {
    await assert.rejects(fs.appendFile(x.target, 'other'))
    await assert.rejects(fs.appendFile(x.source, 'other'))
    return false
  } }), /取消/)
  assert.deepEqual(await fs.readFile(x.target), x.beforeTarget)
  assert.deepEqual(await fs.readFile(path.join(x.bundle, 'target.backup')), x.beforeTarget)
})
test('既有写句柄、进程复检失败和替换失败均保留目标', win, async () => {
  const x = await fixture()
  const writer = await fs.open(x.target, 'r+')
  try { await assert.rejects(execute({ ...x, mode: 'merge' }), /停写锁/) } finally { await writer.close() }
  let calls = 0
  await assert.rejects(execute({ ...x, mode: 'merge', checkWriters: () => { if (++calls === 3) throw new Error('发现运行中的进程') } }), /运行中/)
  assert.deepEqual(await fs.readFile(x.target), x.beforeTarget)
  const y = await fixture()
  await assert.rejects(execute({ ...y, mode: 'merge', openGuard: async () => { const g = await openGuard(); return { ...g, replace: async () => { throw new Error('模拟磁盘故障') } } } }), /磁盘故障/)
  assert.deepEqual(await fs.readFile(y.target), y.beforeTarget)
  assert.deepEqual(await fs.readFile(path.join(y.bundle, 'target.backup')), y.beforeTarget)
})
test('外部改名替换在最终复核时发现，回滚遇到新历史则拒绝', win, async () => {
  const x = await fixture()
  await assert.rejects(execute({ ...x, mode: 'merge', confirm: async () => {
    await fs.rename(x.source, path.join(x.dir, 'moved-source'))
    await fs.writeFile(x.source, 'changed\n')
    return true
  } }), /变化/)
  assert.deepEqual(await fs.readFile(x.target), x.beforeTarget)
  const y = await fixture()
  await execute({ ...y, mode: 'merge' })
  await fs.appendFile(y.target, '{"provider":"codex","timestampMs":3}\n')
  const updated = await fs.readFile(y.target)
  await assert.rejects(execute({ ...y, mode: 'rollback' }), /变化/)
  assert.deepEqual(await fs.readFile(y.target), updated)
})
test('身份不可解密或备份权限失败时拒绝且不修改历史', win, async () => {
  const x = await fixture()
  await assert.rejects(execute({ ...x, mode: 'merge', safeStorage: { isAsyncEncryptionAvailable: async () => false } }), /分组密钥/)
  await assert.rejects(fs.stat(x.bundle), { code: 'ENOENT' })
  const y = await fixture()
  await assert.rejects(execute({ ...y, mode: 'merge', openGuard: async () => { const g = await openGuard(); return { ...g, secure: async () => { throw new Error('模拟权限故障') } } } }), /权限故障/)
  assert.deepEqual(await fs.readdir(y.bundle), [])
  assert.deepEqual(await fs.readFile(y.target), y.beforeTarget)
})
test('确认期间身份文件被替换时停止并保留备份', win, async () => {
  const x = await fixture()
  await assert.rejects(execute({ ...x, mode: 'merge', confirm: async () => {
    await fs.rename(x.keyFile, path.join(x.dir, 'original-key'))
    await fs.writeFile(x.keyFile, 'b'.repeat(64))
    return true
  } }), /变化/)
  assert.deepEqual(await fs.readFile(x.target), x.beforeTarget)
  assert.deepEqual(await fs.readFile(path.join(x.bundle, 'target.backup')), x.beforeTarget)
})
