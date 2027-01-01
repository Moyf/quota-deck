'use strict'
// Keep menu order, source names and the folded tab in sync, even during a reconnect.
window.quotaEdgeOptions = function (state,sources) {
  const options = new Map()
  for (const id of state.preferences.order) {
    if (!state.preferences.visible.includes(id)) continue
    const source=sources.find(x=>x.id===id)
    const name=id==='codex'?'OpenAI Codex':id==='glm'?'GLM Coding Plan':source?.name
    if (!name) continue
    const data=state.providers[id]?.data
    const slots=id==='glm'
      ? ['tokenWindow','weeklyWindow'].filter(key=>data?.[key]).map(key=>({id:key}))
      : source?.viewSlots??data?.windows??[]
    const add=(key,metric)=>{
      const short=id==='codex'?'Codex':id==='glm'?'GLM':name
      options.set(key,{id:key,label:name+'（'+metric+'）',checked:state.edgeSources.includes(key),
        caption:short+(metric==='余额'?'':' '+({'周额度':'周','5 小时':'5h'}[metric]??metric))})
    }
    for (const slot of slots) {
      if (!slot.id) continue
      const reading=data?.windows?.find(w=>w.id===slot.id)??data?.[slot.id]
      const label=slot.id==='primary'&&source?.prepaid?'余额':
        source&&slot.label?slot.label:
        reading?.periodMs===7*86400000||slot.id==='weeklyWindow'?'周额度':
        reading?.periodMs===5*3600000||slot.id==='tokenWindow'?'5 小时':
        slot.label||'额度'
      add(id+':'+slot.id,label)
    }
    for (const key of state.edgeSources)
      if (key.startsWith(id+':')&&!options.has(key)) add(key,'暂无数据')
  }
  return [...options.values()]
}
// The settings page and tray consume one menu tree. Only opaque action IDs
// cross window boundaries. Rebuild before dispatch to recheck current state.
window.quotaControls = function (host) {
  const { state:s, patch, displayFor, setDisplay, modes, setMode, open, shell, refresh, interval, top, lock }=host
  const { THEMES, CHART_HEIGHTS, DAILY_USAGE_MODES, FONT_SIZES, CARD_OPACITIES,
    TUNING_RANGES, APPEARANCE_RANGES, appearanceValues }=window.QdPrefs
  const en = /^en/i.test(window.document?.documentElement?.lang)
  const actions=new Map()
  const item=(id,label,fn,enabled=true)=>{ if(enabled) actions.set(id,fn); return {key:id,id,label,enabled} }
  const group=(id,label,children)=>({id,label,children,enabled:true})
  const check=(id,label,checked,fn,enabled=true)=>({...item(id,label,fn,enabled),type:'checkbox',checked})
  const toggle=(key,label)=>check(key,label,s.preferences[key],()=>patch({[key]:!s.preferences[key]}))
  const radios=(key,values,value,fn)=>Object.entries(values).map(([id,label])=>({
    ...item(key+':'+id,label,()=>fn(id)),id,type:'radio',checked:id===String(value)
  }))
  const choose=(id,label,values)=>group(id,label,radios(id,values,s.preferences[id],v=>patch({[id]:v})))
  const named=items=>Object.fromEntries(Object.entries(items).map(([id,p])=>[id,p.label]))
  const p=s.preferences, mode=host.mode, tuning=host.tuning
  const icons={left:'◧',right:'◨',top:'⬒',bottom:'⬓'}
  function edgeDirection(){
    const metric=p.showRemaining?'余量':'用量'
    const axis=(key,label,values,selected,change)=>group(key,label,
      radios(key,values,selected,change).map(option=>({...option,symbols:icons[option.id]})))
    return group('edgeDirection','进度条方向',[
      axis('edgeHorizontal','横向进度条',{left:metric+'靠左',right:metric+'靠右'},
        s.edgeLeft?'left':'right',id=>host.displayOption('edgeLeft',id==='left')),
      axis('edgeVertical','竖向进度条',{top:metric+'靠上',bottom:metric+'靠下'},
        s.edgeBottom?'bottom':'top',id=>host.displayOption('edgeBottom',id==='bottom'))
    ])
  }
  const ids=[['glm','GLM Coding Plan'],['codex','OpenAI Codex'],...host.sources.map(x=>[x.id,x.name])]
  function edgeSource(){
    const options=window.quotaEdgeOptions(s,host.sources)
    const auto={id:'auto',label:'自动',checked:!options.some(option=>option.checked)}
    return group('edgeSource','选择数据源',[auto,...options].map(({id,label,checked})=>({
      ...check('edgeSource:'+id,label,checked,()=>host.toggleEdgeSource(id)),id
    })))
  }
  const testConnection=source=>{
    const pending=host.testing.has(source.id)
    const label=s.observer?'请在采集端测试连接':pending?'测试中…':'测试连接'
    const enabled=!pending&&!s.observer&&!s.refreshing&&
      (source.id==='glm'||source.id==='codex'||(source.saved&&!source.needsReview))
    return {...item(source.id+':test',label,()=>host.test(source),!!enabled),id:'test'}
  }
  const visible=(id,label)=>check('visible-'+id,label,p.visible.includes(id),()=>patch({
    visible:p.visible.includes(id)?p.visible.filter(k=>k!==id):[...p.visible,id]
  }),!p.visible.includes(id)||p.visible.length>1)
  const statuses={}
  for(const [id] of ids) {
    const provider=s.providers[id]
    const source=host.sources.find(x=>x.id===id)
    const error=provider?.error
    if(source?.loopback && typeof error==='string' && /^(本机采集|无法连接本机采集器)/.test(error)){
      const reason=error.replace(/；显示上次成功数据$/, '')
      const previous=provider.stale && provider.data && provider.dataAt
      statuses[id]={kind:'error',text:previous ? reason+' · 上次 '+window.QuotaFormat.formatDateTime(provider.dataAt) : reason}
      continue
    }
    statuses[id]=error ? {kind:'error',text:/401|认证/.test(error)?'认证失败':/密钥|Key/.test(error)?'请检查 API Key':
      /429/.test(error)?'请求过于频繁':/超时/.test(error)?'请求超时':/登录/.test(error)?'请重新登录':'查询失败，请检查配置'} :
      provider?.data ? {kind:'ok',text:'已连接',updated:provider.dataAt?window.QuotaFormat.formatClock(provider.dataAt):null} :
      source?.needsReview?{kind:'error',text:'请核对地址并重新授权'}:
      {kind:'idle',text:source&&!source.saved?'待授权':s.disconnected?'未连接':s.refreshing?'连接中…':'等待刷新'}
  }
  const notices=[s.settingsNotice,s.configNotice,s.historyNotice,s.chartNotice,s.storageNotice].filter(Boolean)
  for(const [id,label] of [['glm','GLM'],['codex','Codex']]){
    const error=s.providers[id]?.error
    if(typeof error!=='string'||!error||(id==='glm'&&window.QuotaFormat.isGlmKeyError(error)))continue
    notices.push(label+'：'+(error.length>48?error.slice(0,48)+'…':error))
  }
  const reportEnabled=!s.disconnected&&!s.refreshing&&host.hasSnapshot
  const items=[
    s.disconnected?{...item('connect','连接',host.connect,!s.demo&&!s.refreshing),id:'refresh'}:
      item('refresh','立即刷新',refresh,!s.refreshing),
    group('interval','刷新间隔',radios('interval',Object.fromEntries([1,5,10,30].map(n=>[n,n+' 分钟'])),s.intervalMinutes,id=>interval(Number(id)))),
    group('visible','显示供应商',ids.map(([id,label])=>visible(id,label))),
    group('codex','Codex',[{...visible('codex','显示'),id:'codexVisible'},toggle('codexDaily','按天显示'),
      group('weeklyView',en?'Week view endpoint':'周视图终点',radios('weeklyView',
        en?{week:'End of week',untilExpiry:'Before reset'}:{week:'整周结束',untilExpiry:'重置前'},s.weeklyView,host.weeklyView)),
      check('showWeekNav',en?'Show week navigation':'显示周视图切换',s.showWeekNav,()=>host.displayOption('showWeekNav',!s.showWeekNav)),
      check('showWeekEndpoint',en?'Show week endpoint':'显示周视图终点',s.showWeekEndpoint,()=>host.displayOption('showWeekEndpoint',!s.showWeekEndpoint)),
      ...host.early.actions(item,()=>shell('show')),
      item('weeklyReport','用量历史与导出…',()=>host.weeklyReport(false),reportEnabled),
      {...item('weeklyExport','导出',()=>host.weeklyReport(true),reportEnabled),settingsOnly:true}]),
    group('extra','额外供应商',[
      group('provider-codex','OpenAI Codex',[
        {...item('codex:configure',s.observer?'请在采集端设置网络':'网络设置',()=>open('codex'),!s.observer),id:'configure'},
        testConnection({id:'codex',name:'OpenAI Codex'})
      ]),
      item('openConfig','打开配置文件',()=>shell('config')),
      ...[{id:'glm',name:'GLM Coding Plan'},...host.sources].map(source=>{
        const {id,name}=source
        const option=(key,label,fn,enabled)=>({...item(id+':'+key,label,fn,enabled),id:key})
        const view=displayFor(source)
        const plots=host.plots.get(id)??[]
        const hasCycle=plots.some(plot=>plot.naturalDay)
        const natural=host.overrides.get(id)?.naturalDay===true || !hasCycle
        const range=(key,label,values)=>group(key,label,radios(id+':'+key,values,view[key],
          value=>setDisplay(source,key,value)))
        const period=(key,label,active,enabled)=>({
          ...option('period:'+key,label,()=>setDisplay(source,'naturalDay',key==='day'),enabled),
          type:'radio',checked:active
        })
        return group('provider-'+id,name,[
          option('configure',id==='glm'?'配置 API':'配置 API 与管理',()=>open(id)),
          ...(source.loopback ? [] : [option('network',s.observer?'请在采集端设置网络':'网络设置',()=>open({
            id,name,revision:source.revision??'',authorized:id==='glm'||(source.saved&&!source.needsReview)
          }),!s.observer)]),
          testConnection(source),
          ...(id==='glm'?[toggle('showMcp','显示 MCP')]:[
            ...(source.prepaid?[
              group('decimals','小数位数',radios(id+':decimals',
                Object.fromEntries([0,1,2,3,4,5,6].map(n=>[n,n+' 位'])),view.decimals,
                value=>setDisplay(source,'decimals',Number(value)))),
              range('range','图表范围',{week:'周',around:'±周',month:'月'}),
              ...(view.range==='week'?[range('weekStart','起始日期',
                {rolling:'滚动',mon:'一',tue:'二',wed:'三',thu:'四',fri:'五',sat:'六',sun:'日'})]:[]),
              ...(view.range==='month'?[range('monthRange','月份范围',{calendar:'自然月',around:'±15 天'})]:[]),
              check(id+':daily','按天分隔',view.daily,()=>setDisplay(source,'daily',!view.daily))
            ]:[
              group('chartPeriod','图表周期',[
                period('cycle','重置周期',!natural,hasCycle),
                period('day','自然日',natural,true)
              ]),
              check(id+':daily',natural?'按天分隔（仅限重置周期）':'按天分隔',
                !natural && view.daily,()=>setDisplay(source,'daily',!view.daily),!natural)
            ]),
            ...[['balance','余额线'],['rate','消耗线']].map(([key,label])=>
              check(id+':'+key,label,view[key],()=>setDisplay(source,key,!view[key]))),
            option('reset','恢复视图默认设置',()=>setDisplay(source,null),host.overrides.has(id))
          ])
        ])
      })
    ]),
    group('appearance','外观',[choose('theme','主题',THEMES),choose('fontSize','字号',named(FONT_SIZES)),choose('cardOpacity','卡片不透明度',named(CARD_OPACITIES)),
      group('barMode','额度进度条',radios('barMode',{used:'用量模式',remaining:'余量模式'},
        p.showRemaining?'remaining':'used',mode=>patch({showRemaining:mode==='remaining'}))
        .map(option=>({...option,trailingIcon:option.id==='used'?icons.left:icons.right})))]),
    group('balanceChart','余额趋势图',[
      ...radios('balanceChart',CHART_HEIGHTS,p.balanceChart,balanceChart=>patch({balanceChart})),toggle('showForecast','余额预测线'),
      check('backfill','回溯到 100%',s.balanceBackfill,()=>host.displayOption('balanceBackfill',!s.balanceBackfill))
    ]),
    group('rateChart','消耗速率图',[
      ...radios('rateChart',CHART_HEIGHTS,p.rateChart,rateChart=>patch({rateChart})),
      group('rateMode','未来参考线',radios('rateMode',modes,mode,setMode)),
      ...(mode==='adaptive'?[
        check('showUsageAdvice','展示用量建议',tuning.showUsageAdvice,()=>host.adjust('showUsageAdvice',!tuning.showUsageAdvice))]:[]),
      choose('dailyUsageMode','每日消耗量',DAILY_USAGE_MODES),toggle('rateLogScale','对数坐标')
    ]),
    group('window','窗口',[
      check('floatingFooter','状态栏悬浮显示',s.floatingFooter,()=>host.displayOption('floatingFooter',!s.floatingFooter)),
      check('locked','锁定窗口',s.locked,()=>{lock(!s.locked);shell('show')}),
      check('alwaysOnTop','始终置顶',s.alwaysOnTop,()=>top(!s.alwaysOnTop)),
      item('layout','重置窗口布局',()=>{lock(false);shell('reset')})
    ]),
    group('edge','贴边模式',[
      check('edgeAutoHide','启用',s.edgeAutoHide,()=>host.displayOption('edgeAutoHide',!s.edgeAutoHide)),
      ...(s.edgeAutoHide?[
        edgeSource(),
        group('edgeTheme','贴边条主题',radios('edgeTheme',{standard:'标准',power:'红警电量管'},
          s.edgePower?'power':'standard',id=>host.displayOption('edgePower',id==='power'))),
        edgeDirection(),
        {id:'edgeLength',label:'贴边条长度',settingsOnly:true}
      ]:[])
    ]),
    item('addSource','新增供应商',()=>open('@new')),
    item('settings','设置…',()=>open()),
    ...notices.map(label=>({label,enabled:false})),
    item('hide','隐藏窗口',()=>shell('hide')),
    item('quit','退出',()=>shell('quit'))
  ]
  const model={items,statuses,refreshing:s.refreshing,theme:s.resolvedTheme,
    supplierSettings:Object.fromEntries(ids.map(([id,name])=>[id,{
      name,revision:host.sources.find(x=>x.id===id)?.revision,readOnly:s.observer,
      authorized:id==='glm'||host.sources.some(x=>x.id===id&&x.saved&&!x.needsReview)
    }])),
    ...host.view,version:host.version,repositoryUrl:'https://github.com/Moyf/quota-deck',
    appearance:{...appearanceValues(p),edgeLength:host.edgeLength},percentTemplates:s.percentTemplates,
    ranges:{...APPEARANCE_RANGES,cardOpacity:{...APPEARANCE_RANGES.cardOpacity,sliderStep:5},edgeLength:{initial:Math.max(96,host.edgeMin),min:host.edgeMin,max:Number.MAX_SAFE_INTEGER,sliderMax:400,unit:'px',
      hint:'左右贴边时调节每条的高度，上下贴边时调节每条的宽度。可以输入超过 400 的整数，实际长度不超过屏幕工作区。'}},tuning,
    tuningRanges:{...TUNING_RANGES,deadlineMinutes:{label:'临期平顶时长',initial:60,min:5,max:360,unit:'分钟'}}}
  return {model,select:key=>actions.get(key)?.()}
}
