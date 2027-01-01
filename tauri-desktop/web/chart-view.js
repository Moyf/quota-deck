'use strict'

// The Rust snapshot is immutable. All geometry below belongs to the display.
window.quotaCharts = (() => {
  const hour = 3600000, week = 168 * hour
  const scales = new Map()
  const format = window.QuotaFormat

  // "untilExpiry" remains the saved preference for the shortened week.
  function weekCutoff(win, options, now, earlyAt) {
    if (!options.codex || win.periodMs !== week || options.series?.lastWeek ||
        !(now >= win.resetAt - week && now < win.resetAt)) return null
    const expiry = options.credits > 0
      ? format.inPeriodResets(options.creditExpiries, win.resetAt, week, now)[0]?.at
      : null
    const early = Number.isSafeInteger(earlyAt) && now < earlyAt && earlyAt < win.resetAt
    return early ? Math.min(earlyAt, expiry ?? win.resetAt) : expiry ?? null
  }

  function clipGuide(points, end) {
    const index = points.findIndex(p => p[0] > end)
    if (index < 0) return points
    if (index === 0) return []
    const shown = points.slice(0, index)
    const [a, y] = shown.at(-1), [b, z] = points[index]
    if (a < end) shown.push([end, y + (z - y) * (end - a) / (b - a)])
    return shown
  }

  // Use the same interpolation for the current recommendation and the hover readout.
  function rateAt(points, time) {
    if (time <= points[0][0]) return points[0][1]
    const right = points.findIndex(p => p[0] > time)
    if (right < 0) return points.at(-1)[1]
    const [a,x] = points[right-1], [b,y] = points[right]
    return x + (y-x) * (time-a) / (b-a)
  }

  function meanRate(points) {
    if (points.length < 2) return null
    const duration = points.at(-1)[0] - points[0][0]
    if (duration <= 0) return null
    let area = 0
    for (let i = 1; i < points.length; i++) {
      const [a,x] = points[i-1], [b,y] = points[i]
      area += (b-a) * (x+y) / 2
    }
    return area / duration
  }

  function until(series, end, cutoffLabel = '券到期') {
    if (!series || !end || series.lastWeek || end >= series.end || end <= series.start) return series
    const visible = { ...series, naturalEnd:series.end, end, cutoffLabel, daily:[], guide:clipGuide(series.guide, end) }
    // A shorter view cannot reuse a whole-window mean. Keep a matching
    // recommendation or a forecast that already ended inside this view.
    const b = series.budget
    const endsInside = b?.depletionAt != null && b.depletionAt <= end
    if (b && !(b.adviceActive ? b.targetAt === end : endsInside)) {
      visible.budget = null
      if (!b.adviceActive) visible.clippedMean = meanRate(visible.guide)
    }
    const f = series.projection
    if (f && f.end > end) {
      visible.projection = { ...f, end, depleted:false,
        remaining:Math.min(100, f.remaining + (f.end - end) * series.forecastRate / hour) }
    }
    return visible
  }

  function axis(series, peak) {
    const key = JSON.stringify([series.owner,series.id,series.start,series.end])
    const old = scales.get(key)
    if (old >= peak && peak >= old * 0.6) return old
    const unit = 10 ** Math.floor(Math.log10(Math.max(1,peak)))
    const next = [1,1.5,2,3,4,5,6,8,10].map(n=>Math.ceil(n*unit)).find(n=>n>=peak) ?? Math.ceil(peak)
    if (scales.size >= 128 && !scales.has(key)) scales.delete(scales.keys().next().value)
    scales.set(key, next)
    return next
  }

  function ticks(end, period, short) {
    if (!short || period > 36 * hour) {
      // Custom cycles can span 366 days plus partial days at both ends.
      const days = format.daySegments(end, period, 368)
      if (period > 10 * format.DAY_MS) {
        for (const day of days) day.label = day.label.slice(-2)
      }
      return days
    }
    const step = [5,10,15,30,60,120,180,240,360].map(n=>n*60000).find(n=>n*8>=period)
    const result = []
    for (let at = end - period; at < end;) {
      // Advance in real time, preserving two distinct repeated local hours at DST fall-back.
      const local = at - new Date(at).getTimezoneOffset() * 60000
      const next = Math.min(end, at + step - local % step)
      result.push({start:at, end:next, label:format.formatClock(at), clock:true})
      at = next
    }
    return result
  }

  // Use the bar's actual time segments, including partial days and clock ticks.
  function syncDividers(parent, segments, svgEl) {
    const plots = parent.querySelectorAll('.chart-plot > svg')
    if (!plots.length) return
    let d = ''
    if (segments.length > 1) {
      const start = segments[0].start
      const duration = segments.at(-1).end - start
      d = segments.slice(1).map(seg => 'M' + (seg.start - start) / duration * 1000 + ' 0V100').join(' ')
    }
    for (const svg of plots) {
      const grid = svg.querySelector('.chart-dividers')
      if (!d) grid?.remove()
      else if (!grid) svg.prepend(svgEl('path','chart-dividers',{
        d, 'vector-effect':'non-scaling-stroke', 'aria-hidden':'true'
      }))
      else if (grid.getAttribute('d') !== d) grid.setAttribute('d',d)
    }
  }

  // Clock labels mark boundaries, including both ends of the visible window.
  function clockLabels(row, segments, now) {
    if (!row.classList.contains('clock-ticks')) {
      row.classList.add('clock-ticks')
      new ResizeObserver(() => fitClockLabels(row)).observe(row)
    }
    const start = segments[0].start, end = segments.at(-1).end
    const ticks = [...segments, {start:end, label:format.formatClock(end)}]
    row.replaceChildren(...ticks.map(tick => {
      const label = document.createElement('span')
      label.className = 'clock-tick'
      label.textContent = tick.label
      label.style.left = (tick.start - start) / (end - start) * 100 + '%'
      if (now >= tick.start && now < tick.end) label.classList.add('is-today')
      return label
    }))
    fitClockLabels(row)
  }

  function fitClockLabels(row) {
    const width = row.getBoundingClientRect().width
    if (!width) return
    const labels = Array.from(row.children)
    const sizes = labels.map(label => label.getBoundingClientRect().width)
    const active = labels.findIndex(label => label.classList.contains('is-today'))
    // Keep the current tick, then the endpoints. Never move a neighbor off its tick to fit.
    const occupied = []
    for (const i of new Set([active, 0, labels.length - 1, ...labels.keys()])) {
      if (i < 0) continue
      const label = labels[i], size = sizes[i]
      const x = parseFloat(label.style.left) * width / 100
      const left = Math.max(0, Math.min(width - size, x - size / 2))
      const right = left + size
      const visible = occupied.every(box => left >= box.right + 4 || right <= box.left - 4)
      label.style.transform = 'translateX(' + (left - x) + 'px)'
      label.style.visibility = visible ? '' : 'hidden'
      if (visible) occupied.push({left, right})
    }
  }

  const en = /^en/i.test(window.document?.documentElement?.lang)
  // Keep every midnight divider. Thin only the labels, anchored on today.
  function fitDates(row, labelWidth = 1.5) {
    if (!row.classList.contains('compact-dates')) {
      row.classList.add('compact-dates')
      new ResizeObserver(() => fitDates(row, labelWidth)).observe(row)
    }
    const bounds = row.getBoundingClientRect()
    if (!bounds.width || !row.children.length) return
    const days = Array.from(row.children)
    const anchor = Math.max(0, days.findIndex(day => day.classList.contains('is-today')))
    const spacing = labelWidth * parseFloat(getComputedStyle(row).fontSize)
    const centers = days.map(day => {
      const {left, width} = day.getBoundingClientRect()
      // The first and last day can be only a few minutes wide.
      return Math.min(bounds.right - spacing/2, Math.max(bounds.left + spacing/2, left + width/2))
    })
    days[anchor].style.visibility = ''
    for (const step of [-1, 1]) {
      let last = centers[anchor]
      for (let i = anchor + step; i >= 0 && i < days.length; i += step) {
        const fits = Math.abs(centers[i] - last) >= spacing
        days[i].style.visibility = fits ? '' : 'hidden'
        if (fits) last = centers[i]
      }
    }
  }

  function weekNav(win, options, depth, preview = false) {
    const series = options.series
    const weekly = options.codex && win.periodMs === week && Number.isFinite(win.resetAt)
    if (!weekly && !options.historyOnly && !(series?.lastWeek && Number.isInteger(series.weekOffset))) return null
    const offset = preview && weekly ? -1 : series?.weekOffset ?? 0
    const nav = document.createElement('span')
    nav.className = 'week-nav window-label'
    nav.setAttribute('role', 'group')
    nav.setAttribute('aria-label', en ? 'Navigate weeks' : '切换额度周次')
    function arrow(delta, label, disabled) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = delta > 0 ? 'week-older' : 'week-newer'
      button.disabled = disabled
      button.setAttribute('aria-label', label)
      if (!disabled) button.dataset.tooltip = label
      button.addEventListener('click', () => window.quotaDeck.stepWeek(delta))
      return button
    }
    const names = en ? ['Next week','This week','Last week'] : ['下周','本周','上周']
    let label = names[offset + 1] ?? offset + (en ? 'w ago' : ' 周前')
    if (!weekly) {
      const date = offset && format.formatMonthDay(series.start)
      label = en ? (date ? 'From ' + date : 'Latest week') : (date ? date + ' 起' : '最近记录周')
    }
    nav.append(
      arrow(1, en ? 'Previous week' : offset === -1 ? '返回本周' : '查看前一周', offset >= depth),
      label,
      arrow(-1, en ? 'Next week' : !weekly ? '查看后一周' : offset === 1 ? '返回本周' : offset === 0 ? '查看下周' : '查看后一周',
        offset === -1 || (!weekly && offset === 0))
    )
    return nav
  }

  function switcher(selected) {
    const group = document.createElement('div')
    group.className = 'week-switch'
    group.setAttribute('role','group')
    group.setAttribute('aria-label',en ? 'Week view endpoint' : '周视图终点')
    for (const [key, label] of [['week',en ? 'Full week' : '整周'],['untilExpiry',en ? 'Before reset' : '重置前']]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.setAttribute('aria-pressed', String(selected === key))
      button.addEventListener('click', () => {
        if (selected === key) return
        window.quotaDeck.weeklyView(key)
        if (button.matches(':focus-visible')) document.querySelector('.week-switch [aria-pressed=true]')?.focus()
      })
      group.append(button)
    }
    return group
  }

  function guidance(budget) {
    if (!budget) return ''
    if (budget.adviceActive) return '建议在 ' + format.formatDateTime(budget.targetAt) + ' 前用完'
    if (budget.depletionAt != null && budget.depletionAt < budget.targetAt) return '预计 ' + format.formatDateTime(budget.depletionAt) + ' 耗尽'
    return budget.nearLimit ? '预计接近截止时用完' : ''
  }

  function paceItem(text, withUnit = false) {
    const item = document.createElement('span')
    item.textContent = text
    if (withUnit) {
      const unit = document.createElement('span')
      unit.className = 'pace-unit'
      unit.textContent = ' % / h'
      item.append(unit)
    }
    return item
  }

  function pace(caption, series, now, freshness, points = series.guide) {
    const latest = series.rate.at(-1)?.at(-1)
    const live = latest && now >= latest[0] && now - latest[0] <= freshness
    const recommended = series.guideMode === 'flat' || series.guideMode === 'advanced'
    const b = series.budget
    const average = series.guideMode === 'mean'
    let rate
    if (points?.length >= 2) {
      rate = recommended ? rateAt(points, now) : average ? series.forecastRate : b?.meanPerHour ?? series.clippedMean
    }
    const hasReference = Number.isFinite(rate)
    const title = caption.firstElementChild
    title.className = 'actual-pace'
    const actual = live ? '实测 ' + latest[1].toFixed(1) : '实测 —'
    title.replaceChildren(paceItem(actual, live && !hasReference))
    if (!hasReference) return
    function append(text, withUnit = false) {
      const target = paceItem(text, withUnit)
      target.className = 'target-pace'
      title.append(target)
    }
    append((recommended ? '推荐 ' : '预测 ') + rate.toFixed(1), true)
    if (recommended) return
    const hint = average
      ? guidance({depletionAt:series.projection?.depleted ? series.projection.end : null, targetAt:series.end})
      : guidance(b)
    if (hint && (!b?.adviceActive || !series.cutoffLabel)) append(hint)
  }

  function origin(series, svg, make, px, py, first) {
    const [t,v] = first
    const [x] = series.backfill
    const start = series.start + x * ((series.naturalEnd ?? series.end) - series.start)
    const left = Math.min(px(t), Math.max(0, px(start)))
    const top = py(100), bottom = py(0)
    const stroke = { 'vector-effect':'non-scaling-stroke' }
    const initial = 'M0 ' + bottom + ' V' + top + ' H' + left
    const estimate = 'M' + left + ' ' + top + ' L' + px(t) + ' ' + py(v)
    svg.append(make('path','chart-area',{d:initial+' V'+bottom+' Z'}),
      make('path','chart-start',{...stroke,d:initial,fill:'none'}),
      make('path','chart-gap-area',{d:estimate+' V'+bottom+' H'+left+' Z'}),
      make('path','chart-gap-line chart-backfill',{...stroke,d:estimate}))
  }

  const animations = new WeakMap()
  function settle(card, top) {
    animations.get(card)?.cancel()
    const dy = top - card.getBoundingClientRect().top
    if (Math.abs(dy) < 1 || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    animations.set(card,card.animate([{transform:'translateY('+dy+'px)'},{transform:'translateY(0)'}],
      {duration:180,easing:'cubic-bezier(.22,.75,.25,1)'}))
  }
  function progressTooltip(elapsed, used) {
    if (!Number.isFinite(elapsed) || !Number.isFinite(used)) return ''
    const time = Math.round(elapsed)
    const actual = Math.round(used)
    const delta = actual - time
    const pace = delta === 0 ? '与时间进度持平' :
      (delta > 0 ? '领先 ' : '落后 ') + Math.abs(delta) + '%'
    return '时间进度 ' + time + '%（' + pace + '）'
  }

  function dayHoverRect(x, right, top) {
    // Include the top stroke without widening the date interval.
    const y = Math.max(0, top - 2)
    return { x, y, width: Math.max(0, right - x), height: 97 - y }
  }

  function pairBoundaries(plot, events) {
    // Only consecutive events can describe the same recovery. Measure in the
    // plot's CSS pixels, so the 12px hit boxes scale with the plot under zoom.
    events.sort((a,b) => a.t - b.t || Number(a.type === 'start') - Number(b.type === 'start'))
    const pairs = []
    for (let i = 1; i < events.length; i++) {
      const reset = events[i-1], start = events[i]
      if (reset.type === 'reset' && start.type === 'start') pairs.push({reset, start, single:reset.marker.dataset.tooltip})
    }
    if (!pairs.length) return
    const observer = new ResizeObserver(([{contentRect:{width,height}}]) => {
      for (const {reset,start,single} of pairs) {
        const marker = reset.marker
        const close = Math.abs(reset.x - start.x) * width / 1000 < 12 &&
          Math.abs(reset.y) * height / 100 < 10
        if (Boolean(start.marker.hidden) === close) continue
        const focused = start.marker === document.activeElement
        start.marker.hidden = close
        marker.classList.toggle('event-pair', close)
        marker.dataset.tooltip = close ? single + '\n\n' + start.marker.dataset.tooltip : single
        marker.setAttribute('aria-label', marker.dataset.tooltip)
        if (focused) marker.focus({preventScroll:true})
      }
    })
    observer.observe(plot)
  }

  function balanceEvents(plot, series, px, py, el) {
    const events = []
    const english = /^en/i.test(window.document?.documentElement.lang)
    const weekly = Number.isInteger(series.weekOffset)
    const stamp = format.formatDateTime
    const seconds = time => stamp(time) + ':' + String(new Date(time).getSeconds()).padStart(2, '0')
    const eventTime = weekly ? seconds : stamp
    const inferred = english ? 'New cycle starts (estimated)\nTiming begins after the first request' :
      '启动新周期（推算）\n首次调用后开始计时'
    const labels = english ? {scheduled:'Scheduled reset', earlyCycle:'Early cycle', newCycle:'New cycle',
      inCycleReset:'Reset observed', restored:'Reset observed', rise:'Balance increase'} : {scheduled:'周期重置', earlyCycle:'提前进入新周期', newCycle:'进入新周期',
      inCycleReset:'重置', restored:'重置', rise:'额度回升'}
    const confirmed = new Map()
    for (const {kind, t, endedAt, plotAt = t} of series.cycleMarkers || []) {
      if (plotAt < series.start || plotAt > series.end) continue
      if (!weekly && kind === 'cycleStarted' && t === series.start) continue
      const label = (english ? {cycleEnded:'Previous cycle ends', cycleStarted:inferred,
        cycleHandoff:'Previous cycle ends / ' + inferred, cycleStartedEarly:'In-cycle reset / ' + inferred} :
        {cycleEnded:'旧周期结束', cycleStarted:inferred,
        cycleHandoff:'旧周期结束／' + inferred, cycleStartedEarly:'周期内重置／' + inferred})[kind]
      if (!label) continue
      const marker = confirmed.get(t) || {plotAt, endedAt, kind, labels:[]}
      if (!marker.labels.includes(label)) marker.labels.push(label)
      confirmed.set(t, marker)
    }
    for (const [t, {plotAt, endedAt, kind, labels}] of confirmed) {
      // A boundary is not a balance sample. Keep it at the axis edge.
      const marker = el('span', 'chart-reset')
      marker.style.left = (px(plotAt) / 10) + '%'
      marker.style.top = '0%'
      marker.style.height = '0%'
      marker.classList.add('event-cycle')
      const precise = time => seconds(time) + '.' +
        String(new Date(time).getMilliseconds()).padStart(3, '0')
      marker.dataset.tooltip = endedAt !== undefined && endedAt !== t
        ? precise(endedAt) + (english ? ' · Previous cycle ends\n' : ' · 旧周期结束\n') + precise(t) + ' ' + inferred
        : eventTime(t) + (kind === 'cycleStarted' ? ' ' : ' · ') + labels.join(english ? ' / ' : '／')
      marker.setAttribute('aria-label', marker.dataset.tooltip)
      marker.setAttribute('role', 'img')
      marker.tabIndex = 0
      plot.append(marker)
      events.push({marker,t,x:px(plotAt),type:labels.length === 1 && kind === 'cycleStarted' ? 'start' : 'boundary'})
    }
    for (const event of series.resets) {
      const {kind, t, fromTime, from, to, gap, due} = event
      if (t < series.start || t > series.end) continue
      const reset = kind === 'inCycleReset' || kind === 'restored'
      const known = Number.isFinite(from) && Number.isFinite(to)
      const delta = known ? to - from : 0
      const marker = el('span', 'chart-reset')
      const x = px(t), y = Number.isFinite(to) ? py(to) : 0
      marker.style.left = (x / 10) + '%'
      marker.style.top = y + '%'
      // Never draw a measured slope or vertical gain across missing observations.
      marker.style.height = (gap || !known ? 0 : Math.max(0, py(from) - y)) + '%'
      if (gap) marker.classList.add('event-gap')
      if (kind === 'rise' && delta <= 1) marker.classList.add('event-small')
      const observed = english ? ' ' + labels[kind] : ' 观测到' + labels[kind]
      const when = gap && Number.isFinite(fromTime)
        ? eventTime(fromTime) + (english ? ' to ' : ' 至 ') + eventTime(t) + (english ? ' · Data gap' : ' 期间缺测')
        : eventTime(t) + observed
      const detail = gap ? labels[kind] + ' · ' : ''
      const gain = delta < 0.01 ? '<0.01' : format.formatNumber(delta)
      const change = delta <= 0 ? '' : english ? ' (+' + gain + '%)' : '（+' + gain + '%）'
      const schedule = kind === 'scheduled' && Number.isFinite(due)
        ? (english ? '\nScheduled for ' : '\n原定重置时间 ') + stamp(due) : ''
      const percent = value => Number.isFinite(value) ? format.formatNumber(value) + '%' : '—'
      marker.dataset.tooltip = when + '\n' + detail + percent(from) + ' → ' + percent(to) + change + schedule
      events.push({marker,t,x,y,type:reset && !gap ? 'reset' : 'other'})
      marker.setAttribute('aria-label', marker.dataset.tooltip)
      marker.setAttribute('role', 'img')
      marker.tabIndex = 0
      plot.append(marker)
    }
    pairBoundaries(plot, events)
  }

  function rateGapEdges(runs, px, py) {
    const edges = []
    const edge = ([t, v]) => edges.push('M' + px(t) + ' ' + py(v) + ' V' + py(0))
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]
      // A single measured rate has no duration. Its dot is the entire run.
      if (run.length < 2) continue
      if (i > 0) edge(run[0])
      if (i < runs.length - 1) edge(run.at(-1))
    }
    return edges.join(' ')
  }

  return {weekCutoff,until,axis,ticks,syncDividers,clockLabels,fitDates,weekNav,switcher,guidance,rateAt,pace,origin,settle,progressTooltip,dayHoverRect,balanceEvents,rateGapEdges}
})()
