'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const core = require('./history-migration-core.cjs')
const { existingHistoryScope } = require('./history-migration-identity.cjs')
const windows = require('./history-migration-windows.cjs')
const hash = b => createHash('sha256').update(b).digest('hex')
const save = (file, data) => fs.writeFile(file, data, { flag: 'wx', mode: 0o600, flush: true })
async function execute({ mode, source, target, bundle, authFile, keyFile, safeStorage, confirm, openGuard = windows.openGuard, checkWriters = windows.checkWriters }) {
  const inputs = [source, target, authFile, keyFile]
  if (!['merge', 'rollback'].includes(mode) || [...inputs, bundle].some(p => typeof p !== 'string' || !path.isAbsolute(p)) || typeof confirm !== 'function') throw new Error('参数无效')
  const paths = inputs.map(p => path.resolve(p))
  if (new Set(paths.map(p => p.toLowerCase())).size !== paths.length) throw new Error('文件路径必须不同')
  const identity = await Promise.all(paths.map(p => fs.realpath(p)))
  if (new Set(identity.map(p => p.toLowerCase())).size !== paths.length) throw new Error('文件路径必须不同')
  await checkWriters()
  const guard = await openGuard()
  let committed = false
  try {
    await guard.lock(paths)
    await checkWriters()
    const original = await Promise.all(paths.map(core.snapshot))
    const ids = original.map(x => `${x.dev}:${x.ino}`)
    if (new Set(ids).size !== ids.length) throw new Error('文件必须相互独立')
    let report
    if (mode === 'merge') {
      const scope = await existingHistoryScope({ authBytes: original[2].data, keyFile: paths[3], safeStorage })
      report = await core.prepareBundle({ source: paths[0], target: paths[1], bundle, scope, secureBundle: dir => guard.secure(dir) })
    } else {
      report = await core.prepareRollback({ target: paths[1], bundle })
    }
    const manifest = JSON.parse((await core.snapshot(path.join(bundle, 'manifest.json'))).data.toString('utf8'))
    if (mode === 'merge' && (manifest.source !== original[0].digest || manifest.target !== original[1].digest)) throw new Error('历史在准备备份期间发生变化')
    const candidateName = mode === 'merge' ? 'merged.candidate' : 'rollback.candidate'
    const candidate = (await core.snapshot(path.join(bundle, candidateName))).data
    const expected = mode === 'merge' ? manifest.candidate : manifest.target
    if (hash(candidate) !== expected || (await core.snapshot(path.join(bundle, 'target.backup'))).digest !== manifest.target || (await core.snapshot(path.join(bundle, 'source.backup'))).digest !== manifest.source) throw new Error('备份或候选校验失败')
    if (await confirm(report) !== true) throw new Error('用户取消迁移')
    const token = randomUUID(), parent = path.dirname(paths[1])
    const staged = path.join(parent, `.quota-migration-${token}.candidate`)
    const backup = path.join(parent, `.quota-migration-${token}.original`)
    await save(staged, Buffer.alloc(0))
    await guard.secureFile(staged)
    await fs.writeFile(staged, candidate, { flag: 'r+', flush: true })
    await save(path.join(bundle, `operation-${token}.json`), Buffer.from(JSON.stringify({ version: 1, mode, staged: path.basename(staged), backup: path.basename(backup), expected, prior: original[1].digest }, null, 2) + '\n'))
    if ((await core.snapshot(staged)).digest !== expected || !(await Promise.all(paths.map((p, i) => core.same(p, original[i])))).every(Boolean)) throw new Error('文件已变化，拒绝替换')
    await checkWriters()
    await guard.replace(paths[1], staged, backup)
    committed = true
    if ((await core.snapshot(paths[1])).digest !== expected || (await core.snapshot(backup)).digest !== original[1].digest || !(await core.same(paths[0], original[0]))) throw new Error('替换后的校验失败')
    return report
  } catch (e) {
    if (committed) throw new Error('替换后校验失败，保留全部备份并停止操作')
    throw e
  } finally { await guard.close() }
}
module.exports = { execute }
