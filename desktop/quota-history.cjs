'use strict'

const fs = require('node:fs')
const { createInterface } = require('node:readline')
const HOUR_MS = 3600000
const WEEK_MS = 168 * HOUR_MS

function samplesFrom(record) {
  if (record?.provider !== 'codex' || !Number.isSafeInteger(record.timestampMs)) return []
  const windows = record.data?.windows
  if (!Array.isArray(windows)) return []
  // 早期历史按五分钟采样，当时尚未保存每条记录的采样间隔。
  const interval = record.sampleIntervalMs ?? 300000
  if (!Number.isFinite(interval) || interval <= 0) return []
  return windows.filter(w => w && typeof w.id === 'string' &&
    Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 &&
    Number.isFinite(w.resetAt) && Number.isFinite(w.periodMs) && w.periodMs > 0
  ).map(w => ({
    id: w.id, resetAt: w.resetAt, periodMs: w.periodMs, label: w.label,
    t: record.timestampMs, x: 100 - w.usedPercent, interval
  }))
}

async function loadSamples(file, since) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const samples = []
  try {
    for await (const line of lines) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (record?.timestampMs >= since) samples.push(...samplesFrom(record))
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  return samples.sort((a, b) => a.t - b.t)
}

// 在连续段内按时间插值，窗口右端使用已知的最新采样。
function hourlyRates(run) {
  const halfHour = HOUR_MS / 2
  if (run.length < 2) return []
  // 两端的查询时间各自递增，沿采样向前移动即可。
  const interpolate = () => {
    let i = 1
    return time => {
      while (i < run.length - 1 && run[i][0] < time) i++
      const [t0, x0] = run[i - 1]
      const [t1, x1] = run[i]
      return x0 + (x1 - x0) * (time - t0) / (t1 - t0)
    }
  }
  const valueFrom = interpolate()
  const valueTo = interpolate()
  const rates = []
  for (const [time] of run) {
    const from = time - halfHour
    if (from < run[0][0]) continue
    const to = Math.min(time + halfHour, run.at(-1)[0])
    rates.push([time, (valueFrom(from) - valueTo(to)) * HOUR_MS / (to - from)])
  }
  // 20 分钟居中时间加权平滑，边缘只使用已有的速率。
  let firstSegment = 1
  return rates.map(([time, value]) => {
    const from = Math.max(time - 10 * 60000, rates[0][0])
    const to = Math.min(time + 10 * 60000, rates.at(-1)[0])
    if (from === to) return [time, value]
    let area = 0
    while (rates[firstSegment][0] <= from) firstSegment++
    for (let i = firstSegment; i < rates.length && rates[i - 1][0] < to; i++) {
      const [t0, v0] = rates[i - 1]
      const [t1, v1] = rates[i]
      const a = Math.max(t0, from)
      const b = Math.min(t1, to)
      const va = v0 + (v1 - v0) * (a - t0) / (t1 - t0)
      const vb = v0 + (v1 - v0) * (b - t0) / (t1 - t0)
      area += (va + vb) * (b - a) / 2
    }
    return [time, area / (to - from)]
  })
}
function forecastRate(run) {
  if (!run || run.length < 2) return null
  const [lastTime, lastBalance] = run.at(-1)
  const from = lastTime - 24 * HOUR_MS
  if (from < run[0][0]) return null
  let i = 1
  while (run[i][0] < from) i++
  const [t0, x0] = run[i - 1]
  const [t1, x1] = run[i]
  const beginning = x0 + (x1 - x0) * (from - t0) / (t1 - t0)
  return Math.max(0, (beginning - lastBalance) / 24)
}
function buildSeries(samples, win) {
  const end = win.resetAt
  const start = end - win.periodMs
  const balance = []
  let previous
  const gaps = []
  const resets = []
  const points = samples.filter(p => p.id === win.id && p.t >= start && p.t <= end)
    .sort((a, b) => a.t - b.t)
  for (const p of points) {
    const dt = previous ? p.t - previous.t : 0
    // 同一周期返回的重置时刻可能相差一秒。按横轴范围选点，按相邻采样判定有效性。
    const valid = dt > 0 && dt <= 1.5 * p.interval && p.x <= previous.x
    if (!valid) {
      balance.push([])
      if (previous && dt > 1.5 * p.interval && p.x <= previous.x) {
        gaps.push([[previous.t, previous.x], [p.t, p.x]])
      } else if (dt > 0 && dt <= 1.5 * p.interval && p.x > previous.x) {
        resets.push({ t: p.t, from: previous.x, to: p.x })
      }
    }
    balance.at(-1).push([p.t, p.x])
    previous = p
  }
  // 余额显示每个实测端点；速率仍只取有有效前驱的点，灰色缺口不参与计算。
  const rate = balance.map(run => hourlyRates(run.slice(1))).filter(run => run.length > 0)
  // 预测使用余额未回升的历史端点，允许采样断档，但不跨越余额回升。
  const forecastRun = []
  for (const [index, point] of points.entries()) {
    // 同一时刻以最后一条为准，再和上一个不同时刻的余额比较。
    if (point.t === points[index + 1]?.t) continue
    const previous = forecastRun.at(-1)
    if (previous && point.x > previous[1]) forecastRun.length = 0
    forecastRun.push([point.t, point.x])
  }
  return { id: win.id, start, end, balance, gaps, resets, rate, forecastRate: forecastRate(forecastRun) }
}

module.exports = { samplesFrom, loadSamples, buildSeries, WEEK_MS }
