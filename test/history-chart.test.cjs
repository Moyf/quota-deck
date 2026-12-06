'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { samplesFrom, buildSeries } = require('../desktop/quota-history.cjs')
const { normalizePreferences, applyPreferencesPatch } = require('../desktop/preferences.cjs')
const { smoothChartPath } = require('../desktop/quota-format.js')

test('不等距曲线经过采样点，峰谷不越界，平台保持水平', () => {
  assert.equal(smoothChartPath([]), '')
  assert.equal(smoothChartPath([[1, 2]]), 'M1.000 2.000')
  const points = [[1,2], [2,5], [12,8], [12.1,0], [15,0], [20,4]]
  const parts = smoothChartPath(points).split('C')
  assert.equal(parts.length, points.length)
  assert.equal(parts[0].trim(), 'M1.000 2.000')
  for (let i = 1; i < parts.length; i++) {
    const [cx0, cy0, cx1, cy1, x, y] = parts[i].trim().split(/\s+/).map(Number)
    const [x0, y0] = points[i - 1]
    assert.deepEqual([x, y], points[i])
    assert.ok(x0 <= cx0 && cx0 <= cx1 && cx1 <= x)
    const ys = [y0, cy0, cy1, y]
    assert.deepEqual(ys, [...ys].sort((a,b) => y0 <= y ? a-b : b-a))
  }
})

const minute = 60000
const win = { id: 'primary_window', resetAt: 60 * minute, periodMs: 60 * minute }

test('各个有效段不足一小时，缺测和额度回升后不跨段补足', () => {
  const points = [[0,100], [5,99], [10,98], [17.5,98], [26,97], [30,95], [35,94],
    [40,98], [45,96], [50,96]].map(([t,x]) => ({ ...win, t:t*minute, x, interval:5*minute }))
  const chart = buildSeries(points, win)
  const asMinutes = runs => runs.map(run => run.map(([t,x]) => [t/minute,x]))
  assert.deepEqual(asMinutes(chart.balance), [[[0,100],[5,99],[10,98],[17.5,98]],[[26,97],[30,95],[35,94]],[[40,98],[45,96],[50,96]]])
  assert.deepEqual(chart.resets, [{ t: 40 * minute, from: 94, to: 98 }])
  assert.deepEqual(chart.rate, [])
})

test('旧记录、采样间隔变化、重复时刻与重置窗口', () => {
  const sample = t => ({ provider:'codex', timestampMs:t*minute,
    data:{ windows:[{ ...win, usedPercent:10 }] } })
  const a = samplesFrom(sample(0))[0]
  assert.equal(a.interval,5*minute)
  const b = samplesFrom({ ...sample(12),sampleIntervalMs:10*minute })[0]
  const c = samplesFrom(sample(15))[0]
  assert.deepEqual(buildSeries([a,b,b,c],win).rate,[])
  assert.deepEqual(buildSeries([a,b,c],win).balance,[[[a.t,a.x],[b.t,b.x],[c.t,c.x]]])
  assert.deepEqual(buildSeries([{...a,resetAt:win.resetAt-1000},b],win).balance,[[[a.t,a.x],[b.t,b.x]]])
  assert.deepEqual(buildSeries([{...a,t:-1},b],win).balance,[[[b.t,b.x]]])
  assert.deepEqual(samplesFrom({provider:'glm'}),[])
})

test('缺口只连接实际端点，持平和下降可连，回升留白，单点可作为起点', () => {
  const data = [[3,90],[13,90],[23,85],[33,95],[38,94]]
    .map(([t,x]) => ({ ...win, t:t*minute, x, interval:5*minute }))
  const chart = buildSeries(data,win)
  assert.deepEqual(chart.balance[0],[[3*minute,90]])
  assert.deepEqual(chart.gaps,[
    [[3*minute,90],[13*minute,90]],
    [[13*minute,90],[23*minute,85]]
  ])
  assert.deepEqual(chart.resets, [])
  assert.deepEqual(chart.rate,[])
  assert.deepEqual(buildSeries([],win).gaps,[])
})

test('不等距采样：小时边界插值，趋势按实际覆盖时间加权', () => {
  const window = { ...win, resetAt: 180 * minute, periodMs: 180 * minute }
  const samples = [[0,100],[10,100],[30,90],[55,85],[80,85],[100,84],[125,84],[150,84]]
    .map(([t,x]) => ({ ...window, t: t * minute, x, interval: 30 * minute }))
  const [run] = buildSeries(samples, window).rate
  const at = new Map(run)
  assert.equal(at.has(30 * minute), false)
  assert.equal(at.get(80 * minute), 10)
  assert.equal(at.get(100 * minute), 7)
  assert.equal(at.get(150 * minute), (10 * 5.5 + 25 * 2.5 + 25 * 0.75) / 60)
})

test('断档后五分钟掉一个百分点：满一小时才出值，同时保留有完整数据支持的高用量', () => {
  const window = { ...win, resetAt: 180 * minute, periodMs: 180 * minute }
  const samples = []
  for (let t = 0; t <= 175; t += 5) {
    if (t > 70 && t < 95) continue
    const used = t <= 70 ? t / 5 : 14 + Number(t >= 105)
    samples.push({ ...window, t: t * minute, x: 100 - used, interval: 5 * minute })
  }
  const [first, second] = buildSeries(samples, window).rate
  assert.deepEqual(first[0], [65 * minute, 12])
  assert.deepEqual(second[0], [160 * minute, 1])
  assert.deepEqual(second[1], [165 * minute, 0.5])
})

test('60 分钟平滑窗口只取交叠区间，持续停用后精确归零', () => {
  const window = { ...win, resetAt: 240 * minute, periodMs: 240 * minute }
  const times = [...Array.from({length: 22}, (_, i) => i * 10), 145].sort((a,b) => a-b)
  const samples = times.map(t => ({
    ...window, t: t * minute, x: t < 30 ? 100 : 90, interval: 10 * minute
  }))
  const [trend] = buildSeries(samples, window).rate
  const at = new Map(trend)
  // 145 分钟时左界在 85 分钟：原始速率从 5 线性降到 0，只计入 5 分钟三角形。
  assert.equal(at.get(145 * minute), 12.5 / 60)
  assert.equal(at.get(150 * minute), 0)
  assert.equal(at.get(210 * minute), 0)
})

test('两种图表高度独立保存并拒绝无效值', () => {
  const prefs = applyPreferencesPatch(normalizePreferences(null),{balanceChart:'medium',rateChart:'low'})
  assert.equal(normalizePreferences(prefs).balanceChart,'medium')
  assert.equal(applyPreferencesPatch(prefs,{balanceChart:'off',rateChart:'invalid'}).rateChart,'low')
})
