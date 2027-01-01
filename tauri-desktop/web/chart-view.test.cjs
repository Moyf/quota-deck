const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const window = { QuotaFormat:require('../../desktop/quota-format.js') }
function createElement() {
  return {
    children:[], textContent:'',
    append(el){this.children.push(el); this.textContent+=el.textContent},
    replaceChildren(el){this.children=[el]; this.textContent=el.textContent}
  }
}
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'chart-view.js'),'utf8'), {window,document:{createElement}})
const charts = window.quotaCharts, hour = 3600000, week = 168*hour

test('balance and rate grids follow interior bar boundaries through refreshes and range changes',()=>{
  const plot = () => ({
    querySelector(){return this.grid},
    prepend(grid){this.grid=grid; grid.remove=()=>delete this.grid}
  })
  const plots = [plot(),plot()]
  const parent = {querySelectorAll:()=>plots}
  const svgEl = (tag,cls,attrs) => ({tag,cls,...attrs,getAttribute(k){return this[k]},setAttribute(k,v){this[k]=v}})
  const end = new Date(2026,6,8,9,17).getTime()
  for (const [duration,short] of [[week,false],[5*hour,true],[31*24*hour,false]]) {
    const segments = charts.ticks(end,duration,short)
    const positions = Array.from(segments.slice(0,-1),s=>(s.end-(end-duration))/duration*1000)
    charts.syncDividers(parent,segments,svgEl)
    for (const svg of plots) {
      assert.equal(svg.grid.cls,'chart-dividers')
      assert.deepEqual(svg.grid.d.split('M').slice(1).map(parseFloat),positions)
      assert.equal(svg.grid['vector-effect'],'non-scaling-stroke')
    }
    const first = plots[0].grid
    plots[1] = plot()
    charts.syncDividers(parent,segments,svgEl)
    assert.equal(plots[0].grid,first)
    assert.equal(plots[1].grid.d,first.d)
  }
  charts.syncDividers(parent,[],svgEl)
  assert.ok(plots.every(svg=>!svg.grid))
})

test('balance markers distinguish observations, scheduled dates and gaps without claiming coupon use',()=>{
  const t = new Date(2026,11,15,0,3).getTime()
  const markers = []
  function render(event) {
    charts.balanceEvents({append:m=>markers.push(m)}, {start:t-hour,end:t,
      resets:[{fromTime:t-300000,t,from:73,to:100,...event}]}, ()=>1000, v=>100-v,
      ()=>({style:{},dataset:{},classList:new Set(),
        setAttribute(k,v){this[k]=v}}))
    return markers.at(-1)
  }
  const full = render({kind:'restored'})
  assert.match(full.dataset.tooltip,/12-15 00:03 观测到重置\n73% → 100%（\+27%）/)
  assert.equal(full.style.height,'27%')
  assert.equal(full['aria-label'],full.dataset.tooltip)
  const reset = render({kind:'scheduled',due:t-240000,from:90,to:85})
  assert.match(reset.dataset.tooltip,/周期重置\n90% → 85%\n原定重置时间 12-14 23:59/)
  assert.equal(reset.style.height,'0%')
  const gap = render({kind:'rise',gap:true})
  assert.match(gap.dataset.tooltip,/12-14 23:58 至 12-15 00:03 期间缺测\n额度回升/)
  assert.equal(gap.style.height,'0%')
  assert.ok(gap.classList.has('event-gap'))
  assert.ok(render({kind:'rise',to:74}).classList.has('event-small'))
  assert.match(render({kind:'earlyCycle'}).dataset.tooltip,/提前进入新周期/)
  assert.match(render({kind:'newCycle',gap:true}).dataset.tooltip,/缺测\n进入新周期/)
  render({kind:'rise',t:t+1})
  assert.equal(markers.length,6)
  for(const m of markers) assert.doesNotMatch(m.dataset.tooltip,/用券|重置券/)
})

test('rate gaps have separate vertical markers and isolated readings stay dots',()=>{
  const a=[[0,1],[hour,4]], single=[[hour+60000,11]], b=[[2*hour,3],[3*hour,0]]
  const runs=[a,single,b], before=structuredClone(runs)
  const x=t=>t/hour, y=v=>10-v
  assert.equal(charts.rateGapEdges(runs,x,y),'M1 6 V10 M2 7 V10')
  const first=[[0,4]], last=[[4*hour,9]]
  assert.equal(charts.rateGapEdges([first,last],x,y),'')
  assert.equal(charts.rateGapEdges([a],x,y),'')
  assert.equal(charts.rateGapEdges([first,b,last],x,y),'M2 7 V10 M3 10 V10')
  assert.deepEqual(runs,before)
})

test('weekly header is conditional, and consumed or expired coupons never shorten the next cycle',()=>{
  const win={periodMs:week,resetAt:week}, options={codex:true,credits:2,creditExpiries:[week,14*hour,10*hour]}
  assert.equal(charts.weekCutoff(win,options,6*hour),10*hour)
  assert.equal(charts.weekCutoff(win,options,10*hour),14*hour)
  assert.equal(charts.weekCutoff(win,options,14*hour),null)
  assert.equal(charts.weekCutoff(win,{...options,credits:0},6*hour),null)
  assert.equal(charts.weekCutoff({periodMs:5*hour,resetAt:11*hour},options,7*hour),null)
  assert.equal(charts.weekCutoff(win,{...options,codex:false},6*hour),null)
})
test('reset view follows the earliest valid event and falls back to the natural week',()=>{
  const win={periodMs:week,resetAt:week}, now=6*hour
  const options={codex:true,credits:1,creditExpiries:[12*hour]}
  const cutoff=charts.weekCutoff
  assert.equal(cutoff(win,{codex:true},now,8*hour),8*hour)
  assert.equal(cutoff(win,options,now,8*hour),8*hour)
  assert.equal(cutoff(win,options,now,14*hour),12*hour)
  assert.equal(cutoff(win,options,12*hour,14*hour),14*hour)
  assert.equal(cutoff(win,options,8*hour,8*hour),12*hour)
  assert.equal(cutoff(win,options,14*hour,14*hour),null)
  assert.equal(cutoff(win,{codex:true},now,week),null)
  assert.equal(cutoff(win,{...options,credits:0},now,14*hour),14*hour)
  assert.equal(cutoff(win,{...options,codex:false},now,8*hour),null)
  assert.equal(cutoff(win,{...options,series:{lastWeek:true}},now,8*hour),null)
  assert.equal(cutoff({periodMs:5*hour,resetAt:9*hour},options,now,8*hour),null)
})
test('the historical mean stops at depletion or the selected cutoff without reallocating consumption',()=>{
  const plot={start:0,end:week,projection:{start:hour,end:4*hour,depleted:true,remaining:0},
    guide:[[hour,2],[4*hour,2]],forecastRate:2,guideLabel:'预测速率（平均）'}
  const view=charts.until(plot,3*hour,'提前重置')
  assert.deepEqual(structuredClone(view.guide),[[hour,2],[3*hour,2]])
  assert.equal(view.guideLabel,plot.guideLabel)
  assert.equal(view.projection.remaining,2)
  assert.equal(view.projection.depleted,false)
  assert.deepEqual(charts.until(plot,6*hour).guide,[[hour,2],[4*hour,2]])
})

test('coupon view clips forecasts to the same endpoint without changing the underlying samples',()=>{
  const plot={start:0,end:week,projection:{start:6*hour,end:16*hour,remaining:0,depleted:true},
    forecastRate:3,balance:[[[6*hour,30]]],rate:[[[6*hour,4]]],guide:[[6*hour,4],[14*hour,2]],
    budget:{remaining:30},daily:[{used:70}]}
  const original=structuredClone(plot)
  const view=charts.until(plot,10*hour)
  assert.equal(view.start,0)
  assert.equal(view.end,10*hour)
  assert.equal(view.cutoffLabel,'券到期')
  const early=charts.until(plot,9*hour,'提前重置')
  assert.equal(early.cutoffLabel,'提前重置')
  assert.equal(early.guide.at(-1)[0],9*hour)
  assert.equal(early.projection.end,9*hour)
  assert.equal(early.naturalEnd,week)
  assert.deepEqual(structuredClone(view.guide.at(-1)),[10*hour,3])
  assert.equal(view.projection.remaining,18)
  assert.equal(view.projection.depleted,false)
  assert.equal(view.budget,null)
  assert.equal(view.rate,plot.rate)
  assert.deepEqual(plot,original)
  const target=charts.until({...plot,budget:{remaining:30,adviceActive:true,targetAt:10*hour}},10*hour)
  assert.equal(target.budget.remaining,30)
  const earlier={...plot,budget:{remaining:30,depletionAt:14*hour}}
  assert.equal(charts.until(earlier,15*hour).budget.depletionAt,14*hour)
  assert.equal(charts.until(earlier,10*hour).budget,null)
  assert.equal(charts.until(plot,17*hour).projection.depleted,true)
})
function caption(plot,now) {
  const title=createElement()
  charts.pace({firstElementChild:title},plot,now,60000)
  return title.children.map(el=>el.textContent)
}

test('pace values share one styled unit after the last number, before any time hint',()=>{
  const title=createElement(), plot={guideMode:'mean',rate:[[[hour,0]]],guide:[[hour,1],[2*hour,1]],
    end:3*hour,forecastRate:1,projection:{depleted:true,end:2*hour}}
  charts.pace({firstElementChild:title},plot,hour,60000)
  const units=()=>title.children.map(item=>item.children.find(el=>el.className==='pace-unit')?.textContent)
  assert.deepEqual(units(),[undefined,' % / h',undefined])
  charts.pace({firstElementChild:title},plot,hour+60001,60000)
  assert.deepEqual(units(),[undefined,' % / h',undefined])
})

test('recommendation captions use the same current rate as the tooltip, including between samples',()=>{
  const points=[[0,1],[hour,5],[4*hour,2]]
  const plot={start:0,end:week,guideMode:'advanced',guide:points,rate:[[[2*hour,7.9]]]}
  assert.deepEqual(caption(plot,2*hour),['实测 7.9','推荐 4.0 % / h'])
  assert.deepEqual(caption(charts.until(plot,3*hour),2*hour),['实测 7.9','推荐 4.0 % / h'])
  assert.deepEqual(caption({...plot,guideMode:'flat',guide:[[0,3.2],[4*hour,3.2]]},2*hour),['实测 7.9','推荐 3.2 % / h'])
  assert.deepEqual(caption(plot,3*hour),['实测 —','推荐 3.0 % / h'])
  assert.deepEqual(caption({...plot,guide:[]},2*hour),['实测 7.9 % / h'])
  assert.equal(charts.rateAt(points,-1),1)
  assert.equal(charts.rateAt(points,4*hour+1),2)
})

test('mean consumption captions only announce depletion inside the visible interval',()=>{
  const end=new Date(2026,11,16,23,0).getTime(), now=end-hour
  const plot={guideMode:'mean',start:now-hour,end:end+hour,guide:[[now,3.2],[end,3.2]],
    rate:[[[now,7.9]]],forecastRate:3.2,projection:{start:now,end,remaining:0,depleted:true}}
  assert.deepEqual(caption(plot,now),['实测 7.9','预测 3.2 % / h','预计 12-16 23:00 耗尽'])
  assert.deepEqual(caption(charts.until(plot,end-hour/2),now),['实测 7.9','预测 3.2 % / h'])
  assert.deepEqual(caption(charts.until(plot,end),now),['实测 7.9','预测 3.2 % / h'])
  assert.deepEqual(caption({...plot,forecastRate:0,projection:{depleted:false}},now),['实测 7.9','预测 0.0 % / h'])
})

test('a shortened adaptive forecast uses the duration-weighted mean of the visible guide',()=>{
  const plot={start:0,end:week,guideMode:'adaptive',rate:[[[hour,1]]],
    budget:{meanPerHour:0.5,targetAt:4*hour,depletionAt:null,adviceActive:false},
    guide:[[hour,1],[2*hour,3],[6*hour,3],[week,0]]}
  assert.deepEqual(caption(plot,hour),['实测 1.0','预测 0.5 % / h'])
  const view=charts.until(plot,4*hour,'提前重置')
  assert.deepEqual(caption(view,hour),['实测 1.0','预测 2.7 % / h'])
  assert.equal(view.budget,null)
  assert.equal(plot.budget.meanPerHour,0.5)
})

test('coupon caption keeps the gold depletion time, separate from the green projection',()=>{
  const depletionAt=new Date(2026,11,16,23,0).getTime()
  const render=budget=>caption({budget,cutoffLabel:'券到期',guide:[[hour,1],[2*hour,3]],
    rate:[[[hour,3]]],projection:{end:depletionAt-hour}},hour).slice(1)
  assert.deepEqual(render({meanPerHour:2,depletionAt,targetAt:depletionAt+hour}),['预测 2.0 % / h','预计 12-16 23:00 耗尽'])
  assert.deepEqual(render({meanPerHour:2}),['预测 2.0 % / h'])
  assert.deepEqual(render({meanPerHour:2,depletionAt,targetAt:depletionAt-hour,adviceActive:true}),['预测 2.0 % / h'])
  assert.equal(charts.guidance({depletionAt,targetAt:depletionAt-hour}), '')
  assert.match(charts.guidance({depletionAt,targetAt:depletionAt-hour,adviceActive:true}), /建议.*22:00/)
  assert.deepEqual(render(null),[])
})
test('the rate scale is stable for minor changes and separate between views',()=>{
  const plot={id:'weekly',start:0,end:week}
  assert.equal(charts.axis(plot,17),20)
  assert.equal(charts.axis(plot,14),20)
  assert.equal(charts.axis({...plot,end:12*hour},14),15)
  assert.equal(charts.axis(plot,5),5)
  const hours=charts.ticks(6*hour,5*hour,true)
  assert.equal(hours[0].start,hour)
  assert.equal(hours.at(-1).end,6*hour)
})

test('clock labels align with separators, retain the active tick and fit partial hours on resize',()=>{
  const browser={QuotaFormat:window.QuotaFormat}
  let resize, width=1752
  class ResizeObserver { constructor(fn){resize=fn} observe(){} }
  const classNames=()=>{const names=new Set(); names.contains=names.has; return names}
  const document={createElement:()=>({style:{},classList:classNames(),getBoundingClientRect:()=>({width:36})})}
  const row={classList:classNames(),replaceChildren(...children){this.children=children},
    getBoundingClientRect:()=>({width})}
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'chart-view.js'),'utf8'),
    {window:browser,document,ResizeObserver})
  const start=new Date(2026,11,26,7,3).getTime(), end=new Date(2026,11,27,8).getTime()
  const segments=charts.ticks(end,end-start,true)
  assert.ok(segments.every(t=>t.clock))
  assert.ok(charts.ticks(end,37*hour,true).every(t=>!t.clock))
  assert.ok(charts.ticks(end,5*hour,false).every(t=>!t.clock))
  browser.quotaCharts.clockLabels(row,segments,start+6*hour)
  const visible=()=>row.children.filter(l=>!l.style.visibility)
  const left=l=>parseFloat(l.style.left)*width/100+parseFloat(l.style.transform.slice(11))
  assert.deepEqual(visible().map(l=>l.textContent),['07:03','08:00','12:00','16:00','20:00','00:00','04:00','08:00'])
  assert.equal(left(row.children[0]),0)
  assert.equal(left(row.children.at(-1))+36,width)
  for(let i=1;i<segments.length;i++) {
    assert.ok(Math.abs(left(row.children[i])+18-width*(segments[i-1].end-start)/(end-start))<0.01)
  }
  width=190
  resize()
  assert.ok(visible().length<row.children.length)
  assert.equal(visible().find(l=>l.classList.has('is-today')).textContent,'12:00')
  assert.ok(visible().every((l,i,a)=>!i || left(l)-left(a[i-1])>=40))
  width=1752
  resize()
  assert.equal(visible().length,8)
})

test('weekly endpoint buttons use short labels and dispatch only changes',()=>{
  for(const [lang,labels] of [['zh-CN',['整周','重置前']],['en',['Full week','Before reset']]]) {
    const calls=[]
    const document={documentElement:{lang},createElement:()=>({children:[],setAttribute(){},
      append(child){this.children.push(child)},addEventListener(type,fn){this[type]=fn},matches:()=>false})}
    const browser={document,quotaDeck:{weeklyView:key=>calls.push(key)}}
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'chart-view.js'),'utf8'),{window:browser,document})
    const buttons=browser.quotaCharts.switcher('week').children
    assert.deepEqual(buttons.map(b=>b.textContent),labels)
    for(const b of buttons)b.click()
    assert.deepEqual(calls,['untilExpiry'])
  }
})

test('reset cycles use local midnight and shorten dates only beyond ten elapsed days',()=>{
  const day=24*hour, end=new Date(2026,0,9,12).getTime()
  const ten=charts.ticks(end,10*day,false)
  assert.equal(ten.length,11)
  assert.equal(ten.at(-1).label,'01-09')
  assert.equal(charts.ticks(end,10*day+1,false).at(-1).label,'09')
  const month=charts.ticks(end,31*day,false)
  assert.equal(month.length,32)
  assert.equal(month[0].start,end-31*day)
  assert.equal(month.at(-1).end,end)
  assert.ok(month.every(d=>/^\d{2}$/.test(d.label)))
  assert.ok(month.slice(1).every((d,i)=>new Date(d.start).getHours()===0 && month[i].end===d.start))
  assert.equal(month[month.findIndex(d=>d.label==='01')-1].label,'31')
  assert.ok(charts.ticks(end,366*day,false).length>=366)
})

test('compact dates preserve today and avoid collisions at partial days and after a resize',()=>{
  const browser={QuotaFormat:window.QuotaFormat}
  let resize
  class ResizeObserver { constructor(fn){resize=fn} observe(){} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'chart-view.js'),'utf8'),
    {window:browser,ResizeObserver,getComputedStyle:()=>({fontSize:'10px'})})
  let scale=1, compact=false
  const children=[0,1,21,41,61].map((left,i)=>({
    classList:{contains:()=>i===2},style:{},
    getBoundingClientRect:()=>({left:left*scale,width:(i===0||i===4?1:20)*scale})
  }))
  const row={children,classList:{contains:()=>compact,add(){compact=true}},
    getBoundingClientRect:()=>({width:62*scale,left:0,right:62*scale})}
  const visible=()=>children.flatMap((day,i)=>day.style.visibility==='hidden'?[]:[i])
  browser.quotaCharts.fitDates(row)
  assert.deepEqual(visible(),[1,2,3])
  scale=0.4
  resize()
  assert.deepEqual(visible(),[2])
  scale=3
  resize()
  assert.deepEqual(visible(),[0,1,2,3,4])
})

test('weekly heading arrows flank the label and disable at the history limits',()=>{
  const calls=[]
  const document={createElement:()=>({dataset:{},children:[],setAttribute(){},
    append(...children){this.children.push(...children)},addEventListener(type,fn){this[type]=fn}})}
  const browser={quotaDeck:{stepWeek:step=>calls.push(step)}}
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'chart-view.js'),'utf8'),{window:browser, document})
  assert.equal(browser.quotaCharts.switcher('untilExpiry').children[1].textContent,'重置前')
  const nav=browser.quotaCharts.weekNav
  const win={periodMs:week,resetAt:week*4,label:'每周'}
  assert.equal(nav({...win,periodMs:5*hour},{codex:true},2),null)
  assert.equal(nav(win,{codex:false},2),null)
  for(const offset of [0,1,2]){
    const [left,text,right]=nav(win,{codex:true,series:{weekOffset:offset}},2).children
    assert.equal(text,['本周','上周','2 周前'][offset])
    assert.equal(left.disabled,offset===2)
    assert.equal(right.disabled,false)
    if(!left.disabled)left.click()
    if(!right.disabled)right.click()
  }
  const [older,latest,future]=nav({},{historyOnly:true},2).children
  assert.equal(latest,'最近记录周')
  assert.equal(older.disabled,false)
  assert.equal(future.disabled,true)
  const [back,title,forward]=nav(win,{codex:true},0,true).children
  assert.equal(title,'下周')
  assert.equal(back.disabled,false)
  assert.equal(forward.disabled,true)
  back.click()
  assert.deepEqual(calls,[1,-1,1,-1,-1,1])
})

test('the weekly origin shows only its inferred start, including in the shortened view',()=>{
  const start = new Date(2026,11,15,8,7,23).getTime()
  const series = {start,end:start+week,weekOffset:0,guide:[],
    resets:[{kind:'restored',t:start-7*60000,from:23,to:100}],
    cycleMarkers:[{kind:'cycleStarted',t:start}]}
  for(const view of [series,charts.until(series,start+hour)]){
    const nodes=[]
    charts.balanceEvents({append:m=>nodes.push(m)},view,t=>(t-start)/week*1000,()=>0,
      ()=>({style:{},dataset:{},classList:new Set(),setAttribute(k,v){this[k]=v}}))
    assert.equal(nodes.length,1)
    assert.equal(nodes[0].style.left,'0%')
    assert.equal(nodes[0].tabIndex,0)
    assert.equal(nodes[0]['aria-label'],'12-15 08:07:23 启动新周期（推算）\n首次调用后开始计时')
  }
})

test('the short window still hides a plain cycle start exactly at the time axis origin',()=>{
  const start=Date.UTC(2026,11,15)
  function render(kind,t,plotAt=t){
    const nodes=[]
    charts.balanceEvents({append:m=>nodes.push(m)}, {start,end:start+hour,resets:[],
      cycleMarkers:[{kind,t,plotAt}]}, ()=>0, ()=>0,
      ()=>({style:{},dataset:{},classList:new Set(),setAttribute(){}}))
    return nodes
  }
  assert.equal(render('cycleStarted',start).length,0)
  assert.equal(render('cycleStarted',start,start+1).length,0)
  assert.match(render('cycleStarted',start+1,start)[0].dataset.tooltip,/启动新周期（推算）/)
  for(const kind of ['cycleStartedEarly','cycleHandoff','cycleEnded']){
    assert.equal(render(kind,start)[0].tabIndex,0)
  }
})

test('confirmed cycle markers use official boundary time without inventing balance or double-drawing a shared boundary',()=>{
  const start = new Date(2026,11,15,8).getTime(), next = start + 3*60000
  const markers = [], at = start - 500
  charts.balanceEvents({append:m=>markers.push(m)}, {start,end:start+hour,resets:[],cycleMarkers:[
    {kind:'cycleHandoff',t:at,endedAt:start,plotAt:start},
    {kind:'cycleStartedEarly',t:next},{kind:'cycleStarted',t:start-1500},
    {kind:'cycleEnded',t:next+60000},{kind:'cycleStarted',t:next+60000}
  ]}, t=>(t-start)/60000*100, ()=>{throw Error('not a balance measurement')},
  ()=>({style:{},dataset:{},classList:new Set(),setAttribute(k,v){this[k]=v}}))
  assert.equal(markers.length,3)
  assert.match(markers[0].dataset.tooltip,/08:00:00\.000 · 旧周期结束\n.*07:59:59\.500 启动新周期（推算）\n首次调用后开始计时$/)
  assert.equal(markers[0].style.left,'0%')
  assert.match(markers[1].dataset.tooltip,/08:03 · 周期内重置／启动新周期（推算）\n首次调用后开始计时$/)
  assert.equal(markers[1].style.left,'30%')
  assert.equal(markers[1].style.height,'0%')
  assert.match(markers[2].dataset.tooltip,/08:04 · 旧周期结束／启动新周期（推算）\n首次调用后开始计时$/)
})

test('a recovery and inferred start share one accessible marker only while their hit boxes overlap',()=>{
  const t = new Date(2026,11,15,7,26).getTime()
  function render(minutes, kind='inCycleReset', from=73, lang='zh-CN', to=100, previous=false) {
    let resize
    class ResizeObserver {
      constructor(callback) { resize = width => callback([{contentRect:{width,height:52}}]) }
      observe() {}
    }
    const document = {documentElement:{lang}}
    const browser = {QuotaFormat:window.QuotaFormat,document}
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'chart-view.js'),'utf8'),{window:browser,document,ResizeObserver})
    const nodes = []
    const end = previous ? t+minutes*60000 : t-hour+week
    browser.quotaCharts.balanceEvents({append:m=>nodes.push(m)}, {start:end-week,end,weekOffset:previous?1:null,
      resets:[{kind,t,from,to}], cycleMarkers:[{kind:'cycleStarted',t:t+minutes*60000}]},
      at => (at-end+week)/week*1000, v=>97-.94*v, ()=>({style:{},dataset:{},
        classList:{add(){},toggle(k,on){this[k]=on}},setAttribute(k,v){this[k]=v}}))
    resize?.(360)
    return {nodes,resize}
  }
  const {nodes:[cycle,reset],resize} = render(29)
  assert.equal(cycle.hidden,true)
  assert.equal(reset['aria-label'],'12-15 07:26 观测到重置\n73% → 100%（+27%）\n\n12-15 07:55 启动新周期（推算）\n首次调用后开始计时')
  assert.equal(reset.dataset.tooltip,reset['aria-label'])
  assert.equal(reset.tabIndex,0)
  resize(4500)
  assert.equal(cycle.hidden,false)
  assert.doesNotMatch(reset.dataset.tooltip,/周期/)
  resize(240)
  assert.equal(cycle.hidden,true)
  assert.equal(render(120).nodes[0].hidden,true)
  assert.ok(!render(480).nodes[0].hidden)
  assert.ok(!render(29,'rise').nodes[0].hidden)
  assert.ok(!render(29,'restored',10,'zh-CN',40).nodes[0].hidden)
  assert.match(render(29,'restored',null).nodes[1].dataset.tooltip,/— → 100%\n/)
  assert.match(render(29,'restored',84,'en').nodes[1].dataset.tooltip,/Reset observed\n84% → 100% \(\+16%\)\n\n.*New cycle starts \(estimated\)/)
  assert.equal(render(0).nodes[0].hidden,true)
  const [start,refill] = render(7,'inCycleReset',20,'zh-CN',100,true).nodes
  assert.equal(start.style.left,'100%')
  assert.equal(start.hidden,true)
  assert.equal(refill['aria-label'],'12-15 07:26:00 观测到重置\n20% → 100%（+80%）\n\n12-15 07:33:00 启动新周期（推算）\n首次调用后开始计时')
})
