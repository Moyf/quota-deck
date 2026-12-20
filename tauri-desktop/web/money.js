'use strict'

// Only authorized, normalized display balances reach this WebView. Never
// serialize these samples or transfer them to the settings/tray model.
window.QdMoney = (() => {
  const periods = { day:'今天', week:'本周', month:'本月' }
  const periodFor = value => Object.hasOwn(periods,value) ? value : 'week'
  const amount = ({currency, amount}) => currency + ' ' + amount

  function record(cache, source, provider, minutes) {
    const { id, revision } = source
    const at = provider?.dataAt
    const balances = provider?.data?.balances
    if (!source.balanceOnly || !source.saved || !revision || provider?.error || provider?.stale ||
        !Number.isSafeInteger(at) || at <= 0 || !Array.isArray(balances) || !balances.length) {
      cache.delete(id)
      return
    }
    const previous = cache.get(id)
    const rows = previous?.revision === revision ? previous.rows : []
    if (rows.length && at <= rows.at(-1).at) return
    rows.push({at, interval:minutes * 60000, balances:balances.map(({currency,amount})=>({currency,amount}))})
    if (rows.length > 2016) rows.shift()
    cache.set(id, {revision,rows})
  }

  function runs(rows, currency, period, now) {
    const start = new Date(now)
    start.setHours(0,0,0,0)
    if (period === 'week') start.setDate(start.getDate() - (start.getDay()+6)%7)
    if (period === 'month') start.setDate(1)
    const result = []
    let last
    for (const {at,balances,interval} of rows) {
      if (at < +start || at > now) continue
      const entry = balances.find(b=>b.currency===currency)
      if (!entry) { last=undefined; continue }
      if (last === undefined || at-last > interval*2) result.push([])
      result.at(-1).push({at, value:Number(entry.amount), text:amount(entry)})
      last = at
    }
    return result
  }

  function render(body, balances, view, height, now, {el, svgEl, formatDateTime}) {
    for (const entry of balances) {
      const head = el('div','window-head')
      head.append(el('span','window-label','可用余额'),el('strong','money-amount',amount(entry)))
      const card = el('div','window money-window')
      card.append(head)
      body.append(card)
      if (!view?.enabled) continue
      const series = runs(view.rows,entry.currency,view.period,now)
      const points = series.flat()
      if (!points.length) {
        card.append(el('div','note','该时段暂无采样'))
        continue
      }
      const chart = el('div','history-chart')
      chart.dataset.kind = 'balance'
      chart.dataset.height = height === 'off' ? 'low' : height
      const label = periods[view.period]+' · 余额'
      const caption = el('div','chart-caption')
      const low = points.reduce((a,b)=>a.value<=b.value?a:b)
      const high = points.reduce((a,b)=>a.value>=b.value?a:b)
      caption.append(el('span','',label), el('span','chart-value',points.length===1?'首次记录':
        low.value===high.value?'余额未变':low.text+' – '+high.text))
      const plot = el('div','chart-plot')
      const svg = svgEl('svg','',{viewBox:'0 0 1000 100',preserveAspectRatio:'none',role:'img',
        'aria-label':label+'：'+points[0].text+' → '+points.at(-1).text})
      const first = points[0].at, end = points.at(-1).at
      const x = at => end===first ? 500 : 10+980*(at-first)/(end-first)
      const y = v => low.value===high.value ? 50 : 90-80*(v-low.value)/(high.value-low.value)
      for (const run of series) {
        const d = run.map(({at,value},i)=>(i?'L':'M')+x(at)+' '+y(value)).join(' ')
        svg.append(svgEl('path',run.length===1?'chart-line money-point':'chart-line',{d:run.length===1?d+'h0.1':d,
          'vector-effect':'non-scaling-stroke'}))
      }
      plot.append(svg)
      const dates = el('div','chart-dates')
      dates.append(el('span','',formatDateTime(first)))
      if (first!==end) dates.append(el('span','',formatDateTime(end)))
      plot.addEventListener('pointermove',event=>{
        const rect=plot.getBoundingClientRect()
        const cursor=1000*(event.clientX-rect.left)/Math.max(1,rect.width)
        const nearest=points.reduce((a,b)=>Math.abs(x(a.at)-cursor)<Math.abs(x(b.at)-cursor)?a:b)
        caption.lastChild.textContent=formatDateTime(nearest.at)+' · '+nearest.text
      })
      const original = caption.lastChild.textContent
      plot.addEventListener('pointerleave',()=>{caption.lastChild.textContent=original})
      chart.append(caption,plot,dates)
      card.append(chart)
    }
  }
  return { record, runs, render, periods, periodFor, amount }
})()
