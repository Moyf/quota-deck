'use strict'
// Offline preparation only. This module never replaces the live history files.
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { TextDecoder } = require('node:util')
const MAX = 64 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
const hash = data => createHash('sha256').update(data).digest('hex')
function lines(buffer) {
  const result = []
  let offset = 0
  for (let i = 0; i < buffer.length; i++) if (buffer[i] === 10) { result.push(buffer.subarray(offset, i)); offset = i + 1 }
  if (offset < buffer.length) result.push(buffer.subarray(offset))
  return result
}
function decode(raw) {
  try {
    const value = JSON.parse(decoder.decode(raw))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch { return null }
}
function describe(buffer) {
  const summary = { records: 0, invalid: 0, unscopedCodex: 0, first: null, last: null }
  for (const raw of lines(buffer)) {
    const value = decode(raw)
    if (!value || typeof value.provider !== 'string' || !Number.isSafeInteger(value.timestampMs)) { summary.invalid++; continue }
    summary.records++
    if (value.provider === 'codex' && !Object.hasOwn(value, 'historyScope')) summary.unscopedCodex++
    summary.first = summary.first === null ? value.timestampMs : Math.min(summary.first, value.timestampMs)
    summary.last = summary.last === null ? value.timestampMs : Math.max(summary.last, value.timestampMs)
  }
  return summary
}
function preview(source, target) {
  const timestamps = new Map()
  let possibleConflicts = 0
  for (const data of [target, source]) for (const raw of lines(data)) {
    const record = decode(raw)
    if (!record || typeof record.provider !== 'string' || !Number.isSafeInteger(record.timestampMs)) continue
    const id = JSON.stringify([record.provider, record.timestampMs])
    const content = raw.toString('base64')
    if (!timestamps.has(id)) timestamps.set(id, new Set())
    const values = timestamps.get(id)
    if (values.size && !values.has(content)) possibleConflicts++
    values.add(content)
  }
  return { source: describe(source), target: describe(target), possibleConflicts }
}
function merge(source, target, scope) {
  if (!Buffer.isBuffer(source) || !Buffer.isBuffer(target) || !/^v2:[0-9a-f]{64}$/.test(scope)) throw new Error('需要有效的已确认账号分组')
  const output = [], seen = new Set(), invalidCounts = new Map(), timestamps = new Map()
  let duplicates = 0, conflicts = 0, bound = 0
  for (const [side, data] of [['target', target], ['source', source]]) {
    for (const raw of lines(data)) {
      const parsed = decode(raw)
      if (!parsed || typeof parsed.provider !== 'string' || !Number.isSafeInteger(parsed.timestampMs)) {
        const rawKey = raw.toString('base64')
        if (side === 'target') invalidCounts.set(rawKey, (invalidCounts.get(rawKey) || 0) + 1)
        else if ((invalidCounts.get(rawKey) || 0) > 0) { invalidCounts.set(rawKey, invalidCounts.get(rawKey) - 1); duplicates++; continue }
        output.push(raw)
        continue
      }
      let record = parsed, bytes = raw
      if (side === 'source' && record.provider === 'codex' && !Object.hasOwn(record, 'historyScope')) {
        record = { ...record, historyScope: scope }
        // Insert the scope in the original JSON text: never round or rewrite unknown numbers.
        const text = decoder.decode(raw)
        const closing = text.lastIndexOf('}')
        bytes = Buffer.from(text.slice(0, closing) + ',"historyScope":' + JSON.stringify(scope) + text.slice(closing), 'utf8')
        bound++
      }
      // Deduplicate exact bytes only; retain distinct encodings to avoid data loss.
      const key = bytes.toString('base64')
      if (seen.has(key)) { duplicates++; continue }
      seen.add(key)
      const timeKey = JSON.stringify([record.provider, record.timestampMs, record.historyScope ?? null])
      if (timestamps.has(timeKey)) conflicts++
      timestamps.set(timeKey, true)
      output.push(bytes)
    }
  }
  if (output.reduce((total, raw) => total + raw.length + 1, 0) > MAX) throw new Error('合并结果超出上限')
  const data = Buffer.concat(output.flatMap(raw => [raw, Buffer.from('\n')]))
  return { data, report: { source: describe(source), target: describe(target), merged: describe(data), duplicates, conflicts, bound, outputLines: output.length } }
}
async function snapshot(file) {
  const lst = await fs.lstat(file)
  if (!lst.isFile() || lst.isSymbolicLink() || lst.size > MAX) throw new Error('历史文件无效或超出上限')
  const h = await fs.open(file, 'r')
  try {
    const before = await h.stat()
    if (!before.isFile() || before.size > MAX || before.ino !== lst.ino || before.dev !== lst.dev) throw new Error('历史文件已更改')
    const chunks = []
    let remaining = before.size
    while (remaining > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, remaining))
      const { bytesRead } = await h.read(chunk, 0, chunk.length, null)
      if (!bytesRead) throw new Error('历史文件已更改')
      chunks.push(chunk.subarray(0, bytesRead))
      remaining -= bytesRead
    }
    const data = Buffer.concat(chunks)
    const after = await h.stat()
    if (data.length > MAX || data.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('历史文件已更改')
    return { data, digest: hash(data), size: before.size, ino: before.ino, dev: before.dev, mtime: before.mtimeMs }
  } finally { await h.close() }
}
async function readPair(source, target) {
  if (await fs.realpath(source) === await fs.realpath(target)) throw new Error('源和目标必须不同')
  const left = await snapshot(source), right = await snapshot(target)
  if (left.ino === right.ino && left.dev === right.dev) throw new Error('源和目标必须不同')
  return { left, right }
}
async function same(file, original) {
  const now = await snapshot(file)
  return now.digest === original.digest && now.ino === original.ino && now.dev === original.dev && now.mtime === original.mtime
}
async function save(file, data) { await fs.writeFile(file, data, { flag: 'wx', mode: 0o600, flush: true }) }
async function prepareBundle({ source, target, bundle, scope, secureBundle }) {
  const { left, right } = await readPair(source, target)
  const result = merge(left.data, right.data, scope)
  await fs.mkdir(bundle, { mode: 0o700 })
  if (secureBundle) await secureBundle(bundle)
  const names = ['source.backup', 'target.backup', 'merged.candidate']
  for (const [i, data] of [left.data, right.data, result.data].entries()) {
    const file = path.join(bundle, names[i])
    await save(file, data)
    if ((await snapshot(file)).digest !== hash(data)) throw new Error('备份校验失败')
  }
  if (!(await same(source, left)) || !(await same(target, right))) throw new Error('历史已更改，备份保留但候选结果不可应用')
  const manifest = { version: 1, source: left.digest, target: right.digest, candidate: hash(result.data), report: result.report }
  await save(path.join(bundle, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n'))
  return result.report
}
async function prepareRollback({ target, bundle }) {
  const manifestBytes = (await snapshot(path.join(bundle, 'manifest.json'))).data
  if (manifestBytes.length > 128 * 1024) throw new Error('备份清单无效')
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  if (manifest.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.candidate) || !/^[a-f0-9]{64}$/.test(manifest.target)) throw new Error('备份清单无效')
  const current = await snapshot(target)
  const backup = (await snapshot(path.join(bundle, 'target.backup'))).data
  if (current.digest !== manifest.candidate || hash(backup) !== manifest.target) throw new Error('目标或备份已变化，拒绝准备回滚')
  await save(path.join(bundle, 'rollback-before.backup'), current.data)
  await save(path.join(bundle, 'rollback.candidate'), backup)
  if (!(await same(target, current))) throw new Error('目标已变化，回滚候选不可应用')
  return { current: describe(current.data), restored: describe(backup) }
}
module.exports = { merge, describe, preview, snapshot, readPair, same, prepareBundle, prepareRollback }
