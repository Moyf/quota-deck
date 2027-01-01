'use strict'

;(() => {
  const invoke = window.__TAURI__?.core?.invoke
  const appWindow = window.__TAURI__?.window?.getCurrentWindow()
  const directions = { n:'North', s:'South', w:'West', e:'East', ne:'NorthEast', nw:'NorthWest', se:'SouthEast', sw:'SouthWest' }
  const listeners = new Set()
  const { normalizePreferences, applyPreferencesPatch } = window.QdPrefs

  const dark = matchMedia('(prefers-color-scheme: dark)')
  const storeKey = 'quota-deck-rust-display-v1'
  let saved = {}, storageNotice=null
  try { saved = JSON.parse(localStorage.getItem(storeKey)) || {} }
  catch { storageNotice='显示设置读取失败，本次使用默认设置' }
  const storedPreferences = saved.preferences ?? {}
  const early = window.earlyReset.create(saved.earlyResets, () => {
    persisted()
    emit()
    void replot(true).then(emit)
  })
  const oldVisible = Array.isArray(storedPreferences.visible) ? storedPreferences.visible : ['codex']
  const useNewVisibilityDefaults = saved.visibilityDefaultsV2 !== true
  const wasOnlyBuiltInDefaults = oldVisible.length === 2 && oldVisible.includes('codex') && oldVisible.includes('glm')
  const initialVisible = useNewVisibilityDefaults && wasOnlyBuiltInDefaults ? ['codex'] : oldVisible
  const view=window.QdPrefs.normalizeSettingsView(saved.settingsView)
  const channel=window.BroadcastChannel ? new BroadcastChannel('quota-deck-settings-v2') : null
  let trayQueue=Promise.resolve()
  let pendingDialog=null, knownSources=[], traySignature='', version='Tauri'
  const adaptiveDefaults={showUsageAdvice:true,deadlineMinutes:60}
  let adaptive={
    showUsageAdvice:saved.weighted?.showUsageAdvice!==false,
    deadlineMinutes:Number.isInteger(saved.weighted?.deadlineMinutes)?Math.min(360,Math.max(5,saved.weighted.deadlineMinutes)):60
  }
  const validLength=n=>Number.isSafeInteger(n)&&n>=80
  const templateText=value=>typeof value==='string'?value.replace(/[\r\n]/g,'').slice(0,80):''
  const state = {
    percentTemplates:{
      used:templateText(saved.percentTemplates?.used),
      remaining:templateText(saved.percentTemplates?.remaining)
    },
    edgeAutoHide:saved.edgeAutoHide!==false,edgeLength:validLength(saved.edgeLength)?saved.edgeLength:96,
    edgeSources:[...new Set((Array.isArray(saved.edgeSources)?saved.edgeSources:[saved.edgeSource])
      .filter(id=>typeof id==='string'&&/^[a-z][a-z0-9-]{0,39}:[a-zA-Z0-9_-]{1,32}$/.test(id)))],
    // The original switch paired left with bottom and right with top.
    edgeLeft:typeof saved.edgeLeft==='boolean'?saved.edgeLeft:saved.edgeReverse===true,
    edgeBottom:typeof saved.edgeBottom==='boolean'?saved.edgeBottom:saved.edgeReverse===true,
    edgePower:saved.edgePower===true,
    weeklyDepth:0, previewNextWeek:false,
    showWeekNav:saved.showWeekNav===true, showWeekEndpoint:saved.showWeekEndpoint===true,
    weeklyView:saved.weeklyView==='untilExpiry'?'untilExpiry':'week',
    balanceBackfill:saved.balanceBackfill!==false, floatingFooter:saved.floatingFooter!==false,
    observer:false, disconnected:true, demo:false, refreshing:false, locked: saved.locked === true, alwaysOnTop: saved.alwaysOnTop !== false,
    intervalMinutes: Number.isInteger(saved.intervalMinutes) ? Math.max(1, Math.min(60, saved.intervalMinutes)) : 5,
    preferences: normalizePreferences({...storedPreferences,visible:initialVisible}), providers:{},
    fetchedAt: null, nextRefreshAt: null, charts: [], extraCharts: {}, extraProviders: [], historyNotice:null, settingsNotice:null,
  }
  state.storageNotice=storageNotice
  const configFailure='额外供应商配置读取失败，请检查配置文件'
  const modes={
    off:'关闭',flat:'推荐速率（平均）',advanced:'推荐速率（高级）',
    mean:'预测速率（平均）',adaptive:'预测速率（高级）'
  }
  const old=saved.rateForecastMode==='daily'?'flat':saved.rateForecastMode
  let mode=Object.hasOwn(modes,old)?old:old==='complex'&&!saved.weighted?.enabled?'adaptive':
    state.preferences.showRecommended?'advanced':'off'
  if(!saved.preferences?.tuning) {
    state.preferences.tuning=window.QdPrefs.normalizeTuning({...saved.weighted,smoothMinutes:saved.smoothMinutes})
  }
  const tuning=()=>({...state.preferences.tuning,...adaptive})
  state.preferences.showRecommended=mode!=='off'
  state.preferences.predictRate=mode!=='off'
  let weeklyOffset = 0 // Temporary arrow navigation always starts on this week.
  let timer, pendingMove = null, chartVersion = 0, hasSnapshot = false
  const extraResults = new Map(), extraPlots = new Map()
  // Numeric history is immutable until the next poll. Avoid cloning weeks
  // of samples every time a preference changes or another card refreshes.
  const prepaidSamples = new WeakMap()
  const extraDisplay = new Map(Object.entries(saved.extraDisplay && typeof saved.extraDisplay === 'object' ? saved.extraDisplay : {}))
  let sourceGeneration=0, reloadAfterRefresh=false
  const displayFor = source => {
    const values = extraDisplay.get(source.id)
    const display=Object.fromEntries(['daily','balance','rate'].map(k=>[k,
      typeof values?.[k] === 'boolean' ? values[k] : source.display?.[k] === true]))
    if(source.prepaid){
      const choice=(key,options)=>options.includes(values?.[key])?values[key]:options[0]
      display.range=choice('range',['week','around','month'])
      display.weekStart=choice('weekStart',['rolling','mon','tue','wed','thu','fri','sat','sun'])
      display.monthRange=choice('monthRange',['calendar','around'])
      display.decimals=choice('decimals',[2,0,1,3,4,5,6])
      if(typeof values?.daily!=='boolean')display.daily=true
    }
    return display
  }
  function clearExtra(id) {
    extraResults.delete(id)
    extraPlots.delete(id)
    delete state.providers[id]
  }
  async function refreshExtras(manual) {
    const epoch=liveEpoch, generation=sourceGeneration
    let sources
    try { sources=await invoke('list_electron_sources') } catch { sources=null }
    if (state.disconnected || epoch!==liveEpoch || generation!==sourceGeneration) return
    state.configNotice=Array.isArray(sources)?null:configFailure
    if (!Array.isArray(sources)) sources=[]
    knownSources=sources
    const enabled=sources.filter(s=>s.saved)
    for (const old of state.extraProviders) {
      const next=enabled.find(s=>s.id===old.id)
      if (!next || next.revision!==old.revision) clearExtra(old.id)
    }
    state.extraProviders=sources.map(s=>({id:s.id,name:s.name,revision:s.revision,hasWebsite:s.hasWebsite===true,display:displayFor(s),
      ...(s.prepaid?{prepaid:s.prepaid}:{})}))
    state.preferences=normalizePreferences(state.preferences,knownSources.map(s=>s.id))
    for (let i=0;i<enabled.length;i+=4) {
      await Promise.all(enabled.slice(i,i+4).map(async source=>{
        try {
          const result = await invoke('refresh_extra_source', {
            id:source.id, revision:source.revision, intervalMinutes:state.intervalMinutes,
            ...(source.loopback ? {manual} : {}),
            smoothMinutes:state.preferences.tuning.smoothMinutes, weighted:tuning()
          })
          if (state.disconnected || epoch!==liveEpoch || generation!==sourceGeneration || result.source?.revision!==source.revision) return
          if(source.prepaid)prepaidSamples.set(result.provider,result.prepaidSamples??[])
          extraResults.set(source.id,result.provider)
          state.providers[source.id]=result.provider
          extraPlots.set(source.id,result.charts ?? [])
        } catch (error) {
          if (state.disconnected || epoch!==liveEpoch || generation!==sourceGeneration) return
          clearExtra(source.id)
          state.providers[source.id]={data:null,error:typeof error==='string' ? error : '供应商查询失败'}
        }
      }))
      if (state.disconnected || epoch!==liveEpoch || generation!==sourceGeneration) return
      chart()
      emit()
    }
  }
  let liveEpoch = 0
  const button = (text, label, fn) => {
    const b=document.createElement('button')
    b.type='button'
    b.className='footer-button'
    b.textContent=text
    b.setAttribute('aria-label',label)
    b.dataset.tooltip=label
    b.addEventListener('click',fn)
    return b
  }
  const footer = document.querySelector('.footer-actions')
  async function toggleLive() {
    if (state.refreshing || !invoke) return
    if (state.demo) return
    state.disconnected = !state.disconnected
    state.observer = false
    state.takeoverAt = null
    liveEpoch += 1
    extraResults.clear()
    extraPlots.clear()
    state.extraProviders = []
    state.preferences = normalizePreferences(state.preferences,knownSources.map(x=>x.id))
    live.dataset.tooltip=state.disconnected?'连接 Codex、GLM 与已授权供应商':'断开连接并清除本次视图'
    live.setAttribute('aria-label',live.dataset.tooltip)
    live.textContent = state.disconnected ? '连接' : '断开'
    hasSnapshot = false
    state.weeklyDepth = 0
    state.previewNextWeek = false
    weeklyOffset = 0
    ++chartVersion
    state.charts = []
    state.extraCharts = {}
    state.providers = {}
    early.bind(null)
    state.historyNotice = null
    state.chartNotice = null
    state.fetchedAt = null
    if (state.disconnected) {
      state.refreshing = true
      try { await invoke('clear_charts',{id:null}) }
      catch { state.historyNotice='无法清空本次图表缓存' }
      finally { state.refreshing = false }
    }
    await refresh()
  }
  const live = button('连接', '连接 Codex、GLM 与已授权供应商', toggleLive)
  live.disabled = !invoke
  live.hidden = true
  footer.prepend(live)
  const note=document.createElement('div')
  note.className='rust-history-note'
  note.setAttribute('role','status')
  document.getElementById('surface').append(note)
  function persisted() {
    try { localStorage.setItem(storeKey,JSON.stringify({
      settingsView:view, weighted:adaptive,visibilityDefaultsV2:true,
      earlyResets:early.serialize(),
      percentTemplates:state.percentTemplates,
      edgeAutoHide:state.edgeAutoHide,edgeLength:state.edgeLength,edgeSources:state.edgeSources,
      edgeLeft:state.edgeLeft,edgeBottom:state.edgeBottom,edgePower:state.edgePower,
      showWeekNav:state.showWeekNav,showWeekEndpoint:state.showWeekEndpoint,
      weeklyView:state.weeklyView,balanceBackfill:state.balanceBackfill,floatingFooter:state.floatingFooter,
      rateForecastMode:mode, preferences:state.preferences, intervalMinutes:state.intervalMinutes, locked:state.locked, alwaysOnTop:state.alwaysOnTop,
      extraDisplay:Object.fromEntries(extraDisplay)
    })); state.storageNotice=null }
    catch { state.storageNotice='显示设置保存失败，重启后可能丢失更改' }
  }
  function snapshot() {
    state.resolvedTheme = state.preferences.theme === 'system' ? (dark.matches ? 'dark' : 'light') : state.preferences.theme
    state.appearance=window.QdPrefs.appearanceValues(state.preferences)
    const result=structuredClone(state)
    for(const [id,provider] of Object.entries(state.providers)){
      if(prepaidSamples.has(provider))result.providers[id].prepaidSamples=prepaidSamples.get(provider)
    }
    result.earlyResetAt = early.inWeek()?.at ?? null
    // The upstream renderer also drives the built-in GLM details button through extraFooter.
    result.extraProviders.unshift({id:'glm',name:'GLM Coding Plan',hasWebsite:true})
    for(const source of knownSources) {
      if(!state.observer && !source.saved && !state.disconnected)result.providers[source.id]={needsAuthorization:true}
    }
    // Only authorized sources can supply readings or measured chart data.
    const active=new Set(['codex','glm',...state.extraProviders.map(x=>x.id)])
    result.preferences.order=result.preferences.order.filter(id=>active.has(id))
    result.preferences.visible=result.preferences.visible.filter(id=>active.has(id))
    if(!result.preferences.visible.length)result.preferences.visible=['codex']
    result.edgeReadings=window.quotaEdgeOptions(result,knownSources).filter(option=>option.checked)
    return result
  }
  function emit() {
    if(state.edgeAutoHide && configuredLanes!=null && configuredLanes!==edgeLanes())void dock('configure')
    const notices=[state.settingsNotice,state.historyNotice,state.chartNotice,state.configNotice,state.storageNotice].filter(Boolean)
    note.hidden = !notices.length
    note.textContent = notices.join(' · ')
    // A page rendering failure must not turn a successful refresh into a
    // false login error or discard the native snapshot.
    for (const listener of listeners) {
      try { listener(snapshot()) }
      catch { note.hidden=false;note.textContent='挂件绘制失败，请切换图表或重新加载' }
    }
    publish()
  }
  function chart() {
    state.extraCharts = Object.fromEntries(state.extraProviders.map(s => {
      const byDay = extraDisplay.get(s.id)?.naturalDay === true
      const plots = extraPlots.get(s.id) ?? []
      s.dailyWindowIds = s.display.daily && !byDay ? plots.filter(plot => plot.naturalDay).map(plot => plot.id) : []
      const visible = s.display.balance || s.display.rate
      return [s.id, visible ? plots.map(({naturalDay,...cycle}) => ({
        ...(byDay && naturalDay ? naturalDay : cycle), owner:s.id
      })) : []]
    }))
  }

  function withReference(plot,selected) {
    // A fitted guide can also be flat. Label it by the selection, not by point count.
    const reference={guideMode:selected,guideLabel:modes[selected]}
    if(selected!=='mean')return plot.guide?.length ? {...plot,...reference} : plot
    // Reuse the balance forecast even if its chart is hidden. Zero is a valid rate.
    const {projection,forecastRate:rate}=plot
    const valid=!plot.lastWeek && projection && projection.end>projection.start &&
      Number.isFinite(rate) && rate>=0
    return {...plot,...reference,guide:valid?[[projection.start,rate],[projection.end,rate]]:[]}
  }

  // Only compute from the current native snapshot. Ignore late results after
  // a preference change, a refresh, or a disconnect.
  async function replot(keepOnError=false) {
    const version = ++chartVersion
    const p = state.preferences
    if (state.disconnected || (!weeklyOffset && p.balanceChart==='off' && p.rateChart==='off')) {
      state.charts = []
      state.chartNotice = null
      return
    }
    if (!hasSnapshot) return
    try {
      const beforeReset = state.weeklyView === 'untilExpiry' && !weeklyOffset
      const selected=p.showRecommended && p.rateChart!=='off' ? mode : 'off'
      const plots = await invoke('codex_charts', {
        mode:selected==='mean' ? 'off' : selected,
        weeklyOffset, weighted:{...tuning(),creditDeadline:beforeReset},
        smoothMinutes:p.tuning.smoothMinutes, intervalMinutes:state.intervalMinutes,
        earlyReset:beforeReset ? early.advice() : null
      })
      if (version === chartVersion && !state.disconnected) {
        state.charts = plots.map(plot=>withReference(plot,selected))
        state.chartNotice = null
      }
    } catch {
      if (version === chartVersion) {
        if (!keepOnError) state.charts = []
        // Rapid clicks may have advanced several pages. Resume from the week
        // that is actually still visible, not the last attempted destination.
        weeklyOffset = state.charts.find(s => Number.isInteger(s.weekOffset))?.weekOffset ?? 0
        if (weeklyOffset) state.previewNextWeek = false
        state.chartNotice = '图表计算失败'
      }
    }
  }

  async function replotSuppliers() {
    if (state.disconnected || !extraPlots.size) return
    const version = chartVersion, epoch = liveEpoch
    const requested = new Map(extraPlots)
    const datasets = await invoke('supplier_charts', {smoothMinutes:state.preferences.tuning.smoothMinutes,weighted:tuning(),intervalMinutes:state.intervalMinutes}).catch(()=>null)
    if (!datasets || version !== chartVersion || epoch !== liveEpoch || state.disconnected) return
    for (const [id, rows] of Object.entries(datasets)) {
      // A delayed drawing must not reinstate an old source revision or erase a newer reading.
      if (requested.has(id) && extraPlots.get(id) === requested.get(id)) extraPlots.set(id,rows)
    }
    chart()
  }
  let plotUpdate = 0
  function updatePlots(sizing=false) {
    const generation = ++plotUpdate
    state.chartSizingPending = sizing
    // Keep the last complete drawing until its replacement has arrived.
    void Promise.all([replot(true), replotSuppliers()]).then(() => {
      if (generation === plotUpdate) state.chartSizingPending = false
      emit()
    })
  }
  function doWindow(fn, respectLock=true) {
    if ((!respectLock || !state.locked) && appWindow) void fn(appWindow).catch(()=>{})
  }
  // Fire and forget. A pending refresh must not suppress the heartbeat.
  function trace(event, ms=0) {
    try { void invoke?.('runtime_event',{event,ms:Math.max(0,Math.round(ms))})?.catch(()=>{}) }
    catch {}
  }
  let startedAt = 0
  const elapsed = () => startedAt ? Date.now()-startedAt : 0
  window.setInterval?.(() => trace(state.refreshing?'waiting':'beat',elapsed()),60_000)
  const poll = () => {
    trace('fired', Date.now()-(state.nextRefreshAt ?? Date.now()))
    return refresh(true)
  }
  function schedule() {
    clearTimeout(timer)
    state.nextRefreshAt = null
    if (!state.disconnected && !state.refreshing) {
      const now = Date.now()
      const ms = state.takeoverAt ? Math.min(3600000, Math.max(0,state.takeoverAt-now))
        : state.observer ? 30_000 : state.intervalMinutes * 60_000
      state.nextRefreshAt = now+ms
      timer = setTimeout(poll,ms)
      trace('scheduled',ms)
    } else trace(state.disconnected?'offline':'busy')
  }
  async function refresh(automatic=false) {
    if (state.refreshing) { trace('busy'); return }
    startedAt = Date.now()
    trace(state.disconnected?'offline':automatic===true?'auto':'manual')
    clearTimeout(timer)
    ++chartVersion
    hasSnapshot = false
    state.refreshing = true
    state.takeoverAt = null
    state.nextRefreshAt = null
    emit()
    try {
      if (state.disconnected) {
        state.providers = state.demo ? window.QdDemo.demoQuota() : {}
        early.bind(state.demo ? '0'.repeat(64) : null,state.providers.codex?.data)
        state.charts = []
      } else {
        const r = await invoke('refresh',{intervalMinutes:state.intervalMinutes,automatic:automatic===true})
        if (r.observer && Number.isSafeInteger(r.takeoverAt)) state.takeoverAt=r.takeoverAt
        const wasFollowing = state.observer
        state.observer = r.observer === true
        if (state.observer || wasFollowing) {
          extraResults.clear()
          extraPlots.clear()
          state.extraProviders = []
          if (state.observer) {
            for (const {provider,...source} of r.followed ?? []) {
              state.extraProviders.push({...source,display:displayFor(source)})
              extraResults.set(source.id,provider)
              extraPlots.set(source.id,[])
            }
            state.preferences=normalizePreferences(state.preferences,state.extraProviders.map(s=>s.id))
          }
        }
        state.providers = { ...r.providers, ...Object.fromEntries(extraResults) }
        const data = r.providers.codex?.data
        early.bind(r.displayKey,data)
        if (Array.isArray(data?.creditExpiries)) data.creditExpiries = data.creditExpiries.map(d => {
          const n=typeof d === 'string' ? Date.parse(d) : d
          return Number.isFinite(n) && n>0 && n<=8.64e15 ? n : null
        })
        state.weeklyDepth = Number.isInteger(r.weeklyDepth) ? Math.min(8, Math.max(0, r.weeklyDepth)) : 0
        weeklyOffset = Math.min(weeklyOffset, state.weeklyDepth)
        if (!data?.windows?.some(w => w.periodMs===7*86400000 && Number.isFinite(w.resetAt))) {
          state.previewNextWeek = false
        }
        hasSnapshot = true
        state.historyNotice = r.historyNotice
        await replot()
        chart()
        emit()
        if (state.observer) await replotSuppliers()
        else await refreshExtras(automatic!==true)
      }
      // Replotting or displaying stale data does not advance its acquisition time.
      state.fetchedAt = Math.max(0,...Object.values(state.providers).map(p=>p?.dataAt || 0)) || null
    } catch {
      if (state.observer) { extraResults.clear(); extraPlots.clear(); state.extraProviders=[] }
      trace('failed',elapsed())
      // Don't retain a previous account after an unsuccessful refresh.
      early.bind(null)
      state.providers = { ...Object.fromEntries(extraResults), codex:{data:null,error:'刷新失败，请检查本机登录'}, glm:{data:null,error:'刷新失败'} }
      state.fetchedAt = null
      state.historyNotice = null
      state.chartNotice = null
      weeklyOffset = 0
      state.previewNextWeek = false
      state.weeklyDepth = 0
      hasSnapshot = false
      state.charts = []
      ++chartVersion
    } finally {
      trace('finished',elapsed())
      startedAt = 0
      state.refreshing=false
      chart()
      schedule()
      emit()
      if(reloadAfterRefresh&&!state.disconnected){
        reloadAfterRefresh=false
        await refresh()
      }
    }
  }
  function stepWeek(delta) {
    if (state.disconnected || (!hasSnapshot && !state.refreshing) || ![-1, 1].includes(delta)) return
    // Next week only needs the current reset and known coupon dates. Keep the
    // current plots intact and never send negative offsets to the native API.
    const current = state.previewNextWeek ? -1 : weeklyOffset
    const next = current + delta
    if (next < -1 || next > state.weeklyDepth) return
    if (next === -1 || state.previewNextWeek) {
      state.previewNextWeek = next === -1
      state.chartNotice = null
      emit()
      return
    }
    weeklyOffset = next
    if (!hasSnapshot) return // The in-flight refresh will render the selected week.
    // Paging only uses the in-memory Codex snapshot; do not refresh suppliers.
    void replot(true).then(emit)
  }
  function patch(update) {
    const previous=state.preferences
    state.preferences=applyPreferencesPatch(previous,update,knownSources.map(s=>s.id))
    persisted()
    // Low/medium/high are heights, not different data sets. Keep the existing
    // charts mounted rather than producing a short, empty intermediate frame.
    const toggledChart=['balanceChart','rateChart'].some(key=>(previous[key]==='off')!==(state.preferences[key]==='off'))
    const changedPlot = ['showRecommended','tuning'].some(k=>Object.hasOwn(update,k))
    if (toggledChart || changedPlot) updatePlots(toggledChart && !changedPlot)
    emit()
  }
  // Stack visible readings across the short axis. Auto and single mode share one lane.
  let configuredLanes
  const edgeLanes = () => Math.max(1,window.quotaEdgeOptions(state,knownSources).filter(item=>item.checked).length)
  const edgeMin = () => state.edgePower ? 112 : 80
  const edgeLength = () => Math.max(edgeMin(), state.edgeLength)
  const requestDock = action=>{
    configuredLanes=edgeLanes()
    return invoke('dock_widget',{action,enabled:state.edgeAutoHide,length:edgeLength(),lanes:configuredLanes})
  }
  const dock = action=>requestDock(action)
    .catch(()=>{state.storageNotice='贴边窗口操作失败';emit()})
  function lock(enabled) {
    state.locked=enabled===true
    if (state.locked) pendingMove=null
    persisted()
    emit()
  }
  // Only non-secret view preferences and display status cross to the settings WebView.
  const send=(type,value)=>channel?.postMessage({type,value})
  const shell=action=>invoke('widget_action',{action}).catch(()=>send('notice','操作未完成，请检查本机权限'))
  async function loadSources(){
    const epoch=liveEpoch, generation=sourceGeneration
    const sources=await invoke('list_electron_sources').catch(()=>null)
    if(generation!==sourceGeneration)return
    if(epoch!==liveEpoch)return
    state.configNotice=Array.isArray(sources)?null:configFailure
    if(!Array.isArray(sources))return
    knownSources=sources
    const ids=new Set(sources.map(s=>s.id))
    for(const id of extraDisplay.keys())if(!ids.has(id))extraDisplay.delete(id)
    state.extraProviders=state.extraProviders.filter(s=>ids.has(s.id))
    state.preferences=normalizePreferences(saved.preferences && !sourceGeneration && !hasSnapshot && !state.fetchedAt ?
      {...state.preferences,order:saved.preferences.order,visible:initialVisible,collapsed:saved.preferences.collapsed}:state.preferences,
      sources.map(x=>x.id))
  }
  let openingSettings = null
  async function open(id){
    pendingDialog=id||null
    // Repeated clicks share one native creation request.
    if(openingSettings)return openingSettings
    openingSettings=invoke('open_settings').then(()=>{
      if(state.settingsNotice){state.settingsNotice=null;emit()}
      if(pendingDialog)send('dialog',pendingDialog)
    },err=>{
      pendingDialog=null
      state.settingsNotice=typeof err?.settingsError==='string' && err.settingsError.trim()
        ? err.settingsError : '无法打开设置：窗口请求失败，请重试或重启 Quota Deck'
      emit()
    }).finally(()=>{openingSettings=null})
    return openingSettings
  }
  function setDisplay(source,key,value){
    const id=source.id
    if(key)extraDisplay.set(id,{...extraDisplay.get(id),[key]:value})
    else extraDisplay.delete(id)
    const next=displayFor(source)
    const card=state.extraProviders.find(x=>x.id===id)
    if(card)card.display=next
    // chart() masks hidden plots. Keep the last drawing for instant re-enable;
    // revocation, revision changes and disconnect still invalidate it.
    persisted();chart();emit()
  }
  function adjust(key,value){
    if(key==='edgeLength') {
      if(!validLength(value)||value<edgeMin()||value===edgeLength())return
      state.edgeLength=value
      persisted()
      if(state.edgeAutoHide)void dock('configure')
      publish()
      return
    }
    if(key==='showUsageAdvice' && typeof value==='boolean') adaptive.showUsageAdvice=value
    else if(key==='deadlineMinutes' && Number.isInteger(value)&&value>=5&&value<=360) adaptive.deadlineMinutes=value
    else if(Object.hasOwn(window.QdPrefs.TUNING_RANGES,key))return patch({tuning:{[key]:value}})
    else if(Object.hasOwn(window.QdPrefs.APPEARANCE_RANGES,key))return patch({[key]:value})
    else return
    persisted();updatePlots();emit()
  }
  function weeklyView(value) {
    if(!['week','untilExpiry'].includes(value)||state.weeklyView===value)return
    state.weeklyView=value
    persisted()
    replotWeek()
  }
  function replotWeek() {
    if (!weeklyOffset && mode !== 'off' && state.preferences.rateChart !== 'off') {
      void replot().then(emit)
    } else emit()
  }
  function displayOption(key,value) {
    if(!['showWeekNav','showWeekEndpoint','balanceBackfill','floatingFooter','edgeAutoHide','edgeLeft','edgeBottom','edgePower'].includes(key))return
    const before=edgeLength()
    state[key]=value===true
    if(key==='showWeekNav' && !state.showWeekNav) {
      state.previewNextWeek=false
      // Discard even a pending page request before hiding its return path.
      if(weeklyOffset || state.charts.some(series=>series.lastWeek)) {
        weeklyOffset=0
        state.charts=state.charts.filter(series=>!series.lastWeek && !series.weekOffset)
        void replot().then(emit)
      }
    }
    if(key==='edgeAutoHide'||(state.edgeAutoHide && before!==edgeLength()))void dock('configure')
    persisted()
    emit()
  }
  async function weeklyReport(exportDialog=false){
    if(!hasSnapshot||state.disconnected||state.refreshing)return
    try {
      const {smoothMinutes,gapFactor,rateRadius}=state.preferences.tuning
      await invoke('open_weekly_report',{week:weeklyOffset||1,exportDialog,smoothMinutes,light:state.resolvedTheme==='light',weighted:{gapFactor,rateRadius}})
    } catch { state.historyNotice='无法打开用量历史';emit() }
  }
  const testing=new Set()
  function controls(){
    return window.quotaControls({state,patch,displayFor,setDisplay,modes,mode,open,shell,refresh,lock,view,version,
      edgeLength:edgeLength(),edgeMin:edgeMin(),
      toggleEdgeSource(id){
        state.edgeSources=id==='auto'?[]:state.edgeSources.includes(id)
          ?state.edgeSources.filter(key=>key!==id):[...state.edgeSources,id]
        persisted()
        emit()
      },
      weeklyView,weeklyReport,displayOption,hasSnapshot,early,connect:()=>live.click(),
      tuning:tuning(),adjust,sources:knownSources,overrides:extraDisplay,plots:extraPlots,
      setMode(next){mode=next;patch({predictRate:mode!=='off',showRecommended:mode!=='off'})},
      interval(n){state.intervalMinutes=n;persisted();schedule();emit()},
      top(v){state.alwaysOnTop=v;persisted();doWindow(w=>w.setAlwaysOnTop(v),false);emit()},
      testing,
      async test(source){
        testing.add(source.id)
        publish()
        try{
          if(source.id==='codex'){
            const config=await invoke('codex_network')
            const result=await invoke('test_codex_network',{config})
            send('codexTest',result)
            return
          }
          await invoke('test_source',{id:source.id,revision:source.revision||''})
          send('notice',source.name+' · 连接成功')
        }catch{send('notice',source.name+' · 连接失败，请核对配置与授权')}
        finally{testing.delete(source.id);publish()}
      }
    })
  }
  function nativeItems(model) {
    return model.items.filter(i=>!['balanceChart','rateChart'].includes(i.id)).map(item=>item.children?.some(c=>c.settingsOnly)?
      {...item,children:item.children.filter(c=>!c.settingsOnly)}:item)
  }
  function publish(){
    if(!channel)return
    state.resolvedTheme=state.preferences.theme==='system'?(dark.matches?'dark':'light'):state.preferences.theme
    const {model}=controls()
    send('model',model)
    const summary=[state.demo?'演示 · Quota Deck':'Quota Deck']
    for(const id of state.preferences.visible){
      const p=state.providers[id]
      const w=p?.data?.tokenWindow||p?.data?.weeklyWindow||p?.data?.windows?.[0]
      const name=id==='glm'?'GLM':id==='codex'?'Codex':knownSources.find(x=>x.id===id)?.name
      if(!name)continue
      let value=p?.error?'离线':state.disconnected?'未连接':'…'
      if(Number.isFinite(w?.balance)){
        const source=state.extraProviders.find(s=>s.id===id)
        value='余 '+w.balance.toFixed(source?.display?.decimals??2)+' '+(source?.prepaid?.unit??'')+(p.error?'（沿用旧数据）':'')
      }else if(Number.isFinite(w?.usedPercent)){
        value=state.preferences.showRemaining?'余 '+Math.round(100-w.usedPercent)+'%':Math.round(w.usedPercent)+'%'
        const until=w.resetAt-Date.now()
        const earlyAt=id==='codex' && w.periodMs===7*86400000 && early.inWeek()?.at
        if(earlyAt)value+='，'+window.earlyReset.text.countdown(earlyAt-Date.now())
        else if(until>0)value+='，'+window.QuotaFormat.formatCountdown(until)+'后重置'
        if(p.error)value+='（沿用旧数据）'
      }
      summary.push(name+' '+value)
    }
    const payload={items:nativeItems(model),summary:summary.join(' · ').slice(0,120)}
    const signature=JSON.stringify(payload)
    if(signature!==traySignature){
      traySignature=signature
      trayQueue=trayQueue.then(()=>{if(signature===traySignature)return invoke('sync_tray',payload)}).catch(()=>{traySignature=''})
    }
  }
  if(channel)channel.onmessage=async({data:{type,value}})=>{
    if(type==='read'){
      publish()
      if(pendingDialog)send('dialog',pendingDialog)
    }else if(type==='opened')pendingDialog=null
    else if(type==='select')controls().select(value)
    else if(type==='percentTemplate'){
      if(!['used','remaining'].includes(value?.mode)||typeof value.text!=='string')return
      const text=templateText(value.text)
      if(state.percentTemplates[value.mode]===text)return
      state.percentTemplates[value.mode]=text
      persisted()
      emit()
    }else if(type==='navigate'){
      Object.assign(view,window.QdPrefs.normalizeSettingsView(value));persisted()
    }else if(type==='reset'){
      adaptive={...adaptiveDefaults};patch({tuning:window.QdPrefs.normalizeTuning()})
    }else if(type==='adjust')adjust(value.key,value.amount)
    else if(type==='changed'||type==='networkChanged'){
      // Network settings don't change provider identity or invalidate cached charts.
      if(value==='codex'||type==='networkChanged'){
        if(!state.disconnected){
          if(state.refreshing)reloadAfterRefresh=true
          else await refresh()
        }
        return
      }
      ++sourceGeneration
      if(state.refreshing&&!state.disconnected)reloadAfterRefresh=true
      if(value){
        clearExtra(value)
        chart()
        emit()
      }
      await loadSources()
      persisted()
      if(!state.disconnected&&!state.refreshing)await refresh()
      else emit()
    }
  }
  window.quotaDeck = {
    state: async()=>snapshot(),
    subscribe: listener=>{listeners.add(listener);return()=>listeners.delete(listener)},
    weeklyView, stepWeek, replotWeek,
    async contextMenu(){
      const items=nativeItems(controls().model)
      try { await invoke('widget_menu',{items}) } catch { await open() }
    },
    lock, refresh, preferences:patch, openSettings:()=>open(), onAppearance:()=>{},
    configureProvider(id) {
      if(id==='glm'||knownSources.some(source=>source.id===id))return open(id)
    },
    openExtraWebsite(id) {
      if(id==='glm'){void shell('glm');return}
      const s=state.extraProviders.find(x=>x.id===id && x.hasWebsite)
      if(s) void invoke('open_extra_website',{id:s.id,revision:s.revision}).catch(()=>{})
    },
    async onDock(listener){
      if(!appWindow?.listen)return
      await appWindow.listen('quota-dock',e=>listener(e.payload))
      if(state.edgeAutoHide)await dock('configure')
    },
    expandDock(){void dock('expand')},
    moveStart(){pendingMove={armed:true, attempts:0, docked:state.edgeAutoHide}},
    resizeStart(edge){
      pendingMove=null
      if (Object.hasOwn(directions,edge)) doWindow(w=>w.startResizeDragging(directions[edge]))
    },
    gestureStep(){
      const move=pendingMove
      if(!move?.armed || state.locked || !appWindow || move.docked!==state.edgeAutoHide)return
      move.armed=false
      move.attempts++
      // Only another held pointermove can retry. Never dispatch from a late
      // Promise handler, on missing confirmation, or after a successful move.
      const request=requestDock('drag')
      void request.catch(()=>{
        if(move!==pendingMove || state.locked || move.docked!==state.edgeAutoHide)return
        if(move.attempts===1)move.armed=true
        else if(move.docked){state.storageNotice='贴边窗口操作失败';emit()}
      })
    },
    gestureEnd(){pendingMove=null},
  }
  // The Win32 sizing overlay consumes its own hover events, outside the DOM.
  void appWindow?.listen?.('quota-native-resize-hover', ({payload}) => {
    document.body.classList.toggle('native-resize-hover', payload === true)
  })?.then(() => invoke('watch_resize_hover')).catch(() => {})
  doWindow(w=>w.setAlwaysOnTop(state.alwaysOnTop),false)
  void appWindow?.listen?.('quota-action',async e=>{
    if(e.payload.endsWith(':test'))await open()
    await controls().select(e.payload)
  })?.catch(()=>{})
  // Native tray refresh uses the same path as the button; disconnected sessions stay offline.
  void appWindow?.listen?.('quota-tray-refresh', refresh)?.catch(()=>{})
  // This clock never requests fresh quotas.
  window.setInterval?.(() => {
    const p = state.preferences
    if (state.disconnected || !hasSnapshot || state.refreshing) return
    const jobs = []
    if (p.balanceChart!=='off' || (p.rateChart!=='off' && p.showRecommended && mode!=='off')) jobs.push(replot())
    if (extraPlots.size && p.rateChart!=='off' && p.showRecommended) jobs.push(replotSuppliers())
    if (jobs.length) void Promise.all(jobs).then(emit)
  },60000)
  dark.addEventListener('change',emit)
  note.hidden=true
  // Fixture data is available only on an explicit native smoke launch.
  window.addEventListener('DOMContentLoaded', async () => {
    if(!invoke||liveEpoch)return
    const smokeMode=await invoke('smoke_test').catch(()=>null)
    if (smokeMode===null) {
      state.storageNotice='无法校验启动模式，已保持断开'
      emit()
      return
    }
    if(!smokeMode) {
      version=await window.__TAURI__.app?.getVersion?.().catch(()=>null) || version
      await loadSources()
      emit()
      if(!liveEpoch&&state.disconnected)await toggleLive()
      return
    }
    state.demo = true
    state.preferences.visible = ['glm','codex']
    live.disabled = true
    await refresh()
    requestAnimationFrame(() => {
      if (document.getElementById('cards').children.length === 2)
        void invoke('renderer_ready').catch(()=>{})
    })
  })
})()
