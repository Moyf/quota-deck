'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { samplesFrom, buildSeries } = require('../desktop/quota-history.cjs')
const { normalizePreferences, applyPreferencesPatch } = require('../desktop/preferences.cjs')
const { predictedRates, smoothChartPath } = require('../desktop/quota-format.js')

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

test('居中窗口、最新端估算和停用后归零', () => {
  const window = { ...win, resetAt: 180 * minute, periodMs: 180 * minute }
  const samples = Array.from({ length: 25 }, (_, i) => {
    const t = i * 5
    return { ...window, t: t * minute, x: 100 - Math.min(t, 60) / 5, interval: 5 * minute }
  })
  const [trend] = buildSeries(samples, window).rate
  const at = new Map(trend)
  assert.equal(at.get(60 * minute), 6)
  assert.equal(at.get(120 * minute), 0)
  const latestDuringUse = new Map(buildSeries(samples.slice(0, 13), window).rate[0])
  assert.equal(latestDuringUse.get(60 * minute), 12)
})

test('缺口隔开速率计算，半小时后才出现新段', () => {
  const window = { ...win, resetAt: 180 * minute, periodMs: 180 * minute }
  const samples = []
  for (let t = 0; t <= 150; t += 5) {
    if (t > 60 && t < 90) continue
    samples.push({ ...window, t: t * minute, x: 100 - t / 10, interval: 5 * minute })
  }
  const [first, second] = buildSeries(samples, window).rate
  assert.equal(first[0][0], 35 * minute)
  assert.equal(second[0][0], 125 * minute)
  assert.equal(second.at(-1)[1], 6)
})
test('两种图表高度独立保存并拒绝无效值', () => {
  const prefs = applyPreferencesPatch(normalizePreferences(null),{balanceChart:'medium',rateChart:'low'})
  assert.equal(normalizePreferences(prefs).balanceChart,'medium')
  assert.equal(applyPreferencesPatch(prefs,{balanceChart:'off',rateChart:'invalid'}).rateChart,'low')
})

test('预测跨过余额下降的断档，余额回升后重新计算', () => {
  const window = { ...win, resetAt: 72 * 60 * minute, periodMs: 72 * 60 * minute }
  const samples = Array.from({ length: 26 }, (_, h) => ({
    ...window, t: h * 60 * minute, x: 100 - h, interval: 60 * minute
  }))
  assert.equal(buildSeries(samples, window).forecastRate, 1)
  assert.equal(buildSeries(samples.slice(0, 24), window).forecastRate, null)
  assert.equal(buildSeries(samples.filter(p => p.t !== 20 * 60 * minute), window).forecastRate, 1)
  assert.equal(buildSeries(samples.map((p, i) => i >= 20 ? { ...p, x: p.x + 30 } : p), window).forecastRate, null)
  const corrected = [...samples, { ...samples[20], x: 95 }]
  assert.equal(buildSeries(corrected, window).forecastRate, null)
})
test('预测线和推荐线开关独立保存，旧配置默认启用', () => {
  const defaults = normalizePreferences({ balanceChart: 'high' })
  assert.equal(defaults.showForecast, true)
  assert.equal(defaults.showRecommended, true)
  const changed = applyPreferencesPatch(defaults, { showForecast: false })
  assert.equal(normalizePreferences(changed).showForecast, false)
  assert.equal(changed.showRecommended, true)
  assert.equal(applyPreferencesPatch(changed, { showRecommended: false }).showRecommended, false)
})
test('消耗图对数坐标偏好默认关闭并可保存', () => {
  const defaults = normalizePreferences({})
  assert.equal(defaults.rateLogScale, false)
  const enabled = applyPreferencesPatch(defaults, { rateLogScale: true })
  assert.equal(normalizePreferences(enabled).rateLogScale, true)
  assert.equal(applyPreferencesPatch(enabled, { rateLogScale: 'invalid' }).rateLogScale, true)
})
test('傅里叶曲线学习每日高峰，按非整日剩余时间分配额度', () => {
  const hour = 3600000
  const win = { id: 'week', periodMs: 168 * hour, resetAt: 168 * hour }
  let x = 100
  const samples = Array.from({ length: 73 }, (_, h) => {
    if (h) x -= (h - 1) % 24 < 12 ? 0.8 : 0.1
    return { ...win, t: h * hour, x, interval: hour }
  })
  const profile = buildSeries(samples, win, true).rateProfile
  assert.ok(profile)
  const now = 72.25 * hour
  const end = now + 30.5 * hour
  const points = predictedRates(profile, now, end, 17)
  assert.equal(points[0][0], now)
  assert.equal(points.at(-1)[0], end)
  assert.ok(points[24][1] > points[72][1])
  let area = 0
  for (let i = 1; i < points.length; i++) {
    const [t, rate] = points[i]
    const [prevT, prevRate] = points[i - 1]
    assert.ok(rate >= 0)
    area += (rate + prevRate) / 2 * (t - prevT) / hour
  }
  assert.ok(Math.abs(area - 17) < 1e-9)
  assert.deepEqual(predictedRates(profile, end, end, 17), [])
  assert.deepEqual(predictedRates(profile, now, end, 0), [[now,0],[end,0]])
  assert.equal(buildSeries(samples.slice(0, 20), win, true).rateProfile, null)
  assert.deepEqual(predictedRates(null, now, now + 2 * hour, 17), [[now,8.5],[now + 2 * hour,8.5]])
})

test('留出后段验证跨日分量，短历史与纯日周期不引入长周期', () => {
  const hour = 3600000
  const win = { id: 'week', periodMs: 168 * hour, resetAt: 672 * hour }
  function fit(days, period) {
    let x = 100
    const samples = Array.from({ length: days * 24 + 1 }, (_, h) => {
      const daily = 0.03 * Math.cos(2 * Math.PI * (h - 0.5) / 24)
      const slow = period ? 0.06 * Math.sin(2 * Math.PI * (h - 0.5) / period) : 0
      if (h) x -= 0.1 + daily + slow
      return { ...win, t: h * hour, x, interval: hour }
    })
    return buildSeries(samples, win, true).rateProfile.terms.filter(t => t.period > 24)
  }
  assert.deepEqual(fit(2, 48), [])
  assert.deepEqual(fit(28, null), [])
  for (const period of [48, 72, 168])
    assert.deepEqual(fit(28, period).map(t => t.period), [period])
})
