// Reuse the checked-in Electron pages. Only the generated output gets IPC
// adapters. An upstream change to any of these contracts must fail the build.
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
const base = new URL('../desktop/', import.meta.url)
const dist = new URL('./dist/', import.meta.url)
const read = async name => (await readFile(new URL(name, base),'utf8')).replaceAll('\r\n','\n')
const local = name => readFile(new URL('web/'+name,import.meta.url),'utf8')
const legacyWidget = !(await read('index.html')).includes('id="edge-tab"')
const put = (name,body) => writeFile(new URL(name,dist),body)
await mkdir(dist,{recursive:true})
for (const name of ['quota.css','settings.css','quota-format.js'])
  await copyFile(new URL(name,base),new URL(name,dist))
for (const name of ['prepaid.js','bridge.js','controls.js','settings-bridge.js','rust.css','chart-view.js','dock-reveal.js','edge-power.js','edge-power.css','widget-layout.js','widget-layout.css','report.html','report.css','report.js'])
  await copyFile(new URL('web/'+name,import.meta.url),new URL(name,dist))
if (legacyWidget) await put('rust.css',await local('rust.css')+'\n'+await local('edge-tab.css'))
await copyFile(new URL('../assets/icon.png',import.meta.url),new URL('icon.png',dist))
const exportModule = (name,code) => {
  if (!code.includes('module.exports = ')) throw Error('Missing exports in '+name)
  return '(() => {\n'+code.replace('module.exports = ','window.'+name+' = ')+'\n})();\n'
}
let preferences=await read('preferences.cjs')
if (legacyWidget) {
  preferences=replace(preferences,'codexDaily: true,','codexDaily: true, showRemaining: false,')
  preferences=replace(preferences,"'predictRate', 'showLastWeek']","'predictRate', 'showLastWeek', 'showRemaining']")
}
// Only Electron still uses a persistent last-week toggle. The Tauri widget
// navigates with arrows and starts on the current week, including on upgrade.
preferences=replace(preferences,'    showLastWeek: false,\n','')
preferences=replace(preferences,", 'showLastWeek'",'')
await put('upstream.js',exportModule('QdPrefs',preferences)+exportModule('QdDemo',await read('demo.cjs')))
function replace(text,from,to) {
  if (!text.includes(from)) throw Error('Upstream integration point changed: '+from)
  return text.replaceAll(from,()=>to)
}
function section(text,start,end,to) {
  const a=text.indexOf(start), b=text.indexOf(end,a+start.length)
  if(a<0 || b<0) throw Error('Upstream integration point changed: '+start+' to '+end)
  return text.slice(0,a)+to+text.slice(b)
}
for (const page of ['index','settings']) {
  const widget=page==='index'
  const entry=widget?'renderer.js':'settings.js'
  // Both windows are covered by the stricter native Tauri CSP.
  let html=(await read(page+'.html')).replace(/\s*<meta http-equiv="Content-Security-Policy"[^>]*>/,'')
    .replace('../assets/icon.png','icon.png')
  html=replace(html,'</head>','  <link rel="stylesheet" href="rust.css">\n</head>')
  if(widget)html=replace(html,'</head>','  <link rel="stylesheet" href="widget-layout.css">\n  <link rel="stylesheet" href="edge-power.css">\n</head>')
  if(widget && legacyWidget) html=replace(html,'  <div id="tooltip"',await local('edge-tab.html')+'  <div id="tooltip"')
  if (widget) await put('early-reset.js', await local('early-reset.js'))
  if (!widget) {
    const gear=(await read('index.html')).split('id="settings"')[1].match(/<svg[^]*?<\/svg>/)[0]
    html=replace(html,'<main></main>','<main></main><template id="provider-gear">'+gear+'</template>')
  }
  const scripts=widget?['upstream.js','early-reset.js','controls.js','bridge.js','chart-view.js','prepaid.js','dock-reveal.js','edge-power.js','widget-layout.js',entry]:['settings-bridge.js',entry]
  await put(page+'.html',replace(html,'<script src="'+entry+'"></script>',scripts.map(s=>'<script src="'+s+'"></script>').join('\n')))
}
let renderer=await read('renderer.js')
const adapt=(from,to)=>{
  if(renderer.indexOf(from)!==renderer.lastIndexOf(from))
    throw Error('Ambiguous renderer hook: '+from)
  renderer=replace(renderer,from,to)
}
// Keep one timestamped notice on both built-in and custom cards, even across days.
adapt('查询失败：${provider.error}；显示 ${format.formatClock(provider.dataAt)} 数据',
  "查询失败：${provider.error.replace(/；显示上次成功数据$/, '')}；显示 ${format.formatDateTime(provider.dataAt)} 数据")
// The source pages may already include #18. Never install a second tab or event handler.
if (legacyWidget) {
  adapt('Math.round(window.usedPercent)', 'Math.round(displayPercent(window.usedPercent))')
  adapt('Math.round(win.usedPercent)', 'Math.round(displayPercent(win.usedPercent))')
  adapt('Math.min(100, Math.max(0, win.usedPercent))','displayPercent(win.usedPercent)')
  adapt('function renderFooter(now) {', "function renderFooter(now) {\n  if(state) { document.body.classList.toggle('show-remaining',prefs().showRemaining); updateEdgeTab(now) }")
  adapt('window.quotaDeck.subscribe(render)',await local('edge-tab.js')+'\nwindow.quotaDeck.subscribe(render)')
}
// The mini tab must not be drawn in the full-sized window during collapse.
adapt('window.quotaDeck.onDock(({ edge, folded, length }) => {',
      'window.quotaDeck.onDock(({ edge, folded, length, collapse }) => {')
adapt('  edgeTab.hidden = !folded', '  window.quotaDockTab(edge, folded, collapse)')
adapt("  const ids = visible.includes('codex') ? ['codex', ...visible.filter(id => id !== 'codex')] : visible",
  `  const [sourceId, slotId] = (state.edgeSource || 'auto').split(':')
  const pinned = slotId && visible.includes(sourceId)
  const ids = pinned ? [sourceId] : visible.includes('codex') ? ['codex', ...visible.filter(id => id !== 'codex')] : visible
  delete edgeTab.dataset.balance`)
adapt('    const quota = weekly ?? data?.tokenWindow ?? data?.windows?.[0]',
  `    const quota = pinned
      ? (id === 'glm' ? data?.[slotId] : data?.windows?.find(win => win.id === slotId))
      : weekly ?? data?.tokenWindow ?? data?.windows?.[0]`)
adapt("  const meter = edgeTab.querySelector('.edge-meter')", `  let edgeUsed = null
  const meter = edgeTab.querySelector('.edge-meter')`)
adapt('    percent = displayPercent(quota.usedPercent)', `    edgeUsed = Math.min(100, Math.max(0, quota.usedPercent))
    percent = displayPercent(quota.usedPercent)`)
adapt('  edgeTab.dataset.level = level', `  edgeTab.dataset.level = level
  // Usage and remaining start at opposite ends of the meter. Keep the displayed
  // metric on the selected side by mirroring the meter and its ticks together.
  const vertical = ['left','right'].includes(document.body.dataset.dock)
  const reverse = vertical ? state.edgeBottom === true : state.edgeLeft === true
  edgeTab.dataset.reverse = String(prefs().showRemaining ? reverse : !reverse)
  edgeTab.dataset.power = String(state.edgePower === true)
  if (state.edgePower) window.quotaPowerMeter(meter, edgeUsed)`)
adapt("  edgeTab.setAttribute('aria-label', label + ' ' + value + '，展开 Quota Deck')",
  `  const caption = label + ' ' + value + '，展开 Quota Deck'
  const credits = state.edgePower && ids.includes('codex') ? state.providers?.codex?.data : null
  window.quotaCreditTimer(edgeTab, credits, now, caption)`)
// Native moves can consume pointerup. Clear a stale gesture before the
// next press reaches a grip or the surface, even without an intervening move.
if (renderer.includes("['pointerup', 'pointercancel', 'lostpointercapture']"))
  adapt("['pointerup', 'pointercancel', 'lostpointercapture']", "['pointerup', 'pointercancel']")
// WebView2 may already have lost the active pointer. Window listeners
// still own movement and cleanup; capture is only an optimization.
adapt('  target.setPointerCapture(event.pointerId)\n  windowGesture = {', `  try { target.setPointerCapture(event.pointerId) } catch (error) {
    if (error?.name !== 'NotFoundError' && error?.name !== 'InvalidStateError') throw error
  }
  windowGesture = {
    pointerType: event.pointerType,`)
adapt("surface.addEventListener('pointerdown', (event) => {", `window.addEventListener('pointerdown', (event) => {
  const newMousePress = event.pointerType === 'mouse' && windowGesture?.pointerType === 'mouse'
  if (event.isPrimary && event.button === 0 && (newMousePress || windowGesture?.pointerId === event.pointerId))
    endWindowGesture()
}, true)
surface.addEventListener('pointerdown', (event) => {`)
// Daily overlays and the legacy history fallback both consume the same measured data.
renderer=replace(renderer,'format.dailyUsage(series.balance, series.start, series.end)','series.daily')
renderer=section(renderer,'    for (const reset of series.resets)', '  if (section.updateRecommendation || section.updateForecast)',
  '    window.quotaCharts.balanceEvents(plot, series, px, py, el)\n  }\n')
renderer=section(renderer,'  const showRecommendation =','  const dailyMode =',`  const showRecommendation = !series.lastWeek && !balance &&
    (codex ? series.guide.length > 1 : prefs().showRecommended && Boolean(series.recommended))
  const predict = showRecommendation && codex
  const guidePoints = now => {
    if (!showRecommendation || now < series.start || now >= (codex ? series.guide.at(-1)?.[0] : series.end)) return []
    if (codex) return series.guide
    return [[now,series.recommended[0]],[series.end,series.recommended[0]]]
  }
`)
renderer=section(renderer,'      const index = (t - first)','      return format.formatDateTime(t)',`      const rate = window.quotaCharts.rateAt(displayedPoints,t)
`)
adapt('      displayedPoints = points', `      displayedPoints = points
      if (codex) window.quotaCharts.pace(caption,series,now,
        prefs().tuning.gapFactor*state.intervalMinutes*60000,points)`)
adapt(" +\n        (series.rateProfile ? '' : '（均摊）')","")
adapt("series.rateProfile ? '预测速率线 · 按历史同时段用量分配剩余额度' : '预测速率线 · 按剩余时间均摊'",
  "window.quotaCharts.guidance(series.budget) || series.guideLabel")
adapt("    svg.append(guide)\n    let displayedPoints", `    const band = series.budget && predict ? svgEl('path', '', {
      fill: '#dfad4d', 'fill-opacity': 0.08 + 0.16 * series.budget.pressure,
      'pointer-events': 'none', 'aria-hidden': 'true'
    }) : null
    if (band) svg.append(band)
    svg.append(guide)
    let displayedPoints`)
adapt("        guide.setAttribute('display', 'none')", "        band?.setAttribute('display', 'none')\n        guide.setAttribute('display', 'none')")
adapt("      guideHit.setAttribute('d', guide.getAttribute('d'))", `      if (band) {
        band.removeAttribute('display')
        band.setAttribute('d', guide.getAttribute('d') + ' L' + px(points.at(-1)[0]) + ' ' + py(0)
          + ' H' + px(points[0][0]) + ' Z')
      }
      guideHit.setAttribute('d', guide.getAttribute('d'))`)
adapt("      return format.formatDateTime(t) + ' · 预测速率 '", `      if (series.budget) {
        const hint = window.quotaCharts.guidance(series.budget)
        return format.formatDateTime(t) + (series.budget.adviceActive ? ' · 建议 ' : ' · 预测 ') + format.formatNumber(rate)
          + '%/h · 均速 ' + format.formatNumber(series.budget.meanPerHour) + '%/h'
          + (hint ? '\\n' + hint : '')
      }
      return format.formatDateTime(t) + ' · ' + series.guideLabel + ' '`)
adapt('series.forecastDurationMs','series.lookbackMs')
adapt('Number.isFinite(series.forecastRate)','series.projection != null')
renderer=section(renderer,'      const rate = series.forecastRate','      forecast.removeAttribute',`      const { start, end:endTime, remaining:endBalance, depleted:reachesZero } = series.projection
      const depletionTime = reachesZero ? endTime : null
      forecastStart = start
      forecastEnd = endTime
`)
adapt("forecast.setAttribute('d', 'M' + px(now)", "forecast.setAttribute('d', 'M' + px(forecastStart)")
// Keep the original page untouched. Fail the build when an upstream hook changes.
// Keep the chevron, title and plan together when a long summary wraps below them.
adapt('  head.append(chevron, title, chip, summary)', `  const identity = el('span', 'card-identity')
  identity.append(chevron, title, chip)
  head.append(identity, summary)`)
// Let the upstream summary choose the quota window. Templates need its raw value in both modes.
adapt('    level: format.levelForUsed(window.usedPercent)', `    usedPercent: window.usedPercent,
    level: format.levelForUsed(window.usedPercent)`)
adapt('  const { text, level } = providerSummary(provider)', '  const { text, level, usedPercent } = providerSummary(provider)')
adapt("  const chipText = id === 'glm' ? provider?.data?.level : provider?.data?.planType",`  const prepaidSource = state.extraProviders?.find(s => s.id === id)
  const prepaid = prepaidSource?.prepaid
  const chipText = prepaid ? '充值制' : id === 'glm' ? provider?.data?.level : provider?.data?.planType`)
adapt("  if (!window) return { text: '—', level: null }",`  if (!window) return { text: '—', level: null }
  if (Number.isFinite(window.balance)) return { text: '', level: window.balance > 0 ? 'green' : 'red' }`)
adapt('  updateCardBody(card, provider, now)',`  const primary = provider?.data?.windows?.[0]
  if (prepaid && Number.isFinite(primary?.balance)) {
    summary.textContent = window.quotaPrepaid.text(state, primary, prepaid.unit, prepaidSource.display.decimals)
    summary.toggleAttribute('data-custom-percent', true)
  } else window.quotaLayout.summary(card, provider, state, usedPercent)
  updateCardBody(card, provider, now)`)
adapt('    if (!Number.isFinite(quota?.usedPercent)) continue',`    if (Number.isFinite(quota?.balance)) {
      edgeTab.dataset.balance = provider.error ? 'stale' : 'true'
      const source = state.extraProviders.find(s => s.id === id)
      label = provider.error ? '旧数据' : '余额'
      value = quota.balance.toFixed(source?.display?.decimals ?? 2) + ' ' + (source?.prepaid?.unit ?? '')
      level = quota.balance > 0 ? 'green' : 'red'
      break
    }
    if (!Number.isFinite(quota?.usedPercent)) continue`)
adapt('function updateWindowMeta(node, now) {',`function updateWindowMeta(node, now) {
  if (node.updatePrepaid) return node.updatePrepaid(now)`)
adapt('    for (const win of windows.slice(0, expandedExtras.has(id) ? 3 : 1)) body.append(windowBlock(win, now, {',`    const source = state.extraProviders.find(item => item.id === id)
    for (const win of windows.slice(0, expandedExtras.has(id) ? 3 : 1)) body.append(
      source?.prepaid && Number.isFinite(win.balance)
        ? window.quotaPrepaid.block(state, source, provider, win, now, el, svgEl)
        : windowBlock(win, now, {`)
adapt('function renderFooter(now) {', 'function renderFooter(now) {\n  window.quotaLayout.render(state, now)')
adapt("  hideTooltip()\n  window.quotaDeck.openSettings()", "  hideTooltip()\n  window.quotaDeck.contextMenu()")
adapt("  const label = balance ? '余额' : '消耗'", "  const label = (balance ? '余额' : '消耗') + (series.calendar ? ' · 自然日' : '')")
adapt('  const dailyMode = balance || !codex', '  const dailyMode = series.cutoffLabel || balance || !codex')
adapt('  const max = balance ? 100 : runs.reduce', '  const peak = balance ? 100 : runs.reduce')
adapt('  const scale = ', '  const max = balance ? 100 : window.quotaCharts.axis(series,peak)\n  const scale = ')
// Keep the upstream measured paths. Draw gap boundaries separately so an
// isolated point between two gaps doesn't get two strokes down to zero.
renderer=section(renderer,'  if (!balance && runs.length > 1) {','  const path = []',`  if (!balance && runs.length > 1) {
    const d = window.quotaCharts.rateGapEdges(runs, px, py)
    if (d) svg.append(svgEl('path', 'chart-gap-edge', { d, 'vector-effect': 'non-scaling-stroke' }))
  }
`)
adapt("    svg.append(guide)\n    let displayedPoints", `    if (series.cutoffLabel && series.budget && initialGuide.length) {
      const mean = py(series.budget.meanPerHour)
      svg.append(svgEl('path','chart-credit-mean',{
        d:'M0 '+mean+' H'+px(initialGuide[0][0]), 'vector-effect':'non-scaling-stroke'
      }))
    }
    svg.append(guide)
    let displayedPoints`)
adapt("  section.append(caption, plot)", `  if (balance && series.cutoffLabel && section.updateForecast) {
    const end = series.projection
    const hint = (series.preliminary ? '初估' : '预计') + (end.depleted
      ? ' '+format.formatDateTime(end.end)+' 耗尽' : series.cutoffLabel+'时剩 '+format.formatNumber(end.remaining)+'%')
    value.textContent = hint
    plot.addEventListener('pointerleave',()=>{value.textContent=hint})
  }
  if (!balance && series.cutoffLabel && !showRecommendation) window.quotaCharts.pace(caption,series,renderTime,
    prefs().tuning.gapFactor*state.intervalMinutes*60000)
  section.append(caption, plot)`)
adapt("    const [t, v] = runs[0][0]", `    const [t, v] = runs[0][0]
    const boundary = series.resets.some(event => event.t === t)
    if (!boundary && state.balanceBackfill && series.backfill && !series.lastWeek) {
      window.quotaCharts.origin(series, svg, svgEl, px, py, [t,v])
    } else if (!boundary)`)
adapt("      forecast.dataset.tooltip = reachesZero", "      forecast.dataset.tooltip = (series.preliminary ? '初估 · ' : '') + (reachesZero")
adapt("        : '预计重置时剩余 ' + format.formatNumber(endBalance) + '%' + basis",
      "        : '预计' + (series.cutoffLabel || '重置') + '时剩余 ' + format.formatNumber(endBalance) + '%' + basis)")
adapt("    plot.append(el('span', 'chart-empty', empty))", "    if (!initialGuide.length) plot.append(el('span', 'chart-empty', empty))")
// With a scoped offline snapshot there is no live window block. Keep the
// local history entry point even if both optional plots are disabled.
adapt('        for (const series of state.charts || []) {', `        if (state.showWeekNav && state.weeklyDepth > 0 && !state.charts?.some(series => series.lastWeek)) {
          body.append(window.quotaCharts.weekNav({}, {historyOnly:true}, state.weeklyDepth))
        }
        for (const series of state.charts || []) {`)
adapt('function windowBlock(win, now, options = {}) {', `function windowBlock(win, now, options = {}) {
  const weekNav = state.showWeekNav ? window.quotaCharts.weekNav(win, options, state.weeklyDepth, state.previewNextWeek) : null
  if (state.previewNextWeek && weekNav && options.codex) {
    const node = el('div', 'window window-next-week window-daily')
    node.dataset.resetAt = String(win.resetAt + win.periodMs)
    node.dataset.periodMs = String(win.periodMs)
    node.dataset.creditExpiries = JSON.stringify(options.credits > 0 ? options.creditExpiries : [])
    const head = el('div', 'window-head')
    head.append(weekNav, el('span', 'week-expiry-summary'))
    const row = el('div', 'bar-row')
    const bar = el('div', 'bar')
    bar.append(el('div', 'bar-seps'))
    row.append(bar, el('div', 'bar-resets'))
    node.append(head, row, el('div', 'bar-days'), el('div', 'window-meta'))
    updateWindowMeta(node, now)
    return node
  }`)
adapt("    el('span', 'window-label', win.label),", "    weekNav ?? el('span', 'window-label', node.dataset.earlyWeek ? (/^en/i.test(document.documentElement.lang) ? 'This week' : '本周') : win.label),")
adapt("node.append(el('div', 'window-label', win.label + ' · 上周'))",
      "node.append(weekNav ?? el('div', 'window-label', win.label + ' · 上周'))")
adapt('上周暂无记录', '该周暂无记录')
adapt('上周暂无连续有效采样', '该周暂无连续有效采样')
adapt('    for (const day of format.daySegments(series.end, duration)) {',
      `    const segments = format.daySegments(series.end, duration)
    window.quotaCharts.syncDividers(node, segments, svgEl)
    for (const day of segments) {`)
adapt("  const node = el('div', 'window')", `  const node = el('div', 'window')
  const cutoff = window.quotaCharts.weekCutoff(win, options, now, state.earlyResetAt)
  if (options.codex && win.periodMs === 7 * format.DAY_MS) node.dataset.earlyWeek = '1'
  const deadline = state.weeklyView === 'untilExpiry' ? cutoff : null
  if (cutoff) node.dataset.nextCutoff = cutoff
  if (deadline) {
    node.dataset.viewEnd = deadline
    const label = deadline === state.earlyResetAt ? '提前重置' : '券到期'
    options = {...options, series:window.quotaCharts.until(options.series,deadline,label)}
  }
  const hourly = options.codex && win.periodMs === 5 * 3600000
  if (hourly) node.dataset.hourly = '1'`)
adapt("daily: display.daily, chartKinds: display,",
      "daily: state.extraProviders?.find(item => item.id === id)?.dailyWindowIds?.includes(win.id), chartKinds: display,")
adapt("  // 按天显示只对周窗口有意义：切成 7 个时间块，下方逐块标日期。\n  const daily = options.daily === true && win.periodMs === 7 * format.DAY_MS",
      `  const daily = hourly || Boolean(deadline) || (options.daily === true && !options.series?.calendar &&
    Boolean(win.resetAt) && (options.codex ? win.periodMs === 7 * format.DAY_MS : win.periodMs > 0))`)
adapt("  node.append(head)\n  addHistoryCharts", `  window.quotaLayout.applyPercentTemplate(head, state, win.usedPercent)
  if (cutoff && state.showWeekEndpoint) head.insertBefore(window.quotaCharts.switcher(state.weeklyView), head.lastChild)
  node.append(head)
  addHistoryCharts`)
adapt("codex: true, daily: prefs().codexDaily, creditExpiries: expiries,",
      "codex: true, credits:data.credits, daily: prefs().codexDaily, creditExpiries: data.credits > 0 ? expiries : [],")
adapt("  const percent = format.expectedPercent(Number(node.dataset.resetAt), Number(node.dataset.periodMs), now)", `  const end = Number(node.dataset.viewEnd || node.dataset.resetAt)
  const start = Number(node.dataset.resetAt) - Number(node.dataset.periodMs)
  const percent = format.expectedPercent(end, end - start, now)`)
adapt("  const periodMs = Number(node.dataset.periodMs)\n  updateTimeProgress(node, now)\n  const start = resetAt - periodMs\n  const segments = format.daySegments(resetAt, periodMs)", `  const start = resetAt - Number(node.dataset.periodMs)
  const deadline = Number(node.dataset.viewEnd)
  const end = deadline || resetAt
  const periodMs = end - start
  const preview = node.classList.contains('window-next-week')
  if (!preview) updateTimeProgress(node, now)
  const segments = node.classList.contains('window-daily')
    ? window.quotaCharts.ticks(end, periodMs, Boolean(deadline || node.dataset.hourly)) : []`)
adapt("  if (days) {", `  if (seps) window.quotaCharts.syncDividers(node, segments, svgEl)
  if (days && segments[0]?.clock) {
    window.quotaCharts.clockLabels(days, segments, now)
  } else if (days) {`)
adapt("  const resets = node.querySelector('.bar-resets')", `  if (days && periodMs > 10 * format.DAY_MS) window.quotaCharts.fitDates(days)
  const resets = node.querySelector('.bar-resets')`)
adapt("...format.inPeriodResets(expiries, resetAt, periodMs, now).map",
      "...(deadline ? (expiries.includes(deadline) ? [{percent:100, at:deadline}] : []) : format.inPeriodResets(expiries, resetAt, periodMs, now)).map")
adapt('marker.dataset.tooltip = `本周期内有重置券可用：${format.formatMonthDay(at)} 到期`',
      `const expiry = format.formatDateTime(at)
        marker.dataset.tooltip = preview ? '重置券 ' + expiry + ' 到期' : expiry + ' 临期重置券'
        marker.setAttribute('tabindex', '0')
        marker.setAttribute('aria-label', marker.dataset.tooltip)`)
adapt("  // 倒计时居左、重置时间居右", `  if (preview) {
    node.querySelector('.week-expiry-summary').textContent = resets.childElementCount
      ? '重置券到期' : '暂无已知到期券'
    meta.replaceChildren(
      el('span', 'meta-countdown', format.formatDateTime(start) + ' 开始'),
      el('span', 'meta-reset-at', format.formatDateTime(end) + ' 结束')
    )
    return
  }
  // 倒计时居左、重置时间居右`)
adapt('format.formatCountdown(resetAt - now)}后重置', "format.formatCountdown(end - now)}${deadline ? '后到期' : '后重置'}")
adapt("    el('span', 'meta-reset-at', format.formatDateTime(resetAt))", "    el('span', 'meta-reset-at', deadline ? '券到期 '+format.formatDateTime(deadline) : format.formatDateTime(resetAt))")
adapt("  for (const node of cards.querySelectorAll('.window')) updateWindowMeta(node, now)", `  if ([...cards.querySelectorAll('[data-next-cutoff]')].some(n => now >= Number(n.dataset.nextCutoff))) {
    render(state)
    // One-time resets have their own timer. Coupon expiry also changes the forecast horizon.
    if (state.weeklyView === 'untilExpiry' && !(state.earlyResetAt && now >= state.earlyResetAt)) {
      window.quotaDeck.replotWeek()
    }
    return
  }
  for (const node of cards.querySelectorAll('.window')) updateWindowMeta(node, now)`)
// Let the real card follow the pointer. Animate siblings and the drop from their previous screen position.
adapt("  card.classList.remove('dragging')", `  const offset = card.getBoundingClientRect().top
  card.classList.remove('dragging')
  card.style.removeProperty('transform')
  window.quotaCharts.settle(card, offset)`)
adapt("  if (!direction) return\n  // 只比较", `  card.style.transform = 'translateY('+(event.clientY-reorder.startY+reorder.startTop-card.offsetTop)+'px)'
  if (!direction) return
  // 只比较`)
adapt("    cards.insertBefore(card, direction < 0 ? neighbor : neighbor.nextElementSibling)", `    cards.insertBefore(card, direction < 0 ? neighbor : neighbor.nextElementSibling)
    window.quotaCharts.settle(neighbor, rect.top)
    card.style.transform = 'translateY('+(event.clientY-reorder.startY+reorder.startTop-card.offsetTop)+'px)'`)
adapt("      card: section,\n      pointerId:", "      card: section, startY:event.clientY, startTop:section.offsetTop,\n      pointerId:")
adapt("label = provider.error ? '旧数据' : weekly ? '周' + metric : metric",
      "label = provider.error ? '旧数据' : quota === weekly ? (state.edgePower && prefs().showRemaining ? '周余' : '周') : pinned && quota.periodMs === 5 * 3600000 ? '5h' : metric")
adapt("  node.dataset.level = format.levelForUsed(win.usedPercent)", `  node.dataset.level = format.levelForUsed(win.usedPercent)
  node.dataset.used = Number.isFinite(win.usedPercent) ? String(win.usedPercent) : ''`)
adapt("  if (percent === null) return\n  const width = percent + '%'", `  if (percent === null) return
  const row = node.querySelector('.bar-row')
  const caption = window.quotaCharts.progressTooltip(percent, node.dataset.used ? Number(node.dataset.used) : NaN)
  if (row && caption && row.dataset.tooltip !== caption) {
    row.dataset.tooltip = caption
    row.dataset.followPointer = 'true'
    row.tabIndex = 0
    row.setAttribute('aria-label', '额度与时间进度')
    if (tooltipTarget === row) {
      tooltip.textContent = caption
      positionTooltip(row)
    }
  }
  const width = percent + '%'`)
// Keep the painted bars behind the curves, but give each day one uninterrupted
// pointer target above them. Moves still bubble to the plot's time readout.
adapt("  if (dailyMode !== 'off') {", "  const dailyHits = []\n  if (dailyMode !== 'off') {")
adapt("      bar.dataset.tooltip = label\n      svg.append(bar)", `      bar.setAttribute('aria-hidden','true')
      svg.append(bar)
      const hit = svgEl('rect','chart-daily-hit',{
        ...window.quotaCharts.dayHoverRect(px(day.start),px(right),top),
        role:'img','aria-label':label
      })
      hit.dataset.tooltip = label
      dailyHits.push(hit)`)
adapt('svg.append(guideHit)', 'svg.append(guideHit)\n  svg.append(...dailyHits)')
adapt('let tooltipTarget = null', 'let tooltipTarget = null\nlet tooltipPoint = null')
adapt("  tooltipTarget = null\n  tooltip.hidden = true", "  tooltipTarget = null\n  tooltipPoint = null\n  tooltip.hidden = true")
adapt('function showTooltip(target) {','function showTooltip(target, point = null) {')
adapt('  tooltipTarget = target\n  tooltip.textContent', "  tooltipTarget = target\n  if (target.dataset.followPointer === 'true') tooltipPoint = point\n  tooltip.textContent")
adapt('  const above = anchor.top - height - 7','  const above = (tooltipPoint?.y ?? anchor.top) - height - 9')
adapt('const top = above >= 6 ? above : anchor.bottom + 7','const top = above >= 6 ? above : (tooltipPoint?.y ?? anchor.bottom) + 9')
adapt('innerWidth - width - 6, anchor.right - width','innerWidth - width - 6, tooltipPoint ? tooltipPoint.x + 10 : anchor.right - width')
adapt('if (target && !windowGesture && !reorder && !event.buttons) showTooltip(target)',
  "if (target && !windowGesture && !reorder && !event.buttons) {\n" +
  "      const point = event.type === 'pointerover' ? { x: event.clientX, y: event.clientY } : null\n" +
  "      showTooltip(target,point)\n    }")
adapt("for (const type of ['pointerout', 'focusout']) {",
  "surface.addEventListener('pointermove', event => {\n" +
  "  if (tooltipTarget?.dataset.followPointer !== 'true' || !tooltipTarget.contains(event.target) || event.buttons) return\n" +
  "  tooltipPoint = { x: event.clientX, y: event.clientY }\n" +
  "  positionTooltip(tooltipTarget)\n" +
  "})\nfor (const type of ['pointerout', 'focusout']) {")
adapt('function renderFooter(now) {', 'function renderFooter(now) {\n  window.earlyReset.fit()')
adapt("  // 倒计时居左、重置时间居右", `  if (meta.classList.contains('early')) {
    meta.classList.remove('early')
    delete meta.dataset.tooltip
  }
  // 倒计时居左、重置时间居右`)
adapt(" : format.formatDateTime(resetAt))\n  )", " : format.formatDateTime(resetAt))\n  )\n  window.earlyReset.draw(node, state, now)")
await put('renderer.js',renderer)
let settings=await read('settings.js')
settings=replace(settings,'  controls(group(items.window.label), items.window.children)',
  `  controls(group(items.window.label), items.window.children)
  controls(group(items.edge.label), items.edge.children)
  api.login(group("启动"))`)
if(legacyWidget) settings=section(settings,'function rangeControl','function controls(',await local('settings-range.js')+'\n')
settings=replace(settings,'input.step = step','input.step = input === slider ? (spec.sliderStep ?? step) : step')
settings=replace(settings,"matches('.range-control input')","matches('.range-control input, .percent-templates textarea, .supplier-meter input, .decimal-places')")
settings=section(settings,'    panel.append(row, info)','\n  }\n}\n\nfunction about()',`    api.providerGear(panel, row, id, model.supplierSettings[id])
    const test = options.find(item => item.id === 'test')
    if (test) {
      const actions = element('div', 'actions')
      const button = action(test)
      button.setAttribute('aria-label', provider.label + ' ' + test.label)
      actions.append(button)
      info.append(actions)
    }
    panel.append(info)`)
settings=replace(settings,'  pages[page](items)',`  if (api.providerId) api.providerPage(model, group, controls)
  else pages[page](items)`)
settings=replace(settings,"  const options = element('div', 'choices')",`  row.append(choiceButtons(title, items))
  return row
}

function choiceButtons(title, items) {
  const options = element('div', 'choices')`)
settings=replace(settings,'  row.append(options)\n  return row','  return options')
settings=replace(settings,'    if (item.symbols) button.title = item.label',`    if (item.symbols) button.title = item.label
    if (item.trailingIcon) {
      const icon = element('span', 'option-icon', item.trailingIcon)
      icon.setAttribute('aria-hidden', 'true')
      button.append(' ', icon)
    }`)
settings=replace(settings,'    else if (item.children) panel.append(choices(item.label, item.children))',
  `    else if (['rateMode','weekStart','edgeSource','edgeTheme'].includes(item.id)) panel.append(api.rateMode(item))
    else if (item.id === 'edgeDirection') {
      const row = element('div', 'row')
      const axes = element('div', 'edge-directions')
      for (const axis of item.children) axes.append(choiceButtons(axis.label, axis.children))
      row.append(element('span', '', item.label), axes)
      panel.append(row)
    }
    else if (item.id === 'decimals') panel.append(api.decimalPlaces(item))
    else if (item.id === 'barMode') panel.append(choices(item.label, item.children), api.percentTemplates(model.percentTemplates))
    else if (item.children) panel.append(choices(item.label, item.children))`)
settings=replace(settings,"content.querySelectorAll('button')","content.querySelectorAll('button, select')")
settings=replace(settings,'refreshButton.disabled = model.refreshing','refreshButton.disabled = !items.refresh.enabled')
settings=section(settings,"  if (chartEnabled(items.balanceChart)", "\n}\n\nfunction charts(items)",`  const balance = chartEnabled(items.balanceChart) && items.balanceChart.children.find(i=>i.id==='showForecast').checked
  const rate = chartEnabled(items.rateChart)
  const reference = items.rateChart.children.find(i=>i.id==='rateMode')
  const selected = rate && reference.children.find(i=>i.checked)?.id
  if (balance || selected === 'mean') {
    const title = selected !== 'mean' ? '余额预测线' : balance ? '余额预测线与预测速率（平均）' : '预测速率（平均）'
    parameters(title, ['forecastHours'])
  }
  if (!rate) return
  parameters('消耗速率线', ['rateRadius', 'smoothMinutes'])
  if (selected === 'advanced' || selected === 'adaptive') {
    const fields = ['historyDays','sigmaMinutes','halfLifeDays']
    if (selected === 'adaptive') fields.push('deadlineMinutes')
    parameters(reference.label,fields)
  }`)
settings=replace(settings,"  controls(group('OpenAI Codex'), items.codex.children.filter(item => item.id !== 'codexVisible'))",`  const panel = group('OpenAI Codex')
  const {codexVisible,earlyEdit,earlyRemove,weeklyReport,weeklyExport,...options} =
    Object.fromEntries(items.codex.children.map(item => [item.id, item]))
  controls(panel, Object.values(options))
  function actionRow(title, ...buttons) {
    const row = element('div', 'row')
    const actions = element('div', 'codex-actions')
    actions.setAttribute('role', 'group')
    actions.setAttribute('aria-label', title)
    actions.append(...buttons)
    row.append(element('span', '', title), actions)
    panel.append(row)
  }
  const tibo = element('button', 'action tibo-profile')
  tibo.dataset.destination = 'tibo'
  tibo.title = '打开 Tibo 的 X 主页（@thsottiaux）'
  tibo.setAttribute('aria-label', tibo.title)
  actionRow('提前重置', tibo, action(earlyEdit, earlyRemove ? '修改时间' : '添加时间'),
    ...(earlyRemove ? [action(earlyRemove, '移除时间')] : []))
  actionRow('用量历史', action(weeklyReport, '查看'), action(weeklyExport))`)
settings=replace(settings,'  if (config) heading.append(action(config))',`  const toolbar = element('div', 'provider-toolbar')
  const buttons = element('div', 'actions')
  if (config) buttons.append(action(config))
  buttons.append(action(items.addSource, '＋ 新增供应商'))
  toolbar.append(element('h2', '', '自定义供应商'), buttons)
  content.append(toolbar)`)
settings=replace(settings,"refresh.querySelector('.row').append(refreshButton)", "refresh.previousElementSibling.append(refreshButton)")
await put('settings.js',settings)
