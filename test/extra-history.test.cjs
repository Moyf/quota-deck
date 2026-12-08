'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createExtraHistory } = require('../desktop/extra-history.cjs')

test('额外供应商图表只使用对应来源和当前有效窗口的内存采样', () => {
  const history = createExtraHistory()
  const now = 1900000000000
  const week = 7 * 86400000
  const win = { id: 'weekly', usedPercent: 20, periodMs: week, resetAt: now + 86400000 }
  history.add('one', [win], now, 300000)
  history.add('one', [{ ...win, usedPercent: 25 }], now + 300000, 300000)
  history.add('two', [{ ...win, usedPercent: 90 }], now, 300000)
  assert.deepEqual(history.series('one', win).balance.flat().map(point => point[1]), [80, 75])
  assert.deepEqual(history.series('two', win).balance.flat().map(point => point[1]), [10])
  assert.equal(history.series('one', { ...win, periodMs: null }), null)
  assert.equal(history.series('one', { ...win, periodMs: week + 1 }), null)
  history.add('one', [{ ...win, resetAt: now - week }], now, 300000)
  assert.equal(history.series('one', win).balance.flat().length, 2)
  history.clear('one')
  assert.deepEqual(history.series('one', win).balance, [])
  assert.equal(history.series('two', win).balance.flat().length, 1)
})
