'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

test('已有快照时仍显示真实失败原因和旧数据时间', () => {
  const source = fs.readFileSync(path.join(__dirname, '../desktop/renderer.js'), 'utf8')
  const start = source.indexOf('function providerNote(')
  const end = source.indexOf('\nconst expandedExtras', start)
  assert.ok(start >= 0 && end > start)
  const context = { format: { formatClock: () => '12:34' } }
  vm.runInNewContext(source.slice(start, end), context)
  const note = context.providerNote({ data: {}, dataAt: 123, error: '请求失败（HTTP 401）' })
  assert.equal(note.kind, 'stale')
  assert.match(note.text, /HTTP 401/)
  assert.match(note.text, /12:34/)
})
