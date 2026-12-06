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

// 连续有效段内，以每个采样时刻为终点回看一小时。左边界落在两点之间时按时间插值。
function hourlyRates(run) {
  const rates = []
  let left = 0
  for (let i = 1; i < run.length; i++) {
    const [time, remaining] = run[i]
    const from = time - HOUR_MS
    if (from < run[0][0]) continue
    while (left + 1 < i && run[left + 1][0] <= from) left++
    const [t0, x0] = run[left]
    const [t1, x1] = run[left + 1]
    const startRemaining = x0 + (x1 - x0) * ((from - t0) / (t1 - t0))
    rates.push([time, startRemaining - remaining])
  }
  return smoothRateTrend(rates)
}

// 对小时速率按经过时间取均值，避免短间隔和手动刷新获得额外权重。
// 梯形累计面积配合移动左端点；一小时边界上的半段也按实际时长计入。
function smoothRateTrend(rates) {
  if (rates.length < 2) return rates
  const trend = [rates[0]]
  const integral = [0]
  let left = 0
  for (let i = 1; i < rates.length; i++) {
    const [t, v] = rates[i]
    const [prevT, prevV] = rates[i - 1]
    integral.push(integral[i - 1] + (prevV + v) * (t - prevT) / 2)
    const from = Math.max(t - HOUR_MS, rates[0][0])
    while (rates[left + 1][0] <= from) left++
    const [t0, v0] = rates[left]
    const [t1, v1] = rates[left + 1]
    const cut = from - t0
    const atCut = v0 + (v1 - v0) * cut / (t1 - t0)
    const areaBefore = integral[left] + (v0 + atCut) * cut / 2
    trend.push([t, Math.max(0, (integral[i] - areaBefore) / (t - from))])
  }
  return trend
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
  return { id: win.id, start, end, balance, gaps, resets, rate }
}

module.exports = { samplesFrom, loadSamples, buildSeries, WEEK_MS }
