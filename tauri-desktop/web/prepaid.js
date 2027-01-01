'use strict'

// Absolute balances never enter the percentage/reset chart pipeline.
window.quotaPrepaid = (() => {
  const hour = 3600000, day = 24 * hour
  const pages = new Map()
  const formatter = (decimals = 2) => n => Number.isFinite(n) ? n.toFixed(decimals) : '—'

  function bounds(view, now, page = 0) {
    const d = new Date(now)
    if (view.range === 'month' && view.monthRange !== 'around') {
      return [0, 1].map(i => +new Date(d.getFullYear(), d.getMonth() + page + i, 1))
    }
    const first = ['sun','mon','tue','wed','thu','fri','sat'].indexOf(view.weekStart)
    if (view.range === 'week' && first >= 0) {
      d.setHours(0, 0, 0, 0)
      d.setDate(d.getDate() - (d.getDay() - first + 7) % 7 + page * 7)
      const start = +d
      d.setDate(d.getDate() + 7)
      return [start, +d]
    }
    const radius = view.range === 'month' ? 15 : view.range === 'around' ? 7 : 3.5
    const center = now + page * (view.range === 'month' ? 30 : 7) * day
    return [center - radius * day, center + radius * day]
  }

  function text(state, w, unit, decimals) {
    const amount = formatter(decimals)
    const remaining = state.preferences.showRemaining || !Number.isFinite(w.used)
    const template = state.percentTemplates[remaining ? 'remaining' : 'used'].trim() ||
      (remaining ? '余 {remaining} {unit}' : '已用 {used} {unit}')
    // Interpret legacy percent suffixes locally without rewriting saved templates.
    return template.replace(/(\{(?:used|remaining)\})\s*%/g, '$1 {unit}')
      .replace(/\{(used|remaining|unit)\}/g, (_, key) =>
        ({used:amount(w.used), remaining:amount(w.balance), unit})[key])
  }

  // Points: [time, absolute balance, cumulative usage or null, poll interval].
  // A higher total does not erase consumption in a cumulative meter. With
  // balance alone a rise is ambiguous, so skip that interval entirely.
  function history(samples, now, tuning, stale) {
    const balance = [], rate = [], changes = []
    let line, speed, prev, left = 0, sum = 0, elapsed = 0, spent = 0, first
    const intervals = []
    const cutoff = now - 7 * day
    for (const p of samples) {
      const [at, value, used, step] = p
      if (at > now || (prev && at <= prev[0])) continue
      const gap = !prev || at - prev[0] > tuning.gapFactor * Math.max(step, prev[3])
      const delta = gap ? null : used == null ? prev[1] - value :
        prev[2] == null ? null : used - prev[2]
      const reset = used != null && delta < 0
      if (gap || reset) {
        line = []
        balance.push(line)
      }
      if (reset) { elapsed = spent = 0; first = undefined }
      if (!gap && !reset && value > prev[1]) changes.push([at,value,value-prev[1]])
      line.push([at, value])
      if (delta == null || delta < 0) {
        speed = null
        intervals.length = 0
        left = sum = 0
      } else {
        const from = prev[0]
        if (from >= cutoff) {
          first ??= from
          elapsed += at - from
          spent += delta
        }
        intervals.push([from, delta])
        sum += delta
        const width = tuning.rateRadius * 60000
        while (left + 1 < intervals.length && at - intervals[left + 1][0] >= width)
          sum -= intervals[left++][1]
        const span = at - intervals[left][0]
        if (span >= width) {
          if (!speed) { speed = []; rate.push(speed) }
          speed.push([at, Math.max(0, sum * hour / span)])
        }
      }
      prev = p
    }
    const fresh = prev && !stale && now - prev[0] <= tuning.gapFactor * prev[3]
    const mean = fresh && elapsed >= 4 * hour && elapsed * 2 >= now - first
      ? spent * hour / elapsed : null
    return {balance, rate, mean, elapsed, last:prev, fresh, changes}
  }

  function block(state, source, provider, w, now, el, svgEl) {
    const {unit} = source.prepaid, view = source.display, prefs = state.preferences
    const amount = formatter(view.decimals)
    const key = [source.revision, view.range, view.weekStart, view.monthRange].join(':')
    let page = pages.get(source.id)?.key === key ? pages.get(source.id).page : 0
    const samples = provider.prepaidSamples ?? []
    const live = [provider.dataAt, w.balance, w.used ?? null, state.intervalMinutes * 60000]
    const latest = samples.at(-1)
    // A local collector may return the same measurement after a total edit.
    // Do not write a fictitious consumption interval into its history.
    const readings = live[0] > (latest?.[0] ?? 0) ? [...samples, live] : samples
    const node = el('div','window prepaid')
    const head = el('div','window-head custom-percent')
    const nav = el('span','week-nav window-label')
    const title = el('span')
    const arrow = (delta, cls, label) => {
      const button = el('button', cls)
      button.type = 'button'
      button.setAttribute('aria-label', label)
      button.addEventListener('click', () => {
        page += delta
        pages.set(source.id, {key,page})
        draw(Date.now())
      })
      return button
    }
    const prev = arrow(-1,'week-older','查看上一页'), next = arrow(1,'week-newer','查看下一页')
    nav.append(prev,title,next)
    head.append(nav, el('span','window-percent',text(state,w,unit,view.decimals)))
    if (w.balance <= 0) node.dataset.level = 'red'
    const body = el('div','prepaid-plots')
    node.append(head,body)

    function draw(time) {
      const [start,end] = bounds(view,time,page)
      const duration = end - start, x = at => (at - start) * 100 / duration
      const current = Math.min(100,Math.max(0,x(time)))
      const format = window.QuotaFormat
      const segments = view.daily ? window.quotaCharts.ticks(end,duration,false) : []
      const h = history(readings,time,prefs.tuning,provider.stale || provider.error ||
        (latest && latest[0] > live[0]))
      const mean = h.mean
      const depletion = mean > 0 ? time + w.balance * hour / mean : Infinity
      const atBalance = at => Math.max(0,w.balance - mean * (at - time) / hour)
      const month = view.range === 'month'
      title.textContent = (page < -1 ? -page + (month?' 个月前':' 周前') :
        ['上','本','下'][page+1] + (month?'月':'周'))
      title.dataset.tooltip = format.formatDateTime(start)+' – '+format.formatDateTime(end)
      prev.disabled = !readings.length || readings[0][0] >= start
      next.disabled = page >= 1
      node.style.setProperty('--time-progress',current+'%')
      body.replaceChildren()
      for (const kind of ['balance','rate']) {
        if (!view[kind]) continue
        const balance = kind === 'balance'
        const section = el('div','history-chart')
        section.dataset.kind = kind
        const height = prefs[kind+'Chart']
        section.dataset.height = height === 'off' ? 'medium' : height
        const plot = el('div','chart-plot')
        if (time >= start && time < end) plot.dataset.current = ''
        const svg = svgEl('svg','',{viewBox:'0 0 1000 100',preserveAspectRatio:'none'})
        const runs = h[kind].map(run => run.filter(p => p[0]>=start && p[0]<=end)).filter(run=>run.length)
        const forecast = mean != null && (balance ? prefs.showForecast : prefs.showRecommended)
          && Math.max(time,start) < Math.min(end,depletion)
        const predicted = at => balance ? atBalance(at) : mean
        let max = forecast ? predicted(Math.max(time,start)) : 0
        for (const run of runs) for (const [,v] of run) max=Math.max(max,v)
        const step = 10 ** Math.floor(Math.log10(max || 1))
        max = Math.ceil((max || 1) / step * 2) * step / 2
        const scale = !balance && prefs.rateLogScale ? Math.log1p : v=>v
        const y = v => 97 - 94 * scale(v) / scale(max)
        const suffix = unit + (balance?'':' / h')
        const cap = el('div','chart-caption')
        const label = el('span',balance?'':'actual-pace',balance?'余额':'消耗')
        if (!balance && !page) {
          const latest = h.rate.at(-1)?.at(-1)
          if (h.fresh && latest?.[0]===h.last?.[0]) label.textContent='实测 '+amount(latest[1])
          if (forecast) label.append(el('span','target-pace','预测 '+amount(mean)))
          label.append(el('span','pace-unit',suffix))
        }
        const axis='0–'+Number(max.toPrecision(5))+' '+suffix
        const value=el('span','chart-value',axis)
        cap.append(label,value)
        const path=(cls,d)=>svg.append(svgEl('path',cls,{d,'vector-effect':'non-scaling-stroke'}))
        for (const seg of segments.slice(1)) path('prepaid-divider','M'+x(seg.start)*10+' 0V100')
        for (const run of runs) {
          const points=run.map(([at,v])=>(x(at)*10).toFixed(2)+' '+y(v).toFixed(2))
          const d='M'+points.join('L')
          path('chart-area',d+'V97H'+x(run[0][0])*10+'Z')
          path('chart-line',d+(points.length===1?'h0.1':''))
        }
        if (balance) {
          for (const [at,v,gain] of h.changes) {
            if (at<start || at>end) continue
            const marker=el('span','chart-forecast-marker prepaid-gain')
            marker.style.left=x(at)+'%'
            marker.style.top=y(v)+'%'
            marker.dataset.tooltip=format.formatDateTime(at)+' · 余额增加 '+amount(gain)+' '+unit
            plot.append(marker)
          }
        }
        if (forecast) {
          const a=Math.max(time,start),b=Math.min(end,depletion)
          path(balance?'chart-forecast':'chart-recommended',
            'M'+x(a)*10+' '+y(predicted(a))+'L'+x(b)*10+' '+y(predicted(b)))
          if (balance) {
            const marker=el('span','chart-forecast-marker')
            marker.style.left=x(b)+'%'
            marker.style.top=y(predicted(b))+'%'
            marker.dataset.tooltip=format.formatDateTime(b)+' · 预计余 '+amount(predicted(b))+' '+unit
            plot.append(marker)
          }
        }
        if (!runs.length && !forecast) plot.append(el('span','chart-empty',
          page?'暂无记录或预测':balance?'等待采样':'等待连续采样'))
        plot.addEventListener('pointermove',event=>{
          const rect=plot.getBoundingClientRect()
          const at=start+duration*(event.clientX-rect.left)/rect.width
          const run=runs.find(r=>at>=r[0][0] && at<=r.at(-1)[0])
          const estimate=forecast && at>=time && at<=depletion
          const p=run?.find(p=>p[0]>=at)
          value.textContent=p||estimate ? format.formatDateTime(p?.[0]??at)+' · '+
            (estimate?'预计 ':'')+amount(p?.[1]??predicted(at))+' '+suffix : axis
        })
        plot.addEventListener('pointerleave',()=>{value.textContent=axis})
        plot.append(svg)
        section.append(cap,plot)
        body.append(section)
      }
      const bar=el('div','bar'),fill=el('div','prepaid-time'),seps=el('div','bar-seps')
      const dates=el('div',view.daily?'bar-days':'chart-dates')
      for (const seg of segments) {
        if (seg.start>start) {
          const sep=el('span','bar-sep')
          sep.style.left=x(seg.start)+'%'
          seps.append(sep)
        }
        const date=el('span','bar-day',seg.label)
        date.style.flex='0 0 '+100*(seg.end-seg.start)/duration+'%'
        if (time>=seg.start && time<seg.end) date.classList.add('is-today')
        dates.append(date)
      }
      if (!view.daily) dates.append(el('span','',format.formatDateTime(start)),el('span','',format.formatDateTime(end)))
      bar.append(fill,seps)
      const meta=el('div','window-meta')
      const usage=Number.isFinite(w.used)?'已用 '+amount(w.used)+' / '+amount(w.total)+' '+unit:
        mean==null?'仅余额':'日均约 '+amount(mean*24)+' '+unit
      const life=w.used>w.total?'请核对总额':w.balance===0?'已耗尽':mean==null?
        (h.fresh?'正在积累记录':'预测暂停'):mean===0?'近期无消耗':
        '预计可用 '+(w.balance/mean/24<0.1?'不足 0.1':(w.balance/mean/24).toFixed(1))+' 天'
      const hint=el('span','meta-reset-at',life)
      if (mean!=null) hint.dataset.tooltip='近 7 天有效采样 '+(h.elapsed/hour).toFixed(1)+' 小时 · 平均 '+amount(mean)+' '+unit+' / h'
      meta.append(el('span','',usage),hint)
      body.append(bar,dates,meta)
      if (view.daily) window.quotaCharts.fitDates(dates,duration>10*day ? 1.5 : 3.1)
    }
    draw(now)
    node.updatePrepaid=draw
    return node
  }
  return {bounds,history,text,block}
})()
