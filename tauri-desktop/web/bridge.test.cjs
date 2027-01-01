const assert=require('node:assert/strict')
const fs=require('node:fs')
const vm=require('node:vm')
const { execFileSync }=require('node:child_process')
const { test }=require('node:test')
const path=require('node:path')
const cwd=path.resolve(__dirname,'..')
execFileSync(process.execPath,['prepare.mjs'],{cwd})
const read=file=>fs.readFileSync(path.join(cwd,file),'utf8')
const { buildSeries }=require('../../desktop/quota-history.cjs')
const { samplesFrom }=require('../../desktop/quota-history.cjs')
const HOUR=3600000
function earlyFixture(now=Date.UTC(2026,11,19,10), globals={}) {
  const timers=new Map(), module={exports:{}}
  const clock={now}
  vm.runInNewContext(read('web/early-reset.js'),{
    ...globals, module, Date:class extends Date {static now(){return clock.now}},
    setTimeout:(fn,ms)=>{timers.set(fn,ms);return fn},clearTimeout:fn=>timers.delete(fn),
    window:{QuotaFormat:require('../../desktop/quota-format.js')}
  })
  return {...module.exports,clock,timers}
}
test('early reset resolves local, regional and fixed offsets on the target date',()=>{
  const {wall,candidates,strings}=earlyFixture()
  for(const [zone,input,utc] of [
    ['America/Los_Angeles','2026-12-20T08:00','2026-12-20T16:00'],
    ['America/Los_Angeles','2026-07-20T08:00','2026-07-20T15:00'],
    ['America/New_York','2026-07-20T08:00','2026-07-20T12:00'],
    ['UTC+05:45','2026-12-20T00:00','2026-12-19T18:15'],
    ['UTC-08:00','2026-12-20T08:00','2026-12-20T16:00'],
    ['UTC-08:00','2026-07-20T08:00','2026-07-20T16:00']
  ]) {
    const at=Date.parse(utc+'Z')
    assert.deepEqual([...candidates(input,zone)],[at])
    assert.equal(wall(at,zone),input)
  }
  const at=Date.UTC(2026,11,20,16)
  assert.ok(candidates(wall(at,'local'),'local').includes(at))
  assert.equal(wall(at,'Asia/Shanghai'),'2026-12-21T00:00')
  assert.equal(strings.zh.countdown(14*HOUR),'14小时00分后提前重置')
  assert.equal(strings.en.countdown(14*HOUR),'Early reset in 14h 00m')
})
test('early reset zone labels follow the entered date and the selected fall occurrence',()=>{
  const {regionOption,candidates}=earlyFixture()
  const zoneLabel=(...args)=>regionOption(...args).label
  const winter='2026-12-20T08:00',summer='2026-07-20T08:00',pacific='America/Los_Angeles'
  assert.equal(zoneLabel(pacific,winter),'太平洋标准时间（PST，UTC-8）')
  assert.match(zoneLabel(pacific,summer),/（PDT，UTC-7）$/)
  for (const [region,dec,jul] of [
    ['America/New_York','EST，UTC-5','EDT，UTC-4'],
    ['America/Chicago','CST，UTC-6','CDT，UTC-5'],
    ['America/Denver','MST，UTC-7','MDT，UTC-6'],
    ['Europe/London','GMT，UTC+0','BST，UTC+1'],
    ['Europe/Berlin','CET，UTC+1','CEST，UTC+2'],
    ['Asia/Shanghai','CST，UTC+8'],['Asia/Tokyo','JST，UTC+9'],['Asia/Kolkata','IST，UTC+5:30'],
    ['Australia/Sydney','AEDT，UTC+11','AEST，UTC+10'],
    ['Pacific/Auckland','NZDT，UTC+13','NZST，UTC+12'],
    ['America/St_Johns','NST，UTC-3:30','NDT，UTC-2:30'],
    ['Asia/Hong_Kong','HKT，UTC+8'],['Asia/Seoul','KST，UTC+9'],['Asia/Kathmandu','NPT，UTC+5:45']
  ]) {
    assert.ok(zoneLabel(region,winter).endsWith('（'+dec+'）'))
    assert.ok(zoneLabel(region,summer).endsWith('（'+(jul || dec)+'）'))
  }
  const fold='2026-11-01T01:30'
  const [first,second]=candidates(fold,pacific)
  assert.match(zoneLabel(pacific,fold),/PDT \/ PST/)
  assert.match(zoneLabel(pacific,fold,String(first)),/PDT，UTC-7/)
  assert.match(zoneLabel(pacific,fold,second),/PST，UTC-8/)
  assert.doesNotMatch(zoneLabel(pacific,'2026-03-08T02:30'),/PST|PDT/)
  assert.match(zoneLabel('local',winter),/^本机时区/)
})
test('regional time zones keep local first and follow numeric offsets at the entered time',()=>{
  const {sortedRegions,candidates}=earlyFixture()
  function ordered(value,selected) {
    const [local,...options]=sortedRegions(value,'America/Los_Angeles',selected)
    assert.equal(local.zone,'local')
    assert.equal(options[0].zone,'Pacific/Honolulu')
    assert.equal(options.at(-1).zone,'Pacific/Auckland')
    assert.ok(options.every((o,i)=>!i || o.minutes>=options[i-1].minutes))
    return options
  }
  const winter=ordered('2026-12-20T08:00'), summer=ordered('2026-07-20T08:00')
  assert.ok(winter.findIndex(o=>o.zone==='Asia/Kolkata')<winter.findIndex(o=>o.zone==='Asia/Kathmandu'))
  assert.equal(winter.find(o=>o.zone==='America/Los_Angeles').minutes,-480)
  assert.equal(summer.find(o=>o.zone==='America/Los_Angeles').minutes,-420)
  ordered('2026-03-08T02:30')
  const fold='2026-11-01T01:30'
  const second=candidates(fold,'America/Los_Angeles')[1]
  assert.equal(ordered(fold,second).find(o=>o.zone==='America/Los_Angeles').minutes,-480)
})
test('fixed offsets keep their UTC values and identify common aliases independently of DST',()=>{
  const {fixedLabel}=earlyFixture()
  assert.match(fixedLabel('UTC-08:00'),/PST/)
  assert.match(fixedLabel('UTC-07:00'),/PDT/)
  assert.match(fixedLabel('UTC+08:00'),/CST\(中\)/)
  assert.match(fixedLabel('UTC-06:00'),/CST\(美\)/)
  assert.match(fixedLabel('UTC+05:30'),/IST/)
  assert.match(fixedLabel('UTC'),/GMT/)
  assert.equal(fixedLabel('UTC+00:15'),'UTC+00:15')
})
test('early reset editor defaults to tomorrow at noon in fixed PST and preserves saved offsets',()=>{
  const options=[],output={},time={},fold={replaceChildren(){}}
  const zone={children:options,insertBefore(o,b){options.splice(options.indexOf(o),1);options.splice(options.indexOf(b),0,o)},add:option=>options.push(option)}
  for(const field of [zone,time,fold]) field.setAttribute=()=>{}
  const form={elements:{zone,time,fold},querySelector:key=>key==='output'?output:{}}
  const document={body:{append(){}},getElementById:()=>null,
    createElement:()=>({querySelector:()=>form,addEventListener(){},showModal(){},close(){}})}
  const now=Date.UTC(2026,6,19,7,59),end=now+72*HOUR,id='a'.repeat(64)
  const {create,wall,strings,clock}=earlyFixture(now,{document,Option:class {
    constructor(text,value){Object.assign(this,{text,value})}
  }})
  assert.equal(strings.en.pst,'PST (Tibo time zone)')
  function open(source){
    options.length=0
    source.bind(id,{windows:[{periodMs:168*HOUR,resetAt:end}]})
    source.actions((key,label,click)=>click,()=>{})[0]()
    const visible=options.filter(o=>!o.hidden)
    assert.deepEqual(visible.slice(0,2).map(o=>o.text),['本机时区','PST（Tibo 时区）'])
    assert.ok(visible.length>10)
    assert.match(visible.find(o=>o.value==='America/Los_Angeles').text,/^洛杉矶/)
    assert.match(visible.find(o=>o.value==='Asia/Shanghai').text,/^上海/)
    assert.ok(visible.slice(2).every(o=>o.value.includes('/')))
  }
  const save=()=>form.onsubmit({preventDefault(){}})
  const source=create({},()=>{})
  open(source)
  assert.equal(zone.value,'UTC-08:00')
  assert.equal(time.value,'2026-07-19T12:00')
  clock.now=Date.UTC(2026,6,19,8) // Midnight in fixed PST, even in July.
  open(source)
  assert.equal(time.value,'2026-07-20T12:00')
  time.value='2026-07-20T08:00'
  time.oninput()
  const at=Date.UTC(2026,6,20,16)
  assert.equal(output.textContent,'本地 '+wall(at,'local').replace('T',' '))
  save()
  assert.deepEqual({...source.current()},{at,zone:'UTC-08:00'})
  open(source)
  assert.equal(zone.value,options[1].value)
  assert.equal(time.value,'2026-07-20T08:00')
  time.value='2026-07-20T09:00'
  save()
  assert.equal(source.current().at,at+HOUR)
  const entry={at,end,zone:'UTC+05:45'}
  const legacy=create({[id]:entry},()=>{})
  open(legacy)
  assert.equal(options.at(-1).value,entry.zone)
  assert.equal(time.value,'2026-07-20T21:45')
  save()
  assert.deepEqual({...legacy.current()},{at,zone:entry.zone})
  open(legacy)
  time.value='2026-07-30T08:00'
  save()
  assert.equal(legacy.current().at,Date.UTC(2026,6,30,2,15))
  assert.equal(legacy.inWeek(),null)
})
test('early reset rejects invalid dates and spring gaps, preserves both fall occurrences',()=>{
  const {candidates}=earlyFixture()
  assert.equal(candidates('2026-02-30T08:00','UTC').length,0)
  assert.equal(candidates('2026-03-08T02:30','America/New_York').length,0)
  assert.deepEqual([...candidates('2026-11-01T01:30','America/New_York')],
    [Date.UTC(2026,10,1,5,30),Date.UTC(2026,10,1,6,30)])
})
test('early reset keeps legacy announcements across deadline changes, disconnection and restart',()=>{
  const {create,clock}=earlyFixture()
  const id='a'.repeat(64),end=clock.now+3*24*HOUR
  const entry={at:clock.now+2*24*HOUR,zone:'local'}
  const week=resetAt=>({windows:[{periodMs:168*HOUR,resetAt}]})
  const source=create({[id]:{...entry,end}},()=>{})
  for (const deadline of [end,end+1000,end-1000,end+2*24*HOUR]) {
    source.bind(id,week(deadline))
    assert.deepEqual({...source.inWeek()},entry)
    assert.deepEqual({...source.advice()},{owner:id,at:entry.at,end:deadline})
  }
  for (const data of [undefined,week(entry.at),week(entry.at-HOUR)]) {
    source.bind(id,data)
    assert.equal(source.inWeek(),null)
    assert.equal(source.advice(),null)
    assert.deepEqual({...source.current()},entry)
    const menu=source.actions((id,label,click,enabled)=>({id,enabled}),()=>{})
    assert.equal(menu[0].enabled,true)
    assert.equal(menu[1].id,'earlyRemove')
  }
  source.bind(null)
  assert.equal(source.current(),null)
  const saved=JSON.parse(JSON.stringify(source.serialize()))
  assert.deepEqual(saved[id],entry)
  clock.now=entry.at-HOUR
  const restored=create(saved,()=>{})
  restored.bind(id,week(clock.now+168*HOUR))
  assert.deepEqual({...restored.inWeek()},entry)
})
test('early reset edits stay scoped to the owner and allow removal outside the visible week',()=>{
  const {create,clock,valid}=earlyFixture()
  const a='a'.repeat(64),b='b'.repeat(64)
  const entry={at:clock.now+9*24*HOUR,zone:'UTC'}
  assert.equal(valid(entry,clock.now),true)
  for (const at of [clock.now,clock.now-1,NaN,Infinity]) assert.equal(valid({...entry,at},clock.now),false)
  assert.equal(valid({...entry,zone:'bad'},clock.now),false)
  const source=create({[a]:entry},()=>{})
  const menu=()=>source.actions((id,label,click,enabled)=>({id,click,enabled}),()=>{})
  assert.equal(menu()[0].enabled,false)
  source.bind(a,{windows:[{periodMs:168*HOUR,resetAt:clock.now+HOUR}]})
  assert.equal(source.inWeek(),null)
  const stale=menu()[1]
  source.bind(b)
  assert.equal(source.current(),null)
  assert.equal(stale.click(),false)
  source.bind(a)
  assert.deepEqual({...source.current()},entry)
  const remove=menu()[1]
  source.bind(a,{windows:[{periodMs:168*HOUR,resetAt:clock.now+168*HOUR}]})
  assert.equal(remove.click(),true)
  assert.equal(source.current(),null)
  assert.equal(source.serialize()[a],undefined)
})
test('early reset expires by announcement time even when inactive or beyond the browser timer limit',()=>{
  const {create,clock,timers}=earlyFixture()
  const a='a'.repeat(64),b='b'.repeat(64)
  const soon={at:clock.now+HOUR,zone:'UTC'}
  const later={at:clock.now+40*24*HOUR,zone:'America/New_York'}
  let updates=0
  const source=create({[a]:soon,[b]:later},()=>updates++)
  source.bind(b)
  function fire() {
    assert.equal(timers.size,1)
    const [callback,delay]=[...timers][0]
    clock.now+=delay
    callback()
  }
  assert.equal([...timers.values()][0],HOUR)
  fire()
  assert.equal(updates,1)
  assert.equal(source.serialize()[a],undefined)
  assert.equal([...timers.values()][0],0x7fffffff)
  fire()
  assert.equal(updates,1)
  assert.equal(source.current().at,later.at)
  fire()
  assert.equal(clock.now,later.at)
  assert.equal(updates,2)
  assert.equal(source.current(),null)
  assert.equal(timers.size,0)
  assert.equal(Object.keys(source.serialize()).length,0)
})
function mock(response,storage=new Map(),openSettings=()=>{},windowLabel='settings') {
  const calls=[],trays=[],timers=new Map(),native=new Map()
  const element=()=>({value:"",children:[],events:{},dataset:{},click(){return this.events.click?.()},append(...a){this.children.push(...a)},prepend(x){this.children.unshift(x)},
    querySelectorAll(){return []},focus(){},replaceChildren(){this.children=[]},showModal(){this.open=true},close(){this.open=false},setAttribute(){},addEventListener(name,cb){this.events[name]=cb}})
  const footer=element(),surface=element()
  const classes=new Set()
  const body=Object.assign(element(),{classList:{add:name=>classes.add(name),toggle:(name,active)=>active?classes.add(name):classes.delete(name)}})
  const document={body,createElement:element,querySelector:key=>key==='#provider-gear'?{content:{cloneNode:element}}:footer,getElementById:()=>surface}
  const events = new Map()
  const peers=[],messages=[]
  class BroadcastChannel {
    constructor(){peers.push(this)}
    postMessage(data) {
      messages.push(structuredClone(data))
      for(const peer of peers)if(peer!==this)peer.onmessage?.({data:structuredClone(data)})
    }
  }
  const diagnostics=[]
  let heartbeat
  const fakeWindow={setInterval(fn,ms){if(ms===60_000 && !heartbeat)heartbeat=fn},BroadcastChannel,addEventListener(name,fn){events.set(name,fn)},requestAnimationFrame:fn=>fn(),__TAURI__:{core:{async invoke(name,args){if(name==='runtime_event'){diagnostics.push(args);return}if(name==='sync_tray'){trays.push(args);return}if(name==='open_settings')return openSettings();if(name==='watch_resize_hover')return;calls.push([name,args]);return response(name,args)}},
    window:{getCurrentWindow:()=>({label:windowLabel,close:()=>calls.push(['close']),setAlwaysOnTop:async()=>{},startResizeDragging:async direction=>{calls.push(["native_resize",direction])},listen:async(name,cb)=>{native.set(name,cb)}})}}}
  const globals={window:fakeWindow,document,structuredClone,TextEncoder,matchMedia:()=>({matches:true,addEventListener(){}}),
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},setTimeout:(f,t)=>{timers.set(f,t);return f},
    clearTimeout:f=>timers.delete(f),console}
  Object.assign(fakeWindow,globals)
  const context=vm.createContext(fakeWindow)
  for (const file of ['dist/quota-format.js','dist/upstream.js','dist/early-reset.js','dist/controls.js','dist/bridge.js','dist/settings-bridge.js']) vm.runInContext(read(file),context)
  return { diagnostics,heartbeat,classes,settings:fakeWindow.settings,messages, events, surface, bridge:fakeWindow.quotaDeck,live:footer.children[0],calls,trays,storage,timers,native,dialog:document.body.children[0] }
}
test('settings errors survive refresh independently and clear on successful retry',async()=>{
  const message='设置窗口创建失败：WebView2 初始化失败（0x8007139F），请重启 Quota Deck 后重试'
  let tries=0
  const {bridge,surface,live,trays}=mock(name=>{
    if(name==='refresh')return {providers:{},historyNotice:'历史不可用'}
    if(name==='list_electron_sources')return []
    assert.fail(name)
  },undefined,()=>{
    if(++tries===1)throw {settingsError:message}
    if(tries===2)throw new Error('private path')
  })
  await live.events.click()
  await Promise.all([bridge.openSettings(),bridge.openSettings()])
  assert.equal(tries,1)
  assert.equal((await bridge.state()).settingsNotice,message)
  assert.equal((await bridge.state()).historyNotice,'历史不可用')
  await bridge.refresh()
  assert.ok(surface.children.some(n=>n.textContent?.includes(message)))
  await tick()
  assert.ok(trays.at(-1).items.some(i=>i.label===message))
  await bridge.openSettings()
  assert.match((await bridge.state()).settingsNotice,/窗口请求失败/)
  assert.doesNotMatch((await bridge.state()).settingsNotice,/private/)
  await bridge.openSettings()
  assert.equal((await bridge.state()).settingsNotice,null)
  assert.equal((await bridge.state()).historyNotice,'历史不可用')
  assert.ok(!surface.children.some(n=>n.textContent?.includes('窗口请求失败')))
  await tick()
  assert.ok(!trays.at(-1).items.some(i=>i.label?.includes('窗口请求失败')))
})

test('local collector status preserves the last sample time and clears on recovery',async()=>{
  const source={id:'meter',name:'Meter',loopback:true,saved:true,revision:'rev'}
  const at=Date.now()-3600000
  let stale=true
  const {events,messages,timers}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources')return [source]
    if(name==='refresh')return {providers:{}}
    if(name==='codex_charts')return []
    if(name==='refresh_extra_source')return {source,provider:{dataAt:at,data:{windows:[]},stale,
      error:stale?'本机采集器未连接 VPN；显示上次成功数据':null}}
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const status=()=>messages.findLast(m=>m.type==='model').value.statuses.meter
  assert.equal(status().text,'本机采集器未连接 VPN · 上次 '+require('../../desktop/quota-format.js').formatDateTime(at))
  stale=false
  await Array.from(timers.keys())[0]()
  assert.equal(status().kind,'ok')
})

test('loopback keeps key consent, skips proxies and distinguishes timed requests',async()=>{
  const source={id:'example-local',name:'Local',loopback:true,revision:'example',saved:true,
    url:'http://localhost:18080/usage'}
  const {events,calls,messages,timers,settings,dialog}=mock((name,args)=>{
    if(name==='smoke_test') return false
    if(name==='list_electron_sources') return [source]
    if(name==='refresh') return {providers:{}}
    if(name==='codex_charts') return []
    if(name==='refresh_extra_source') return {source,provider:{dataAt:Date.now(),data:{windows:[]}}}
    if(name==='add_source') return {id:source.id}
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const model=messages.filter(m=>m.type==='model').at(-1).value
  const options=model.items.find(x=>x.id==='extra').children.find(x=>x.id==='provider-'+source.id)
  assert.ok(options.children.some(x=>x.id==='configure'))
  assert.ok(!options.children.some(x=>x.id==='network'))
  await Array.from(timers.keys())[0]()
  assert.deepEqual(calls.filter(([n])=>n==='refresh_extra_source').map(([,a])=>a.manual),[true,false])
  settings.select('addSource')
  await tick()
  const checkbox=label(dialog,'本机 HTTP 接口（仅回环直连）').children[0]
  assert.equal(checkbox.checked,false)
  checkbox.checked=true
  checkbox.events.change()
  const fields=all(dialog).filter(el=>el.type==='text')
  fields[0].value='Local';fields[1].value=source.url;fields[2].value='used'
  await label(dialog,'保存并核对').events.click()
  await tick()
  assert.equal(calls.find(([n])=>n==='add_source')[1].draft.allowLocal,true)
  assert.equal(label(dialog,'保存并授权').disabled,true)
})

test('custom chart periods switch locally and support daily dividers on reset cycles',async()=>{
  const source={id:'example',name:'Example',saved:true,revision:'rev',display:{balance:true,rate:true,daily:true}}
  const day={id:'primary',calendar:true,start:0,end:24*HOUR}
  const missing={...day,id:'missing'}
  let charts=[{id:'primary',start:0,end:168*HOUR,naturalDay:day},missing]
  const {bridge,events,calls,settings,storage,messages}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='list_electron_sources')return [source]
    if(name==='refresh_extra_source')return {source,provider:{data:{windows:[]}},charts}
    if(name==='supplier_charts')return {example:charts}
    if(name==='codex_charts')return []
    if(name==='glm_key_status')return {supported:false}
    assert.fail(name)
  })
  const options=()=>messages.findLast(m=>m.type==='model').value.items.find(x=>x.id==='extra').children.find(x=>x.id==='provider-example').children
  const plots=async()=>(await bridge.state()).extraCharts.example
  const dailyWindows=async()=>Array.from((await bridge.state()).extraProviders.find(source=>source.id==='example').dailyWindowIds)
  await events.get('DOMContentLoaded')()
  assert.deepEqual((await plots()).map(x=>x.end),[168*HOUR,24*HOUR])
  assert.deepEqual(await dailyWindows(),['primary'])
  assert.equal((await options()).find(x=>x.id==='example:daily').enabled,true)
  settings.select('example:period:day')
  assert.deepEqual((await plots()).map(x=>x.end),[24*HOUR,24*HOUR])
  assert.equal(JSON.parse(storage.get('quota-deck-rust-display-v1')).extraDisplay.example.naturalDay,true)
  const daily=(await options()).find(x=>x.id==='example:daily')
  assert.equal(daily.enabled,false)
  assert.match(daily.label,/仅限重置周期/)
  settings.select('example:balance')
  settings.select('example:rate')
  assert.equal((await plots()).length,0)
  assert.deepEqual(await dailyWindows(),[])
  settings.select('example:period:cycle')
  assert.deepEqual(await dailyWindows(),['primary'])
  settings.select('example:balance')
  assert.equal((await plots())[0].end,168*HOUR)
  assert.equal(calls.filter(([n])=>n==='refresh_extra_source').length,1)
  charts=[{id:'monthly',start:0,end:31*24*HOUR,naturalDay:day},missing]
  await bridge.refresh()
  assert.equal(options().find(x=>x.id==='example:daily').enabled,true)
  assert.deepEqual(await dailyWindows(),['monthly'])
  settings.select('example:daily')
  assert.deepEqual(await dailyWindows(),[])
  settings.select('example:daily')
  assert.deepEqual(await dailyWindows(),['monthly'])
  charts=[missing]
  await bridge.refresh()
  assert.equal(options().find(x=>x.id==='example:daily').enabled,false)
  const periods=(await options()).find(x=>x.id==='chartPeriod').children
  assert.equal(periods[0].enabled,false)
  assert.equal(periods[1].checked,true)
  assert.equal((await plots())[0].calendar,true)
})

test('late replot cannot overwrite a refreshed source revision',async()=>{
  let revision='1', finish, oldPlot
  const source=id=>({id,name:id,revision:id==='other'?'1':revision,saved:true,display:{balance:true,rate:true}})
  const data=id=>({source:source(id),provider:{data:{windows:[]}},charts:[{id:'primary',sample:source(id).revision}]})
  const {bridge,events}=mock((name,arg)=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='list_electron_sources')return ['example','other'].map(source)
    if(name==='codex_charts')return []
    if(name==='refresh_extra_source')return arg.id==='example' && revision==='2'?new Promise(r=>finish=r):data(arg.id)
    if(name==='supplier_charts')return new Promise(r=>oldPlot=r)
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  revision='2'
  const refresh=bridge.refresh(); await tick()
  bridge.preferences({showRecommended:false}); await tick()
  finish(data('example')); await refresh
  const sample=async()=>(await bridge.state()).extraCharts.example[0].sample
  assert.equal(await sample(),'2')
  oldPlot({example:[{id:'primary',sample:'1'}]}); await tick()
  assert.equal(await sample(),'2')
})

test('startup connects once even after the preview stored an offline default',async()=>{
  const response=name=>name==='smoke_test'?false:name==='list_electron_sources'?[]:name==='refresh'?{providers:{}}:assert.fail(name)
  const online=mock(response,new Map([['quota-deck-rust-display-v1',JSON.stringify({autoConnect:false,connectOnStartup:false})]]))
  await online.events.get('DOMContentLoaded')()
  await online.events.get('DOMContentLoaded')()
  assert.equal((await online.bridge.state()).disconnected,false)
  assert.equal(online.calls.filter(([name])=>name==='refresh').length,1)
})

test('chart settings stay in Settings and do not appear in the context menu',async()=>{
  const {bridge,calls,settings,trays}=mock(name=>{
    if(name==='widget_menu')return
    if(name==='glm_key_status')return {supported:false}
    assert.fail(name)
  })
  const model=await settings.read()
  assert.ok(model.items.some(item=>item.id==='balanceChart'))
  assert.ok(model.items.some(item=>item.id==='rateChart'))
  assert.ok(!model.items.find(item=>item.id==='window').children.some(item=>item.id==='autoConnect'))
  await bridge.contextMenu()
  const ids=calls.find(([name])=>name==='widget_menu')[1].items.map(item=>item.id)
  assert.ok(ids.includes('settings'))
  assert.ok(!ids.includes('balanceChart'))
  assert.ok(!ids.includes('rateChart'))
  if(trays.length)assert.ok(!trays.at(-1).items.some(item=>['balanceChart','rateChart'].includes(item.id)))
})

test('GLM is hidden by default, old preview defaults are updated and explicit new choices survive',async()=>{
  for(const saved of [{},{preferences:{visible:['glm','codex']}},{visibilityDefaultsV2:true,preferences:{visible:['codex']}}]){
    const {bridge}=mock(()=>[],new Map([['quota-deck-rust-display-v1',JSON.stringify(saved)]]))
    assert.deepEqual((await bridge.state()).preferences.visible,['codex'])
  }
  const {bridge}=mock(()=>[],new Map([['quota-deck-rust-display-v1',JSON.stringify({visibilityDefaultsV2:true,preferences:{visible:['glm','codex']}})]]))
  assert.deepEqual((await bridge.state()).preferences.visible,['glm','codex'])
})

test('opacity slider steps by five while explicit percent values keep unit precision',async()=>{
  const {bridge,settings}=mock(name=>name==='glm_key_status'?{supported:false}:assert.fail(name))
  const model=await settings.read()
  assert.equal(model.ranges.cardOpacity.sliderStep,5)
  assert.equal(model.ranges.cardOpacity.step??1,1)
  settings.adjust('cardOpacity',83)
  assert.equal((await bridge.state()).preferences.cardOpacity,83)
  assert.ok(read('dist/settings.js').includes('input === slider ? (spec.sliderStep ?? step) : step'))
})

test('failed startup-mode verification never falls through to a live refresh',async()=>{
  const {bridge,events,calls}=mock(()=>{throw Error('unavailable')})
  await events.get('DOMContentLoaded')()
  assert.equal((await bridge.state()).disconnected,true)
  assert.deepEqual(calls.map(([name])=>name),['smoke_test'])
})

test('before startup there are no fabricated quotas or premature requests',async()=>{
  const {bridge,calls}=mock(()=>assert.fail('network'))
  const s=await bridge.state()
  assert.equal(s.demo,false)
  assert.equal(s.disconnected,true)
  assert.deepEqual(Object.keys(s.providers),[])
  await bridge.refresh()
  assert.equal(calls.length,0)
  bridge.preferences({theme:'light',collapse:{codex:true},visible:[]})
  assert.equal((await bridge.state()).resolvedTheme,'light')
  assert.deepEqual((await bridge.state()).preferences.visible,['codex'])
})
test('manual connection works and stale charts clear after failed refresh',async()=>{
  let fails=false
  const n=Date.now(),w={id:'primary_window',resetAt:n+HOUR*3,periodMs:HOUR*5,usedPercent:40}
  const rows=[1,2].map(i=>({provider:'codex',timestampMs:n-i*60000,sampleIntervalMs:300000,data:{windows:[{...w,usedPercent:40-i}]}})).reverse()
  const {bridge,live,calls,storage,timers}=mock(name=>{
    if (name==='codex_charts') return [buildSeries(rows.flatMap(samplesFrom),w,false)]
    if(fails)throw Error('offline')
    return structuredClone({providers:{codex:{data:{windows:[w],creditExpiries:['2030-01-01T00:00:00Z','invalid']}}}})
  })
  bridge.preferences({balanceChart:'medium'})
  await live.events.click()
  const s=await bridge.state()
  assert.equal(s.demo,false)
  assert.equal(calls[0][0],'refresh')
  assert.equal(calls[0][1].intervalMinutes,5)
  assert.equal(timers.size,1)
  assert.deepEqual(s.providers.codex.data.creditExpiries,[Date.parse('2030-01-01T00:00:00Z'),null])
  assert.deepEqual(s.charts,[buildSeries(rows.flatMap(samplesFrom),w,false)])
  assert.ok(storage.size)
  fails=true
  await bridge.refresh()
  assert.equal((await bridge.state()).providers.codex.data,null)
  assert.deepEqual((await bridge.state()).charts,[])
  await live.events.click()
  assert.equal((await bridge.state()).disconnected,true)
  assert.equal(timers.size,0)
})

test('forecast and range changes keep the last completed charts until the latest result arrives', async()=>{
  const results=[]
  const {bridge,live}=mock(name=>{
    if(name==='codex_charts')return results.length===0
      ? (results.push(null),[{id:'original'}])
      : new Promise(resolve=>results.push(resolve))
    if(name==='refresh')return {providers:{},weeklyDepth:1}
    return []
  })
  bridge.preferences({rateChart:'medium',balanceChart:'low'})
  await live.events.click()
  const frames=[]
  bridge.subscribe(s=>frames.push(s.charts.map(chart=>chart.id).join()))
  bridge.preferences({showRecommended:false})
  bridge.stepWeek(1)
  assert.equal((await bridge.state()).charts[0].id,'original')
  results[2]([{id:'latest'}])
  await tick()
  results[1]([{id:'obsolete'}])
  await tick()
  assert.equal((await bridge.state()).charts[0].id,'latest')
  assert.ok(frames.length && frames.every(id=>['original','latest'].includes(id)))
})

test('switching between enabled chart heights never blanks or recomputes the current chart',async()=>{
  const {bridge,live,calls}=mock(name=>name==='codex_charts'?[{id:'week'}]:name==='refresh'?{providers:{}}:[])
  bridge.preferences({balanceChart:'low'})
  await live.events.click()
  const frames=[]
  bridge.subscribe(s=>frames.push(s.charts.length))
  for(const height of ['high','medium','low'])bridge.preferences({balanceChart:height})
  assert.ok(frames.length && frames.every(Boolean))
  assert.equal(calls.filter(([name])=>name==='codex_charts').length,1)
})

test('Windows tray refresh reuses widget refresh without connecting a disconnected session',async()=>{
  const {bridge,live,calls,native}=mock(()=>({providers:{},history:[]}))
  const refresh=native.get('quota-tray-refresh')
  assert.ok(refresh)
  await refresh()
  assert.equal(calls.length,0)
  await live.events.click()
  await refresh()
  assert.equal((await bridge.state()).disconnected,false)
  assert.deepEqual(calls.map(c=>c[0]),['refresh','list_electron_sources','refresh','list_electron_sources'])
})

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const all = el => [el,...(el.children??[]).filter(x=>typeof x==='object').flatMap(all)]
const label = (dialog,text) => all(dialog).find(n=>n.textContent===text)
test('GLM key entry is one-way and never appears in widget state or saved layout',async()=>{
  const {bridge,calls,storage,dialog,settings,messages}=mock(name=>{
    if(name==='glm_key_status') return {supported:true,environment:false,saved:true}
    if(name==='save_glm_key') return undefined
    assert.fail(name)
  })
  await settings.read()
  settings.select('glm:configure')
  await tick()
  const input=all(dialog).find(n=>n.type==='password')
  input.value='synthetic-only'
  await label(dialog,'保存 GLM Key').events.click()
  assert.equal(input.value,'')
  assert.ok(calls.some(([n,a])=>n==='save_glm_key' && a.key==='synthetic-only'))
  assert.ok(!JSON.stringify(messages).includes('synthetic-only'))
  assert.ok(!JSON.stringify(await bridge.state()).includes('synthetic-only'))
  assert.ok(!JSON.stringify([...storage.values()]).includes('synthetic-only'))
})
test('card shortcuts open only known providers and failed rechecks revoke the pending review',async()=>{
  const source={id:'sample',name:'Example',url:'https://example.org/usage',revision:'one'}
  let checked=false
  const {bridge,dialog,events,messages}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='list_electron_sources')return [{...source,saved:true}]
    if(name==='refresh_extra_source')return {source,provider:{data:{windows:[]}}}
    if(name==='glm_key_status')return {supported:true,saved:false}
    if(name==='inspect_extra_source'){
      if(checked)throw '供应商 DNS 查询失败'
      checked=true
      return {source,addresses:['192.0.2.1'],header:'Authorization',binding:'synthetic',private:true}
    }
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  await bridge.configureProvider('unknown')
  assert.ok(!messages.some(m=>m.type==='dialog'))
  await bridge.configureProvider('glm')
  assert.equal(dialog.dataset.kind,'glm')
  await bridge.configureProvider('sample')
  await tick()
  assert.equal(dialog.dataset.source,'sample')
  assert.equal(dialog.dataset.reviewed,'false')
  assert.ok(label(dialog,source.url))
  await label(dialog,'核对地址').events.click()
  assert.ok(label(dialog,'已授权'))
  assert.ok(label(dialog,'含私有地址，请确认网络可信后再输入 Key。'))
  assert.equal(dialog.dataset.reviewed,'true')
  const key=all(dialog).find(node=>node.type==='password')
  key.value='synthetic'
  await label(dialog,'重新核对').events.click()
  assert.equal(key.value,'')
  assert.equal(key.disabled,true)
  assert.equal(label(dialog,'保存并授权').disabled,true)
  assert.equal(dialog.dataset.reviewed,'false')
  assert.ok(label(dialog,'供应商 DNS 查询失败'))
})

test('supplier line toggles restore cached plots, even across a refresh while hidden',async()=>{
  const source={id:'example',name:'Example',revision:'r',saved:true,display:{balance:true,rate:true}}
  let finish, count=0
  const series=n=>[{id:'primary',balance:[[[n,70]]],rates:[[n,3]]}]
  const result=n=>({source,provider:{data:{windows:[{id:'primary'}]},dataAt:n},charts:series(n)})
  const {bridge,events,settings,calls}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='list_electron_sources')return [source]
    if(name==='codex_charts')return []
    if(name==='refresh_extra_source')return ++count===1?result(1):new Promise(resolve=>{finish=resolve})
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const current=async()=> (await bridge.state()).extraCharts.example
  const initial=await current()
  assert.equal(initial[0].owner,'example')
  for(const key of ['balance','rate']){
    settings.select('example:balance')
    settings.select('example:rate')
    assert.equal((await current()).length,0)
    settings.select('example:'+key)
    assert.deepEqual(await current(),initial)
    settings.select('example:reset')
    assert.deepEqual(await current(),initial)
  }
  settings.select('example:balance')
  settings.select('example:rate')
  const refreshing=bridge.refresh()
  await tick()
  settings.select('example:rate')
  assert.deepEqual(await current(),initial)
  settings.select('example:rate')
  finish(result(2))
  await refreshing
  assert.equal((await current()).length,0)
  settings.select('example:reset')
  assert.equal((await current())[0].balance[0][0][0],2)
  assert.equal(count,2)
  assert.equal(calls.filter(([k])=>k==='refresh').length,2)
  assert.ok(!calls.some(([k])=>k==='clear_charts'))
})

test('a follower uses the latest line settings even when the poll started with both off',async()=>{
  const source={id:'example',name:'Example',revision:'r',saved:true,display:{balance:false,rate:false}}
  let finish
  const {bridge,events,settings,calls}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources')return [source]
    if(name==='refresh')return new Promise(resolve=>{finish=resolve})
    if(name==='codex_charts')return []
    if(name==='supplier_charts')return {example:[{id:'primary'}]}
    assert.fail(name)
  })
  const starting=events.get('DOMContentLoaded')()
  await tick()
  settings.select('example:balance')
  finish({observer:true,providers:{},followed:[{...source,provider:{data:{windows:[]}}}]})
  await starting
  assert.equal((await bridge.state()).extraCharts.example[0].id,'primary')
  settings.select('example:reset')
  assert.equal((await bridge.state()).extraCharts.example.length,0)
  settings.select('example:rate')
  assert.equal((await bridge.state()).extraCharts.example[0].id,'primary')
  assert.equal(calls.filter(([k])=>k==='supplier_charts').length,1)
  assert.ok(!calls.some(([k])=>k==='refresh_extra_source'||k==='clear_charts'))
})

test('custom source has explicit consent, timed refresh and per-provider in-memory history',async()=>{
  let saved=false, at=Date.now()-HOUR
  const meta={id:'example',name:'Example',url:'https://example.org/usage',revision:'rev',display:{balance:true,rate:true}}
  const {bridge,calls,dialog,live,storage,timers,settings,events}=mock((name,args)=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='clear_charts')return
    if(name==='list_electron_sources') return [{...meta,saved}]
    if(name==='inspect_extra_source') return {source:meta,addresses:['8.8.8.8'],header:'Authorization',binding:'binding'}
    if(name==='authorize_extra_source') { assert.equal(args.key,'synthetic-extra');assert.equal(args.binding,'binding');saved=true;return }
    if(name==='clear_extra_source') {saved=false;return}
    if(name==='codex_charts') return []
    if(name==='supplier_charts') return {example:[{id:'primary',smoothed:args.smoothMinutes}]}
    if(name==='refresh_extra_source') {
      at+=5*60000
      assert.equal(saved,true);assert.equal(args.revision,'rev');assert.ok(!Object.hasOwn(args,'key'))
      const points = calls.filter(([n])=>n==='refresh_extra_source').map((_,i)=>[at,69-i])
      return {source:meta,charts:[{id:'primary',balance:[points]}],provider:{data:{windows:[{id:'primary',usedPercent:30+calls.filter(c=>c[0]==='refresh_extra_source').length,
        resetAt:Date.now()+HOUR,periodMs:5*HOUR}]},dataAt:at}}
    }
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  await live.events.click()
  await settings.read()
  settings.select('example:configure')
  await tick()
  assert.equal(calls.filter(([n])=>n==='refresh_extra_source').length,0)
  assert.equal(label(dialog,'保存并授权').disabled,true)
  await label(dialog,'核对地址').events.click()
  const input=all(dialog).filter(n=>n.type==='password').at(-1)
  input.value='synthetic-extra'
  await label(dialog,'保存并授权').events.click()
  assert.equal(input.value,'')
  assert.equal(calls.filter(([n])=>n==='refresh_extra_source').length,0)
  await live.events.click()
  assert.ok((await bridge.state()).providers.example.data)
  bridge.preferences({balanceChart:'medium'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await bridge.state()).extraCharts.example[0].smoothed,20)
  assert.equal(calls.filter(([n])=>n==='refresh_extra_source').length,1)
  const timer=[...timers.keys()][0]
  await timer()
  const plots=(await bridge.state()).extraCharts.example
  assert.equal(plots[0].balance[0].length,2)
  assert.ok(!JSON.stringify(await bridge.state()).includes('synthetic-extra'))
  assert.ok(!JSON.stringify([...storage.values()]).includes('synthetic-extra'))
  settings.select('example:configure')
  await tick()
  await label(dialog,'忘记 Key').events.click()
  await tick()
  assert.equal((await bridge.state()).providers.example.needsAuthorization,true)
  assert.deepEqual(Array.from((await bridge.state()).extraCharts.example??[]),[])
  assert.equal(saved,false)
})

test('adaptive advice defaults on, survives restart and stays out of usage reports',async()=>{
  const key='quota-deck-rust-display-v1',owner='a'.repeat(64)
  const at=Date.now()+HOUR,end=at+HOUR
  const storage=new Map([[key,JSON.stringify({weighted:{creditDeadline:false},
    earlyResets:{[owner]:{at,zone:'local'}},rateForecastMode:'adaptive',preferences:{rateChart:'medium'}})]])
  const response=name=>{
    if(name==='refresh') return {displayKey:owner,providers:{codex:{data:{windows:[{periodMs:168*HOUR,resetAt:end}]}}}}
    if(name==='codex_charts'||name==='list_electron_sources')return []
    if(name==='open_weekly_report')return
    assert.fail(name)
  }
  const {live,settings,calls}=mock(response,storage)
  await live.events.click()
  const chart=()=>calls.findLast(([name])=>name==='codex_charts')[1]
  assert.equal(chart().weighted.showUsageAdvice,true)
  assert.equal(chart().weighted.creditDeadline,false)
  assert.equal(chart().earlyReset,null)
  settings.select('showUsageAdvice')
  assert.equal(chart().weighted.showUsageAdvice,false)
  assert.equal(JSON.parse(storage.get(key)).weighted.showUsageAdvice,false)
  const restored=mock(response,storage)
  await restored.live.events.click()
  let model=await restored.settings.read()
  restored.settings.subscribe(next=>{model=next})
  const control=()=>model.items.find(i=>i.id==='rateChart').children.find(i=>i.id==='showUsageAdvice')
  assert.equal(control().checked,false)
  restored.settings.select('rateMode:advanced')
  assert.equal(control(),undefined)
  restored.settings.select('rateMode:adaptive')
  assert.equal(control().checked,false)
  restored.settings.resetTuning()
  assert.equal(control().checked,true)
  restored.settings.select('weeklyReport')
  const report=restored.calls.findLast(([name])=>name==='open_weekly_report')[1]
  assert.deepEqual(Object.keys(report.weighted).sort(),['gapFactor','rateRadius'])
  assert.equal(report.earlyReset,undefined)
})

test('rate forecast dropdown follows the saved mode and dispatches the existing menu actions',async()=>{
  const key='quota-deck-rust-display-v1'
  const storage=new Map([[key,JSON.stringify({rateForecastMode:'daily',preferences:{rateChart:'medium'}})]])
  const {settings,bridge,live,calls}=mock(name=>{
    if(name==='refresh')return {providers:{}}
    if(name==='codex_charts')return [{guide:[[0,1],[HOUR,1]]}]
    return []
  },storage)
  await live.events.click()
  assert.equal(calls.find(([name])=>name==='codex_charts')[1].mode,'flat')
  assert.equal((await bridge.state()).charts[0].guideLabel,'推荐速率（平均）')
  assert.equal((await bridge.state()).charts[0].guideMode,'flat')
  let model=await settings.read()
  settings.subscribe(next=>{model=next})
  const picker=()=>settings.rateMode(model.items.find(i=>i.id==='rateChart').children.find(i=>i.id==='rateMode'))
  const [label,select]=picker().children
  assert.equal(label.textContent,'未来参考线')
  assert.equal(select.dataset.key,'rateMode')
  assert.equal(select.disabled,false)
  assert.deepEqual(select.children.map(o=>o.value),['rateMode:off','rateMode:flat','rateMode:advanced','rateMode:mean','rateMode:adaptive'])
  assert.deepEqual(select.children.map(o=>o.textContent),['关闭','推荐速率（平均）','推荐速率（高级）','预测速率（平均）','预测速率（高级）'])
  assert.equal(select.children.find(o=>o.selected).textContent,'推荐速率（平均）')
  for(const mode of ['advanced','off','adaptive','mean','flat']){
    const control=picker().children[1]
    control.value='rateMode:'+mode
    control.events.change()
    await tick()
    assert.equal(JSON.parse(storage.get(key)).rateForecastMode,mode)
    assert.equal(picker().children[1].children.find(o=>o.selected).value,control.value)
  }
  const script=read('dist/settings.js')
  const controls=script.slice(script.indexOf('function controls('),script.indexOf('function general('))
  const rendered=[]
  vm.runInNewContext(controls+'\ncontrols(panel,items)',{
    model:{ranges:{}},panel:{append:key=>rendered.push(key)},api:{rateMode:item=>item.id,edgeSource:item=>item.id},
    items:['rateMode','weekStart','edgeSource','edgeTheme'].map(id=>({id,children:[]}))
  })
  assert.deepEqual(rendered,['rateMode','weekStart','edgeSource','edgeTheme'])
})

test('mean consumption shares the observed balance rate even with the balance chart hidden',async()=>{
  const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({
    rateForecastMode:'mean',preferences:{rateChart:'medium',balanceChart:'off',showForecast:false,tuning:{forecastHours:6}}
  })]])
  const projection={start:HOUR,end:4*HOUR,depleted:true}
  const {bridge,live,calls}=mock(name=>{
    if(name==='refresh')return {providers:{}}
    if(name==='list_electron_sources')return []
    if(name==='codex_charts')return [
      {projection,forecastRate:1.25},
      {projection:{start:HOUR,end:8*HOUR,depleted:false},forecastRate:0},
      {projection:null,forecastRate:null},
      {projection,forecastRate:1,lastWeek:true}
    ]
    assert.fail(name)
  },storage)
  await live.events.click()
  const request=calls.find(([name])=>name==='codex_charts')[1]
  assert.equal(request.mode,'off')
  assert.equal(request.weighted.forecastHours,6)
  const {charts}=await bridge.state()
  assert.deepEqual(charts.map(c=>c.guide),[
    [[HOUR,1.25],[4*HOUR,1.25]],[[HOUR,0],[8*HOUR,0]],[],[]
  ])
  assert.equal(charts[0].guideLabel,'预测速率（平均）')
  assert.equal(charts[0].guideMode,'mean')
})

test('the average forecast shares a single lookback control and recommendations only show relevant parameters',()=>{
  const source=read('dist/settings.js')
  const parameters=source.slice(source.indexOf('function chartEnabled('),source.indexOf('function charts(items)'))
  function keys(mode,balance=false){
    const shown=[]
    vm.runInNewContext(parameters+'\nchartParameters(items)',{
      items:{
        balanceChart:{children:[{id:'off',checked:!balance},{id:'showForecast',checked:balance}]},
        rateChart:{children:[{id:'off',checked:false},{id:'rateMode',children:[{id:mode,checked:true}]}]}
      },
      group:()=>({append:key=>shown.push(key)}),rangeControl:key=>key,model:{tuningRanges:{}}
    })
    return shown
  }
  for(const balance of [true,false]){
    assert.equal(keys('mean',balance).filter(k=>k==='forecastHours').length,1)
    assert.ok(!keys('mean',balance).includes('historyDays'))
  }
  assert.deepEqual(keys('flat'),['gapFactor','rateRadius','smoothMinutes'])
  assert.ok(keys('advanced').includes('historyDays'))
  assert.ok(!keys('advanced').includes('deadlineMinutes'))
  assert.ok(keys('adaptive').includes('deadlineMinutes'))
})

test('week endpoint switches recompute recommendations and adaptive guides locally',async()=>{
  const owner='d'.repeat(64),at=Date.now()+HOUR,end=at+HOUR
  for (const mode of ['flat','advanced','adaptive']) {
    const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({
      weighted:{creditDeadline:false},earlyResets:{[owner]:{at,zone:'local'}},
      rateForecastMode:mode,preferences:{rateChart:'medium'}
    })]])
    const {bridge,live,calls,settings}=mock((name,args)=>{
      if(name==='refresh')return {displayKey:owner,providers:{codex:{data:{
        windows:[{periodMs:168*HOUR,resetAt:end}],credits:1,creditExpiries:[end-1]
      }}}}
      if(name==='list_electron_sources')return []
      if(name==='codex_charts')return [{weekOffset:0,short:args.weighted.creditDeadline}]
      assert.fail(name)
    },storage)
    await live.events.click()
    const requests=()=>calls.filter(([name])=>name==='codex_charts').map(([,args])=>args)
    settings.select('weeklyView:untilExpiry')
    await tick()
    assert.equal((await bridge.state()).charts[0].short,true)
    bridge.weeklyView('week')
    await tick()
    assert.equal((await bridge.state()).charts[0].short,false)
    assert.deepEqual(requests().map(r=>r.mode),[mode,mode,mode])
    assert.deepEqual(requests().map(r=>r.weighted.creditDeadline),[false,true,false])
    assert.deepEqual(requests().map(r=>r.earlyReset && {...r.earlyReset}),[null,{owner,at,end},null])
    assert.equal(calls.filter(([name])=>name==='refresh').length,1)
  }
})

test('native chart changes stay offline and stale replies cannot replace a newer view', async()=>{
  let release
  const {bridge,live,calls,settings}=mock((name,args)=>{
    if(name==='refresh') return {providers:{},weeklyDepth:1}
    if(name==='glm_key_status') return {supported:false}
    if(name==='list_electron_sources') return []
    if(name==='codex_charts') {
      if(args.weeklyOffset) return new Promise(resolve=>{release=resolve})
      return [{id:'week',mode:args.mode}]
    }
    assert.fail(name)
  })
  bridge.preferences({rateChart:'medium'})
  await live.events.click()
  const model=await settings.read()
  const chart=model.items.find(x=>x.id==='rateChart')
  assert.deepEqual(chart.children.find(x=>x.id==='rateMode').children.map(x=>x.id),['off','flat','advanced','mean','adaptive'])
  settings.select('rateMode:adaptive')
  settings.adjust('deadlineMinutes',90)
  assert.equal(calls.at(-1)[1].weighted.deadlineMinutes,90)
  assert.equal(calls.at(-1)[1].weighted.halfLifeDays,3)
  bridge.stepWeek(1)
  bridge.stepWeek(-1)
  release([{id:'old'}])
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual((await bridge.state()).charts,[{id:'week',mode:'adaptive'}])
  assert.equal(calls.filter(([n])=>n==='refresh').length,1)
  assert.ok(!read('dist/upstream.js').includes('function hourlyRates('))
  assert.ok(!read('dist/renderer.js').includes('format.predictedRates('))
  new vm.Script(read('dist/renderer.js'))
})

test('only the explicit native smoke launch renders synthetic cards', async()=>{
  const {events, surface, bridge, calls} = mock(name=>name==='smoke_test')
  surface.children=[{},{}]
  await events.get('DOMContentLoaded')()
  const state=await bridge.state()
  assert.equal(state.demo,true)
  assert.deepEqual(Object.keys(state.providers).sort(),['codex','glm'])
  assert.deepEqual(calls.map(([name])=>name),['smoke_test','renderer_ready'])
})

test('upstream pages and new source form stay local until explicitly authorized',async()=>{
  const {settings,dialog,calls,bridge}=mock((name,args)=>{
    if(name==='list_electron_sources')return []
    if(name==='add_source'){
      assert.equal(args.draft.primary.used,'data.used')
      assert.equal(args.draft.weekly,null)
      assert.equal(args.draft.monthly,null)
      assert.ok(!('key' in args.draft))
      return {id:'example'}
    }
    assert.fail(name)
  })
  await settings.read()
  settings.select('addSource')
  await tick()
  const fields=all(dialog).filter(el=>el.type==='text')
  fields[0].value='Example';fields[1].value='https://example.org/usage';fields[2].value='data.used'
  await label(dialog,'保存并核对').events.click()
  await tick()
  assert.equal(label(dialog,'保存并授权').disabled,true)
  assert.ok(calls.every(([n])=>['add_source','list_electron_sources'].includes(n)))
  assert.equal((await bridge.state()).disconnected,true)
  for(const file of ['dist/settings.js','dist/renderer.js'])new vm.Script(read(file))
  assert.ok(read('dist/settings.html').includes('settings-bridge.js'))
  assert.equal(read('dist/quota.css'),read('../desktop/quota.css'))
  assert.equal(read('dist/settings.css'),read('../desktop/settings.css'))
})

test('supplier gears open native windows and leave no duplicate actions in the list',async()=>{
  const {settings,calls,dialog}=mock(name=>assert.equal(name,'open_provider_settings'))
  const list=read('dist/settings.js').split('function providers(items) {')[1].split('function about()')[0]
  assert.doesNotMatch(list,/controls\(|isConnection|source_draft/)
  assert.match(list,/options.find\(item => item.id === 'test'\)/)
  for(const id of ['codex','glm','example']){
    const nodes=[]
    settings.providerGear({append:n=>nodes.push(n)},{},id,{name:'Example'})
    await nodes[0].children[1].click()
    assert.equal(calls.at(-1)[1].id,id)
    assert.ok(!dialog.open)
  }
})

test('independent supplier windows keep drafts without repeating the list test action',async()=>{
  for(const id of ['codex','glm','example']){
    const {settings,calls,dialog,classes}=mock(name=>{
      if(name==='source_draft')return {primary:{used:'data.used',limit:''},prepaid:{mode:'manual',unit:'核时',total:100}}
      if(name==='codex_network')return {mode:'auto',address:''}
      assert.fail(name)
    },undefined,undefined,'provider-'+id)
    assert.ok(classes.has('provider-window'))
    const options=['configure',...(id==='example'?[]:['network']),'test','balance']
      .map(key=>({id:key,key,label:key,enabled:true}))
    const model={supplierSettings:{[id]:{revision:'a',name:'Example'}},
      items:[{id:'extra',children:[{id:'provider-'+id,children:options}]}]}
    const render=()=>{
      const root={children:[],append(n){this.children.push(n)}}
      settings.providerPage(model,()=>root,(_,items)=>assert.deepEqual(items.map(x=>x.id),['balance']))
      return root
    }
    const root=render()
    await tick()
    if(id==='codex'){
      assert.ok(dialog.open)
      assert.equal(calls.filter(([n])=>n==='codex_network').length,1)
    }else{
      assert.equal(label(root,'test'),undefined)
      assert.equal(!!label(root,'network'),id==='glm')
      if(id==='example'){
        assert.equal(label(root,'额度单位').children[0].value,'核时')
        assert.equal(label(root,'自定义单位').hidden,true)
        const total=label(root,'额度总额').children[0]
        total.value='123'
        assert.equal(label(render(),'额度总额').children[0].value,'123')
        assert.equal(calls.filter(([n])=>n==='source_draft').length,1)
      }
    }
  }
})

test('new prepaid source requires a unit and total and sends only the selected mapping',async()=>{
  const {settings,dialog,calls}=mock(name=>{
    if(name==='list_electron_sources')return []
    if(name==='add_source')return {id:'wallet'}
    assert.fail(name)
  })
  await settings.read()
  settings.select('addSource')
  await tick()
  const input=title=>label(dialog,title).children[0]
  input('名称').value='Example'
  input('HTTPS 接口').value='https://example.org/usage'
  input('额度类型').value='prepaid'
  input('额度类型').events.change()
  input('已用字段').value='data.used'
  input('总量字段').value='data.old'
  input('周期小时').value='168'
  const save=()=>label(dialog,'保存并核对').events.click()
  await save()
  assert.ok(!calls.some(([n])=>n==='add_source'))
  const unit=input('额度单位')
  assert.equal(label(unit,'核时').value,'核时')
  unit.value='核时'
  unit.events.change()
  assert.equal(label(dialog,'自定义单位').hidden,true)
  await save()
  assert.ok(!calls.some(([n])=>n==='add_source'))
  input('额度总额').value='200.25'
  await save()
  const draft=calls.find(([n])=>n==='add_source')[1].draft
  assert.deepEqual(structuredClone(draft.prepaid),{mode:'manual',total:200.25,unit:'核时'})
  assert.deepEqual(structuredClone(draft.primary),{used:'data.used',limit:'',hours:'',reset:''})
})

test('custom editor preserves enabled windows, drops consent and confirms deletion at the current revision',async()=>{
  const source={id:'new',name:'Example',url:'https://example.org/usage',revision:'first',saved:true}
  const primary={used:'data.used',limit:'data.limit',reset:'data.reset',hours:'5'}
  const weekly={...primary,used:'week.0.used',hours:'168'}
  let removed=false
  const {settings,dialog,calls,events,messages,live}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='clear_charts')return
    if(name==='list_electron_sources')return removed?[]:[{...source}]
    if(name==='inspect_extra_source')return {source,addresses:['192.0.2.1'],header:'X-API-Key',binding:'binding'}
    if(name==='source_draft')return {name:source.name,url:source.url,header:'api',primary,weekly,monthly:null}
    if(name==='edit_source'){source.revision='second';source.saved=false;return}
    if(name==='delete_source'){removed=true;return}
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  await live.events.click()
  await settings.read()
  settings.select('new:configure')
  await tick()
  const click=text=>label(dialog,text).events.click()
  await click('核对地址')
  const key=all(dialog).find(el=>el.type==='password')
  key.value='synthetic-unused'
  await click('编辑配置')
  assert.equal(key.value,'')
  assert.ok(!all(dialog).some(el=>el.type==='password'))
  const monthly=label(dialog,'启用月额度').children[0]
  assert.equal(label(dialog,'启用周额度').children[0].checked,true)
  assert.equal(monthly.checked,false)
  monthly.checked=true
  monthly.events.change()
  all(dialog).filter(el=>el.textContent==='已用字段')[2].children[0].value='month.used'
  label(dialog,'HTTPS 接口').children[0].value='https://other.example.org/quota'
  await click('保存配置')
  const edit=calls.find(([name])=>name==='edit_source')[1]
  assert.deepEqual(structuredClone(edit),{id:'new',revision:'first',draft:{
    name:'Example',url:'https://other.example.org/quota',header:'api',primary,weekly,
    monthly:{used:'month.used',limit:'',reset:'',hours:''}
  }})
  assert.equal(label(dialog,'保存并授权').disabled,true)
  assert.ok(!JSON.stringify(messages).includes('synthetic-unused'))
  assert.ok(!JSON.stringify(calls).includes('synthetic-unused'))
  await click('删除供应商')
  await click('取消')
  assert.equal(removed,false)
  await click('删除供应商')
  assert.equal(removed,false)
  await click('确认删除并忘记 Key')
  assert.equal(removed,true)
  assert.deepEqual(structuredClone(calls.find(([name])=>name==='delete_source')[1]),{id:'new',revision:'second'})
  assert.equal(dialog.open,false)
  assert.equal(messages.filter(m=>m.type==='changed'&&m.value==='new').length,2)
})

test('Codex settings group reset time and history actions into separate rows',()=>{
  const source=read('dist/settings.js')
  const part=name=>source.slice(source.indexOf('function '+name+'('),source.indexOf('\n}',source.indexOf('function '+name+'('))+2)
  function element(tag,className,textContent){
    return {textContent,dataset:{},children:[],append(...nodes){this.children.push(...nodes)},setAttribute(){},addEventListener(){}}
  }
  for(const active of [false,true]){
    const panel=element(), chart={children:[]}
    const children=['earlyEdit',...(active?['earlyRemove']:[]),'weeklyReport','weeklyExport']
      .map(id=>({id,key:id,label:id==='weeklyExport'?'导出':id,enabled:true}))
    vm.runInNewContext(part('action')+'\n'+part('charts')+'\ncharts(items)',{
      items:{codex:{children},balanceChart:chart,rateChart:chart},chartPage:'display',
      content:element(),group:title=>title==='OpenAI Codex'?panel:element(),element,
      controls(){},choices(){},chartEnabled:()=>false
    })
    const profile=panel.children[0].children[1].children[0]
    assert.equal(profile.dataset.destination,'tibo')
    assert.match(profile.title,/@thsottiaux/)
    assert.deepEqual(panel.children.map(row=>[row.children[0].textContent,
      ...row.children[1].children.filter(button=>button!==profile).map(button=>[button.textContent,button.dataset.key])]),[
      active?['提前重置',['修改时间','earlyEdit'],['移除时间','earlyRemove']]:['提前重置',['添加时间','earlyEdit']],
      ['用量历史',['查看','weeklyReport'],['导出','weeklyExport']]
    ])
  }
  const {settings,calls}=mock(()=>{})
  settings.open('tibo')
  assert.equal(calls.at(-1)[0],'widget_action')
  assert.equal(calls.at(-1)[1].action,'tibo')
})

test('widget and tray select the same week range without refreshing or replacing week data',async()=>{
  const {bridge,live,calls,settings,native,storage}=mock((name,args)=>{
    if (name==='refresh') return {providers:{}}
    if (name==='list_electron_sources') return []
    if (name==='codex_charts') return [{id:'week',weekOffset:args.weeklyOffset}]
    if (name==='widget_menu'||name==='open_weekly_report') return
    assert.fail(name)
  })
  bridge.preferences({balanceChart:'medium'})
  await live.events.click()
  const before=await bridge.state()
  await bridge.contextMenu()
  const menu=calls.at(-1)[1].items
  const choices=menu.find(i=>i.id==='codex').children.find(c=>c.id==='weeklyView')
  assert.equal(choices.label,'周视图终点')
  assert.deepEqual(Array.from(choices.children,c=>c.label),['整周结束','重置前'])
  assert.equal(choices.children[0].checked,true)
  await native.get('quota-action')({payload:'weeklyView:untilExpiry'})
  assert.equal((await bridge.state()).weeklyView,'untilExpiry')
  assert.equal(JSON.parse([...storage.values()][0]).weeklyView,'untilExpiry')
  bridge.weeklyView('week')
  assert.equal((await bridge.state()).weeklyView,'week')
  await native.get('quota-action')({payload:'weeklyReport'})
  assert.equal(calls.at(-1)[0],'open_weekly_report')
  assert.equal(calls.at(-1)[1].week,1)
  assert.equal(calls.at(-1)[1].exportDialog,false)
  assert.ok(!menu.find(i=>i.id==='codex').children.some(c=>c.id==='weeklyExport'))
  settings.select('weeklyExport')
  assert.equal(calls.at(-1)[0],'open_weekly_report')
  assert.equal(calls.at(-1)[1].exportDialog,true)
  assert.deepEqual((await bridge.state()).charts,before.charts)
  assert.equal(calls.filter(([name])=>name==='refresh').length,1)
  assert.equal(calls.filter(([name])=>name==='codex_charts').length,1)
})

test('old weekly preference is discarded and only the standalone report stays in menus',async()=>{
  const key='quota-deck-rust-display-v1'
  const storage=new Map([[key,JSON.stringify({preferences:{showLastWeek:true,balanceChart:'medium'}})]])
  const {settings,live,calls,bridge,trays}=mock((name,args)=>{
    if(name==='refresh')return {providers:{},weeklyDepth:1}
    if(name==='list_electron_sources')return []
    if(name==='codex_charts')return [{weekOffset:args.weeklyOffset}]
    if(name==='widget_menu')return
    assert.fail(name)
  },storage)
  await live.events.click()
  await bridge.contextMenu()
  const menus=[(await settings.read()).items,calls.find(([name])=>name==='widget_menu')[1].items]
  if(trays.length)menus.push(trays.at(-1).items)
  for(const items of menus){
    const codex=items.find(i=>i.id==='codex').children
    assert.ok(!codex.some(i=>i.id==='showLastWeek'))
    assert.ok(codex.some(i=>i.id==='weeklyReport'))
  }
  assert.equal((await bridge.state()).charts[0].weekOffset,0)
  bridge.stepWeek(1)
  await tick()
  assert.equal((await bridge.state()).charts[0].weekOffset,1)
  bridge.preferences({cardOpacity:77})
  assert.equal(Object.hasOwn(JSON.parse(storage.get(key)).preferences,'showLastWeek'),false)
  assert.equal(calls.filter(([name])=>name==='refresh').length,1)
})

test('explicit tray connect reports configuration failures and clears notices on recovery',async()=>{
  let broken=true
  const {native,settings,trays,bridge,calls}=mock(name=>{
    if(name==='refresh')return broken?{providers:{codex:{error:'请重新登录'}},historyNotice:'历史不可用'}:{providers:{}}
    if(name==='list_electron_sources'){
      if(broken)throw new Error('synthetic detail')
      return [{id:'custom',name:'Example',saved:false,needsReview:true}]
    }
    if(name==='widget_menu')return
    assert.fail(name)
  })
  assert.equal((await settings.read()).items.find(i=>i.id==='refresh').label,'连接')
  assert.equal(calls.length,0)
  await native.get('quota-action')({payload:'refresh'})
  assert.equal(calls.length,0)
  await native.get('quota-action')({payload:'connect'})
  await tick()
  await bridge.contextMenu()
  for(const {items} of [trays.at(-1),calls.at(-1)[1]]){
    const text=items.filter(i=>!i.enabled&&!i.id).map(i=>i.label).join(' ')
    assert.match(text,/配置读取失败/)
    assert.match(text,/历史不可用/)
    assert.match(text,/Codex：请重新登录/)
    assert.doesNotMatch(text,/synthetic detail/)
  }
  broken=false
  await bridge.refresh()
  await tick()
  assert.deepEqual(structuredClone(trays.at(-1).items.filter(i=>!i.id)),[])
  assert.equal((await bridge.state()).configNotice,null)
})

test('short week draws only actual events and keeps the countdown on its visible endpoint',()=>{
  const renderer=read('dist/renderer.js')
  const format=require('../../desktop/quota-format.js')
  const el=(_tag,_cls,textContent)=>({textContent,dataset:{},style:{},append(){},setAttribute(){}})
  const context={format,el,svgEl:el,updateTimeProgress(){},state:{earlyResetAt:10*HOUR},
    window:{QuotaFormat:format,addEventListener(){}},document:{createElementNS:el}}
  vm.createContext(context)
  for(const file of ['dist/chart-view.js','dist/early-reset.js']) vm.runInContext(read(file),context)
  vm.runInContext(renderer.slice(renderer.indexOf('function updateWindowMeta('),renderer.indexOf('function providerNote(')),context)
  function draw(end,expiries) {
    const meta={dataset:{},classList:{contains:()=>false,add(){}},
      replaceChildren(a,b){this.firstChild=a;this.lastChild=b}}
    const marks={replaceChildren(...items){this.items=items},append(item){this.items.push(item)}}
    const node={dataset:{periodMs:168*HOUR,resetAt:168*HOUR,earlyWeek:1,viewEnd:end,
        creditExpiries:JSON.stringify(expiries)},classList:{contains:()=>false},
      querySelector:sel=>({'.window-meta':meta,'.bar-resets':marks})[sel]}
    context.updateWindowMeta(node,6*HOUR)
    return {countdown:meta.firstChild.textContent,markers:marks.items}
  }
  for(const credits of [[],[12*HOUR]]) {
    const early=draw(10*HOUR,credits)
    assert.match(early.countdown,/4小时00分后提前重置/)
    assert.equal(early.markers.length,1)
    assert.match(early.markers[0].dataset.tooltip,/提前重置/)
    assert.equal(early.markers[0].style.left,'100%')
  }
  const credit=draw(8*HOUR,[8*HOUR])
  assert.match(credit.countdown,/2小时00分后到期/)
  assert.equal(credit.markers.length,1)
  assert.match(credit.markers[0].dataset.tooltip,/重置券/)
  assert.equal(draw(10*HOUR,[10*HOUR]).markers.length,2)
})

test('generated green forecast updates independently of the gold band',()=>{
  const renderer=read('dist/renderer.js')
  const start=renderer.indexOf('section.updateForecast = now =>')
  const end=renderer.indexOf('section.updateForecast(renderTime)', start)
  assert.ok(start>=0 && end>start)
  const attrs={}
  const path={setAttribute:(k,v)=>attrs[k]=v,getAttribute:k=>attrs[k],removeAttribute:()=>{},dataset:{}}
  const section={}
  const series={start:0,end:5*HOUR,cutoffLabel:'券到期',projection:{start:HOUR,end:5*HOUR,remaining:10,depleted:false}}
  vm.runInNewContext(renderer.slice(start,end),{section,diamond:{},forecast:path,guideHit:path,series,
    px:t=>t,py:v=>v,latestBalance:[HOUR,30],format:{formatNumber:String},basis:'',
    prefs:()=>({tuning:{gapFactor:1.5}}),state:{intervalMinutes:5}})
  section.updateForecast(HOUR)
  assert.match(path.dataset.tooltip,/券到期时剩余 10%/)
  series.cutoffLabel='提前重置'
  section.updateForecast(HOUR)
  assert.match(path.dataset.tooltip,/提前重置时剩余 10%/)
  assert.equal(attrs.d,'M'+HOUR+' 30 L'+5*HOUR+' 10')
})

test('followers only replot local readings and take over on the next poll',async()=>{
  let observing=true
  const {bridge,live,calls,timers}=mock(name=>{
    if(name==='refresh')return observing ? {observer:true,historyNotice:'只读跟随',
      providers:{glm:{data:{},dataAt:111}},followed:[{id:'example',name:'Example',
        revision:'r',display:{rate:true},provider:{data:{windows:[]},dataAt:123}}]} : {providers:{}}
    if(name==='supplier_charts')return {example:[]}
    if(name==='list_electron_sources')return []
  })
  await live.events.click()
  const first=await bridge.state()
  assert.equal(first.observer,true)
  assert.equal(first.fetchedAt,123)
  assert.equal(first.providers.example.dataAt,123)
  assert.ok(!calls.some(([name])=>name==='refresh_extra_source'||name==='list_electron_sources'))
  const [poll]=[...timers.entries()].find(([,ms])=>ms===30000)
  observing=false
  await poll()
  const next=await bridge.state()
  assert.equal(next.observer,false)
  assert.equal(next.providers.example,undefined)
  assert.ok(calls.some(([name])=>name==='list_electron_sources'))
  assert.equal(timers.get(poll),300000)
})

test('scheduled takeover inherits a deadline while an explicit refresh bypasses waiting',async()=>{
  const deadline = Date.now()+120000
  let seen=0
  const {bridge,live,calls,timers}=mock((name,args)=>{
    if (name==='refresh') {
      seen++
      if(seen===1)return {observer:true,providers:{}}
      if (args.automatic) return {observer:true,takeoverAt:deadline,providers:{glm:{data:{},dataAt:111}}}
      return {providers:{codex:{data:{},dataAt:222}}}
    }
    if (name==='list_electron_sources') return []
  })
  await live.events.click()
  const [poll]=[...timers.entries()].find(([,ms])=>ms===30000)
  await poll()
  assert.equal((await bridge.state()).nextRefreshAt,deadline)
  assert.equal((await bridge.state()).fetchedAt,111)
  assert.ok(!calls.some(([name])=>name==='list_electron_sources'))
  await bridge.refresh()
  const current=await bridge.state()
  assert.equal(current.observer,false)
  assert.equal(current.takeoverAt,null)
  assert.equal(current.fetchedAt,222)
  assert.deepEqual(calls.filter(([name])=>name==='refresh').map(([,args])=>args.automatic),[false,true,false])
})

test('native move survives capture loss and recovers a missing pointerup on the next press',()=>{
  const source=read('dist/renderer.js')
  const handlers=new Map()
  let ends=0
  const window={
    addEventListener:(type,fn,capture)=>handlers.set(type,{fn,capture}),
    quotaDeck:{gestureEnd(){ends++}}
  }
  const document={body:{classList:{remove(){}}}}
  const gesture=source.match(/function endWindowGesture\(\) \{[^]*?\n\}/)[0]
  const listeners=source.slice(source.indexOf("window.addEventListener('blur', () => {",source.indexOf(gesture)),
    source.indexOf("surface.addEventListener('pointerdown'",source.indexOf(gesture)))
  vm.runInNewContext(`let windowGesture={pointerId:1,target:{hasPointerCapture:()=>false}}
    ${gesture}
    ${listeners}`,{window,document})
  assert.equal(handlers.has('lostpointercapture'),false)
  const press=handlers.get('pointerdown')
  assert.equal(press.capture,true)
  press.fn({isPrimary:true,pointerId:2,button:0})
  assert.equal(ends,0)
  press.fn({isPrimary:true,pointerId:1,button:0})
  assert.equal(ends,1)
  handlers.get('pointerup').fn({pointerId:1})
  assert.equal(ends,1)
})

test('edge settings have their own group and a manual auto-hide opt-out survives reload',async()=>{
  for(const storage of [new Map(),new Map([['quota-deck-rust-display-v1','{"edgeLength":180}']])]){
    const {settings,bridge,calls}=mock(()=>{},storage)
    const {items}=await settings.read()
    const edge=items.find(i=>i.id==='edge')
    assert.equal(edge.label,'贴边模式')
    assert.equal(edge.children[0].label,'启用')
    assert.deepEqual(edge.children.map(i=>i.id),['edgeAutoHide','edgeSource','edgeTheme','edgeDirection','edgeLength'])
    assert.equal(edge.children[1].label,'选择数据源')
    assert.equal(edge.children[1].children.find(c=>c.checked).label,'自动')
    assert.equal(edge.children[0].checked,true)
    assert.ok(!items.find(i=>i.id==='window').children.some(i=>i.id.startsWith('edge')))
    await bridge.onDock(()=>{})
    assert.ok(calls.some(([name,args])=>name==='dock_widget'&&args.action==='configure'&&args.enabled))
    settings.select('edgeAutoHide')
    await tick()
    const reloaded=mock(()=>{},storage)
    const after=(await reloaded.settings.read()).items.find(i=>i.id==='edge').children
    assert.deepEqual(after.map(i=>i.id),['edgeAutoHide'])
    assert.equal(after[0].checked,false)
    await reloaded.bridge.onDock(()=>{})
    reloaded.bridge.moveStart()
    reloaded.bridge.gestureStep()
    assert.equal(reloaded.calls.length,1)
    assert.equal(reloaded.calls[0][0],'dock_widget')
    assert.equal(reloaded.calls[0][1].action,'drag')
    assert.equal(reloaded.calls[0][1].enabled,false)
  }
})

test('the two percent template fields persist separately without changing modes or tray labels',async()=>{
  const {settings,bridge,storage,trays}=mock(name=>assert.fail(name))
  let model=await settings.read()
  settings.subscribe(next=>{model=next})
  const fields=()=>settings.percentTemplates(model.percentTemplates).children[1].children
  const modes=model.items.find(item=>item.id==='appearance').children.find(item=>item.id==='barMode').children
  assert.deepEqual(modes.map(item=>[item.label,item.trailingIcon]),[['用量模式','◧'],['余量模式','◨']])
  const [used,remaining]=fields()
  assert.equal(used.placeholder,'已用 {used} {unit}')
  assert.equal(remaining.placeholder,'余 {remaining} {unit}')
  assert.equal(used.value,'')
  assert.equal(remaining.value,'')
  settings.select('barMode:remaining')
  used.value='已用 {used}% 余 {remaining}%'
  used.events.input({isComposing:true})
  assert.equal(model.percentTemplates.used,'')
  used.events.compositionend()
  remaining.value='剩 {remaining}%'
  remaining.events.input({isComposing:false})
  assert.equal((await bridge.state()).preferences.showRemaining,true)
  settings.select('barMode:used')
  await tick()
  assert.deepEqual(fields().map(input=>input.value),[used.value,remaining.value])
  assert.ok(!JSON.stringify(trays).includes('{remaining}'))
  const restart=mock(name=>assert.fail(name),storage)
  const reloaded=await restart.settings.read()
  assert.deepEqual(reloaded.percentTemplates,{used:used.value,remaining:remaining.value})
  const second=restart.settings.percentTemplates(reloaded.percentTemplates).children[1].children[1]
  second.value=''
  second.events.input({isComposing:false})
  assert.deepEqual((await restart.bridge.state()).percentTemplates,{used:used.value,remaining:''})
})

test('Codex hides the entire credit row at zero and restores counts and expiry details',()=>{
  const source=read('dist/renderer.js')
  const fn=source.slice(source.indexOf('function updateCardBody('),source.indexOf('function updateCard('))
  const el=(tag,className,textContent)=>({className,textContent,dataset:{},children:[],
    append(...nodes){this.children.push(...nodes)},replaceChildren(){this.children=[]}})
  const body=el(),card={dataset:{provider:'codex'},querySelector:()=>body}
  const render=vm.runInNewContext(fn+'\nupdateCardBody',{
    el,providerNote:()=>null,format:require('../../desktop/quota-format.js')
  })
  const now=Date.now()
  for(const credits of [2,0,undefined,1,0]){
    render(card,{data:{credits,creditExpiries:[now+HOUR]}},now)
    assert.equal(body.children.length,credits>0?1:0)
    if(credits>0){
      const [line]=body.children
      assert.equal(line.className,'quota-line credit-line')
      assert.equal(line.children[1].textContent,'余 '+credits+' 张可用')
      assert.match(line.children[1].dataset.tooltip,/重置券到期日期/)
    }
  }
})

test('prepaid range choices are per source, local and independent of reset cycles',async()=>{
  const display={balance:true,rate:true}
  const prepaid={mode:'manual',unit:'核时',total:200}
  const sources=[{id:'wallet',name:'Example',prepaid},{id:'cycle',name:'Other'}]
    .map(s=>({...s,saved:true,revision:'r',display}))
  const {bridge,events,calls,settings,storage,messages}=mock((name,args)=>{
    if(name==='smoke_test')return false
    if(name==='refresh')return {providers:{}}
    if(name==='list_electron_sources')return sources
    if(name==='refresh_extra_source')return {source:sources.find(s=>s.id===args.id),
      provider:{data:{windows:[]}},prepaidSamples:[[123,86.4,113.6,60000]]}
    if(name==='codex_charts')return []
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const ids=id=>messages.findLast(m=>m.type==='model').value.items.find(x=>x.id==='extra')
    .children.find(x=>x.id==='provider-'+id).children.map(o=>o.id)
  assert.ok(ids('cycle').includes('chartPeriod'))
  assert.ok(!ids('cycle').includes('range'))
  assert.ok(!ids('cycle').includes('decimals'))
  assert.ok(ids('wallet').includes('decimals'))
  assert.equal((await bridge.state()).extraProviders.find(s=>s.id==='wallet').display.decimals,2)
  const decimals=messages.findLast(m=>m.type==='model').value.items.find(x=>x.id==='extra')
    .children.find(x=>x.id==='provider-wallet').children.find(o=>o.id==='decimals')
  const [minus,spin,plus]=settings.decimalPlaces(decimals).children[1].children
  assert.equal(spin.type,'number')
  assert.deepEqual([spin.min,spin.max,spin.step,spin.value],['0','6','1','2'])
  plus.click()
  assert.equal(spin.value,'3')
  minus.click()
  assert.equal(spin.value,'2')
  spin.value='0'
  spin.events.input()
  assert.equal((await bridge.state()).extraProviders.find(s=>s.id==='wallet').display.decimals,0)
  assert.equal(minus.disabled,true)
  assert.equal(plus.disabled,false)
  for(const invalid of ['','-1','1.5','7']){
    spin.value=invalid
    spin.events.input()
    spin.events.blur()
    assert.equal(spin.value,'0')
  }
  spin.value='6'
  spin.events.input()
  assert.equal(plus.disabled,true)
  assert.equal(minus.disabled,false)
  assert.ok(ids('wallet').includes('weekStart'))
  settings.select('wallet:weekStart:mon')
  settings.select('wallet:range:around')
  assert.ok(!ids('wallet').includes('weekStart'))
  assert.ok(!ids('wallet').includes('monthRange'))
  settings.select('wallet:range:month')
  assert.ok(ids('wallet').includes('monthRange'))
  settings.select('wallet:monthRange:around')
  const state=await bridge.state()
  assert.deepEqual(state.providers.wallet.prepaidSamples,[[123,86.4,113.6,60000]])
  assert.equal(state.providers.cycle.prepaidSamples,undefined)
  assert.equal(state.extraProviders.find(s=>s.id==='wallet').display.monthRange,'around')
  const saved=JSON.parse(storage.get('quota-deck-rust-display-v1')).extraDisplay
  assert.deepEqual(saved.wallet,{decimals:6,range:'month',weekStart:'mon',monthRange:'around'})
  assert.equal(calls.filter(([n])=>n==='refresh_extra_source').length,2)
})

test('remaining mode, edge length and native actions are display-only',async()=>{
  const storage=new Map()
  const {settings,bridge,calls,native,trays}=mock(name=>{
    if(name==='dock_widget')return
    assert.fail(name)
  },storage)
  const model=await settings.read()
  assert.equal(model.appearance.edgeLength,96)
  assert.equal(model.ranges.edgeLength.sliderMax,400)
  settings.select('barMode:remaining')
  settings.adjust('edgeLength',1080)
  settings.adjust('edgeLength',42)
  await tick()
  const persisted=await mock(()=>{},storage).bridge.state()
  assert.equal(persisted.preferences.showRemaining,true)
  assert.equal(persisted.edgeAutoHide,true)
  assert.equal(persisted.edgeLength,1080)
  assert.ok(!JSON.stringify(trays.at(-1)).includes('贴边条长度'))
  let view
  await bridge.onDock(next=>{view=next})
  native.get('quota-dock')({payload:{edge:'right',folded:true,length:900}})
  assert.equal(view.folded,true)
  bridge.moveStart()
  bridge.gestureStep()
  bridge.gestureStep()
  assert.equal(calls.filter(([name,args])=>name==='dock_widget'&&args.action==='drag').length,1)
  bridge.expandDock()
  settings.select('edgeAutoHide')
  assert.equal(calls.at(-1)[1].enabled,false)
  assert.ok(calls.every(([name])=>name==='dock_widget'))
  assert.equal((await bridge.state()).disconnected,true)
})

test('old paired directions initialize both axes and independent edits persist',async()=>{
  for(const reverse of [false,true]){
    const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({edgeReverse:reverse})]])
    const app=mock(name=>assert.fail(name),storage)
    const initial=await app.bridge.state()
    assert.equal(initial.edgeLeft,reverse)
    assert.equal(initial.edgeBottom,reverse)
    app.settings.select(reverse?'edgeVertical:top':'edgeVertical:bottom')
    const restored=await mock(name=>assert.fail(name),storage).bridge.state()
    assert.equal(restored.edgeLeft,reverse)
    assert.equal(restored.edgeBottom,!reverse)
  }
})

test('edge direction symbols and the selected sides stay fixed across quota modes',async()=>{
  const {settings,bridge,trays}=mock(name=>assert.fail(name))
  let model=await settings.read()
  settings.subscribe(next=>{model=next})
  for(const left of [false,true])for(const bottom of [false,true]){
    settings.select(left?'edgeHorizontal:left':'edgeHorizontal:right')
    settings.select(bottom?'edgeVertical:bottom':'edgeVertical:top')
    for(const remaining of [false,true]){
      settings.select(remaining?'barMode:remaining':'barMode:used')
      await tick()
      const direction=model.items.find(i=>i.id==='edge').children.find(i=>i.id==='edgeDirection')
      assert.equal(direction.label,'进度条方向')
      const [horizontal,vertical]=direction.children
      const prefix=remaining?'余量靠':'用量靠'
      assert.deepEqual(horizontal.children.map(i=>[i.symbols,i.label,i.checked]),
        [['◧',prefix+'左',left],['◨',prefix+'右',!left]])
      assert.deepEqual(vertical.children.map(i=>[i.symbols,i.label,i.checked]),
        [['⬒',prefix+'上',!bottom],['⬓',prefix+'下',bottom]])
      assert.equal((await bridge.state()).edgeLeft,left)
      assert.equal((await bridge.state()).edgeBottom,bottom)
      const menu=trays.at(-1).items.find(i=>i.id==='edge')
      assert.deepEqual(Array.from(menu.children,i=>i.id),['edgeAutoHide','edgeSource','edgeTheme','edgeDirection'])
    }
  }
})

test('mini direction and power are independent, persisted and apply the same minimum to native docking and settings',async()=>{
  const {settings,bridge,calls,storage,native,trays}=mock(name=>assert.equal(name,'dock_widget'))
  const model=await settings.read()
  assert.equal(model.ranges.edgeLength.min,80)
  assert.equal((await bridge.state()).edgePower,false)
  assert.equal((await bridge.state()).edgeLeft,false)
  let power
  settings.subscribe(model=>{power=model})
  assert.equal((await bridge.state()).edgeAutoHide,true)
  settings.adjust('edgeLength',84)
  settings.select('edgeHorizontal:left')
  assert.equal((await bridge.state()).edgePower,false)
  assert.equal(calls.at(-1)[1].length,84)
  await native.get('quota-action')({payload:'edgeTheme:power'})
  settings.adjust('edgeLength',95)
  assert.equal(power.appearance.edgeLength,112)
  assert.equal(power.ranges.edgeLength.min,112)
  assert.equal(power.ranges.edgeLength.initial,112)
  assert.equal(calls.at(-1)[1].length,112)
  await tick()
  assert.ok(JSON.stringify(trays.at(-1)).includes('edgeTheme:power'))
  const restart=mock(name=>assert.equal(name,'dock_widget'),storage)
  restart.settings.subscribe(model=>{power=model})
  await restart.bridge.onDock(()=>{})
  assert.equal(restart.calls.at(-1)[1].length,112)
  assert.equal((await restart.bridge.state()).edgeLeft,true)
  const theme=power.items.find(i=>i.id==='edge').children.find(i=>i.id==='edgeTheme')
  const picker=restart.settings.rateMode(theme).children[1]
  assert.deepEqual(picker.children.map(o=>o.textContent),['标准','红警电量管'])
  assert.equal(picker.children.find(o=>o.selected).value,'edgeTheme:power')
  picker.value='edgeTheme:standard'
  picker.events.change()
  assert.equal(restart.calls.at(-1)[1].length,84)
  assert.equal((await restart.bridge.state()).edgeLeft,true)
  restart.settings.adjust('edgeLength',540)
  restart.settings.select('edgeHorizontal:right')
  restart.settings.select('edgeTheme:power')
  assert.equal(power.appearance.edgeLength,540)
  assert.equal((await restart.bridge.state()).edgeLeft,false)
})

test('native resize leaves edge attachment in place',async()=>{
  const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({edgeAutoHide:true})]])
  const {bridge,calls}=mock(()=>[],storage)
  bridge.resizeStart('e')
  await tick()
  assert.deepEqual(calls,[['native_resize','East']])
})

test('the Windows resize hover switches on the web outline without changing lock or folded rules', ()=>{
  const {native,classes}=mock(()=>[])
  const hover=native.get('quota-native-resize-hover')
  hover({payload:true})
  assert.ok(classes.has('native-resize-hover'))
  hover({payload:false})
  assert.ok(!classes.has('native-resize-hover'))
  assert.equal(read('dist/bridge.js').split("listen?.('quota-native-resize-hover'").length,2)
  assert.match(read('dist/widget-layout.css'),/body\.native-resize-hover:not\(\.locked\):not\(\.folded\) #surface/)
})

test('the footer does not expose the connection button and the mini uses card opacity',()=>{
  const {live}=mock(()=>[])
  assert.equal(live.hidden,true)
  const css=read('dist/widget-layout.css')
  assert.match(css,/#edge-tab \{ background: rgb\(var\(--panel-rgb\) \/ var\(--card-alpha\)\)/)
  const background=read('dist/edge-power.css').match(/background: linear-gradient\(110deg,[^;]+/)[0]
  assert.equal(background.split('var(--card-alpha)').length-1,4)
  assert.match(css,/#edge-tab:hover:not\(:focus-visible\) \{ border-color: var\(--card-border-hover\)/)
  assert.match(css,/#footer \.footer-button\[hidden\] \{ display: none/)
})

test('daily hover follows the green edge above all curves without changing date boundaries',()=>{
  const context={window:{}}
  vm.runInNewContext(read('dist/chart-view.js'),context)
  const {progressTooltip,dayHoverRect}=context.window.quotaCharts
  assert.equal(progressTooltip(19.9,10.1),'时间进度 20%（落后 10%）')
  assert.equal(progressTooltip(40,65),'时间进度 40%（领先 25%）')
  assert.equal(progressTooltip(40,40),'时间进度 40%（与时间进度持平）')
  assert.equal(progressTooltip(null,15),'')
  for (const top of [15,94,97]) {
    const hit=dayHoverRect(20,90,top)
    assert.equal(hit.x,20)
    assert.equal(hit.width,70)
    assert.equal(hit.y,top-2)
    assert.equal(hit.y+hit.height,97)
  }
  assert.match(read('dist/renderer.js'),/svg\.append\(guideHit\)\s+svg\.append\(\.\.\.dailyHits\)/)
  assert.match(read('dist/renderer.js'),/tooltipPoint = \{ x: event.clientX, y: event.clientY \}/)
  assert.match(read('dist/renderer.js'),/progressTooltip\(percent, node\.dataset\.used/)
  assert.match(read('dist/widget-layout.css'),/\.chart-daily-hit \{ fill: transparent; pointer-events: all/)
})

test('edge source pins a visible supplier window by ID without making requests',async()=>{
  const source={id:'wallet',name:'Example',revision:'one',saved:true,
    prepaid:{unit:'积分',mode:'balance'},viewSlots:[{id:'primary',label:'主窗口'}]}
  const storage=new Map()
  const respond=name=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources')return [source]
    if(name==='refresh')return {providers:{codex:{data:{windows:[
      {id:'primary_window',periodMs:5*HOUR,usedPercent:20},
      {id:'secondary_window',periodMs:168*HOUR,usedPercent:70}]}}}}
    if(name==='refresh_extra_source')return {source,provider:{data:{windows:[{id:'primary',balance:5}]}}}
    if(name==='codex_charts')return []
    assert.fail(name)
  }
  const app=mock(respond,storage)
  await app.events.get('DOMContentLoaded')()
  const selector=app=>app.messages.findLast(m=>m.type==='model').value.items.find(x=>x.id==='edge').children[1]
  const menu=selector(app)
  assert.deepEqual(menu.children.map(x=>x.label),['自动','OpenAI Codex（5 小时）','OpenAI Codex（周额度）','Example（余额）'])
  const before=app.calls.length
  assert.ok(menu.children.every(item=>item.type==='checkbox'))
  app.settings.select('edgeSource:wallet:primary')
  assert.deepEqual((await app.bridge.state()).edgeSources,['wallet:primary'])
  assert.equal(app.settings.edgeSource(selector(app)).children[1].title,'Example（余额）')
  assert.deepEqual(selector(app).children.map(x=>x.id),menu.children.map(x=>x.id))
  app.bridge.preferences({order:['wallet','glm','codex']})
  assert.deepEqual(selector(app).children.map(x=>x.label),['自动','Example（余额）','OpenAI Codex（5 小时）','OpenAI Codex（周额度）'])
  assert.equal(selector(app).children[1].checked,true)
  assert.equal(app.calls.length,before)
  source.name='Renamed'
  const next=mock(respond,storage)
  await next.events.get('DOMContentLoaded')()
  assert.equal(selector(next).children.find(x=>x.checked).label,'Renamed（余额）')
  next.settings.select('visible-wallet')
  assert.equal(selector(next).children.find(x=>x.checked).id,'auto')
  assert.ok(!selector(next).children.some(x=>x.id==='wallet:primary'))
  next.settings.select('visible-wallet')
  next.settings.select('edgeSource:codex:secondary_window')
  const multi=mock(respond,storage)
  await multi.events.get('DOMContentLoaded')()
  assert.deepEqual(Array.from((await multi.bridge.state()).edgeReadings,x=>x.label),['Renamed（余额）','OpenAI Codex（周额度）'])
  multi.settings.select('edgeSource:auto')
  assert.equal((await multi.bridge.state()).edgeReadings.length,0)
})

test('legacy edge pin migrates and stacked readings keep the configured length in window order',async()=>{
  const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({
    edgeSource:'codex:secondary_window',edgeLength:100
  })]])
  const app=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources'||name==='codex_charts')return []
    if(name==='refresh')return {providers:{codex:{data:{windows:[
      {id:'primary_window',periodMs:5*HOUR,usedPercent:20},
      {id:'secondary_window',periodMs:168*HOUR,usedPercent:70}]}}}}
    if(name!=='dock_widget')assert.fail(name)
  },storage)
  await app.events.get('DOMContentLoaded')()
  await app.bridge.onDock(()=>{})
  const select=slot=>app.settings.select('edgeSource:codex:'+slot)
  const fields=async()=>Array.from((await app.bridge.state()).edgeReadings,x=>x.caption)
  assert.deepEqual(await fields(),['Codex 周'])
  select('primary_window')
  assert.deepEqual(await fields(),['Codex 5h','Codex 周'])
  select('secondary_window')
  assert.deepEqual(await fields(),['Codex 5h'])
  select('primary_window')
  assert.deepEqual(await fields(),[])
  assert.deepEqual(app.calls.filter(([name])=>name==='dock_widget').map(([,args])=>[args.length,args.lanes]),
    [[100,1],[100,2],[100,1]])
})

test('edge source switches the readout, meter and coupon timer together',()=>{
  const source=read('dist/renderer.js')
  const fn=name=>source.match(new RegExp('function '+name+'\\([^]*?\\n}'))[0]
  const state={preferences:{order:['codex','glm','wallet'],visible:['codex','glm','wallet']},
    edgePower:true,extraProviders:[{id:'wallet',prepaid:{unit:'积分'},display:{decimals:1}}],
    providers:{
      codex:{data:{credits:1,windows:[{id:'primary_window',usedPercent:24,periodMs:5*HOUR},
        {id:'secondary_window',usedPercent:42,periodMs:168*HOUR}]}},
      glm:{data:{tokenWindow:{usedPercent:12,periodMs:5*HOUR},weeklyWindow:{usedPercent:95}}},
      wallet:{data:{windows:[{id:'primary',balance:8.25},{id:'weekly',periodMs:168*HOUR,usedPercent:77}]}}
    }}
  const value={},label={},meter={replaceChildren(){}}
  const edgeTab={dataset:{},style:{setProperty(){}},
    querySelector:s=>({'.edge-label':label,'.edge-meter':meter,'.edge-value':value})[s]}
  let used,credits
  const context={state,edgeTab,document:{body:{dataset:{dock:'left'}}},format:require('../../desktop/quota-format.js'),
    window:{quotaCreditTimer(_,data){credits=data?.credits},quotaPowerMeter(_,n){used=n}}}
  const update=vm.runInNewContext([fn('prefs'),fn('displayPercent'),fn('updateEdgeTab'),'updateEdgeTab'].join('\n'),context)
  const show=key=>{
    state.edgeReadings=key==='auto'?[]:[{id:key}]
    update()
    return [value.textContent,used,credits]
  }
  assert.deepEqual(show('auto'),['42%',42,1])
  assert.deepEqual(show('codex:primary_window'),['24%',24,1])
  assert.equal(label.textContent,'5h')
  assert.deepEqual(show('glm:tokenWindow'),['12%',12,undefined])
  assert.deepEqual(show('glm:weeklyWindow'),['95%',95,undefined])
  assert.deepEqual(show('wallet:primary'),['8.3 积分',null,undefined])
  assert.equal(edgeTab.dataset.balance,'true')
  assert.deepEqual(show('wallet:weekly'),['77%',77,undefined])
  assert.equal(edgeTab.dataset.balance,undefined)
  delete state.providers.wallet
  assert.deepEqual(show('wallet:primary'),['—',null,undefined])
  state.preferences.visible=['codex']
  assert.deepEqual(show('wallet:primary'),['42%',42,1])
})

test('simultaneous edge readings keep independent meters and one Codex timer',()=>{
  const state={preferences:{order:['wallet','codex'],visible:['wallet','codex'],showRemaining:true},
    edgePower:true,extraProviders:[{id:'wallet',prepaid:{unit:'核时'},display:{decimals:0}}],
    providers:{wallet:{data:{windows:[{id:'primary',balance:12,used:8,total:20}]}},
      codex:{data:{credits:1,windows:[{id:'week',usedPercent:93},{id:'short',usedPercent:24}]}}},
    edgeReadings:[{id:'wallet:primary',caption:'模拟'},{id:'codex:week',caption:'周'},{id:'codex:short',caption:'5h'}]}
  const el=(_,cls)=>({cls,children:[],dataset:{},style:{setProperty(k,v){this[k]=v}},
    append(...nodes){for(const n of nodes){this.children.push(n);n.remove=()=>this.children.splice(this.children.indexOf(n),1)}},
    replaceChildren(){this.children=[]},
    querySelectorAll(s){return this.children.filter(c=>'.'+c.cls===s)},
    querySelector(s){return this.querySelectorAll(s)[0]}})
  const edgeTab=el()
  edgeTab.append(el('span','edge-meter'),el('span','edge-label'),el('strong','edge-value'))
  const timers=[],window={quotaCreditTimer(_,data,now,caption,holder){timers.push([data?.credits,holder])},quotaPowerMeter(node,v){node.used=v}}
  const source=read('dist/renderer.js')
  const fn=name=>source.match(new RegExp('function '+name+'\\([^]*?\\n}'))[0]
  const update=vm.runInNewContext([fn('prefs'),fn('displayPercent'),fn('updateEdgeTab'),'updateEdgeTab'].join('\n'),
    {window,state,edgeTab,el,document:{body:{dataset:{dock:'top'}}},format:require('../../desktop/quota-format.js')})
  update()
  const parts=edgeTab.querySelectorAll('.edge-reading')
  assert.deepEqual(parts.map(p=>p.querySelector('.edge-value').textContent),['12 核时','7%','76%'])
  assert.deepEqual(parts.map(p=>p.querySelector('.edge-meter').used),[40,93,24])
  assert.equal(parts[0].style['--edge-percent'],'60%')
  assert.equal(edgeTab.style['--edge-lanes'],3)
  assert.equal(parts[1].dataset.level,'red')
  assert.deepEqual(timers,[[1,parts[1]]])
  delete state.providers.wallet
  update()
  assert.equal(parts[0].querySelector('.edge-value').textContent,'—')
  assert.equal(parts[2].querySelector('.edge-value').textContent,'76%')
  state.edgeReadings=state.edgeReadings.slice(-1)
  update()
  assert.equal(edgeTab.querySelectorAll('.edge-reading').length,0)
  assert.equal(edgeTab.querySelector('.edge-value').textContent,'76%')
})

test('the mini tab anchors the displayed metric to the selected side in both themes',()=>{
  const source=read('dist/renderer.js')
  const fn=name=>source.match(new RegExp('function '+name+'\\([^]*?\\n}'))[0]
  const state={preferences:{order:['codex'],visible:['codex']},
    percentTemplates:{used:'已用 {used}% 余 {remaining}%',remaining:'余 {remaining}%'},
    providers:{codex:{data:{windows:[{usedPercent:30}]}}}}
  const meter={replaceChildren(){}},value={}
  const edgeTab={dataset:{},style:{setProperty(){}},
    querySelector:s=>({'.edge-label':{},'.edge-meter':meter,'.edge-value':value})[s]}
  const context={state,edgeTab,document:{body:{dataset:{}}},format:require('../../desktop/quota-format.js'),
    window:{quotaCreditTimer(){},quotaPowerMeter(node,used){assert.equal(node,meter);assert.equal(used,30)}}}
  const update=vm.runInNewContext([fn('prefs'),fn('displayPercent'),fn('updateEdgeTab'),'updateEdgeTab'].join('\n'),context)
  for(const power of [false,true]){
    state.edgePower=power
    for(const dock of ['left','right','top','bottom'])for(const reverse of [false,true]){
      context.document.body.dataset.dock=dock
      state.edgeLeft=reverse
      state.edgeBottom=!reverse
      for(const remaining of [true,false]){
        state.preferences.showRemaining=remaining
        update()
        assert.equal(value.textContent,remaining?'70%':'30%')
        // Unmirrored, the CSS fill and the power lamps put usage on the left and remaining on the right.
        const rightOrTop=edgeTab.dataset.reverse==='true'?!remaining:remaining
        assert.equal(rightOrTop,['left','right'].includes(dock)?reverse:!reverse,
          JSON.stringify({dock,power,reverse,remaining}))
      }
    }
  }
})

test('the mini tab prefers Codex weekly data and preserves time and warning level in remaining mode',()=>{
  const format=require('../../desktop/quota-format.js')
  const now=Date.UTC(2026,11,13,12)
  const week=7*format.DAY_MS
  const quota={usedPercent:92,periodMs:week,resetAt:now+week/2}
  const state={providers:{glm:{data:{tokenWindow:{usedPercent:5}}},
    codex:{data:{windows:[{usedPercent:40},quota]}}}}
  const prefs={order:['glm','codex'],visible:['glm','codex'],showRemaining:false}
  const marks=[],value={},label={}
  const meter={replaceChildren(){marks.length=0},append(n){marks.push(n)}}
  const edgeTab={dataset:{},style:{setProperty(){}},setAttribute(){},
    querySelector:s=>({'.edge-label':label,'.edge-meter':meter,'.edge-value':value})[s]}
  const source=read('dist/renderer.js')
  const fn=name=>source.match(new RegExp('function '+name+'\\([^]*?\\n}'))[0]
  const context={edgeTab,state,document:{body:{dataset:{dock:'top'}}},prefs:()=>prefs,format,window:{quotaCreditTimer(){}},el:(_,cls)=>({cls,style:{}})}
  const update=vm.runInNewContext(fn('displayPercent')+'\n'+fn('updateEdgeTab')+'\nupdateEdgeTab',context)
  update(now)
  assert.equal(value.textContent,'92%')
  assert.equal(label.textContent,'周')
  const ticks=marks.map(m=>m.style.left)
  assert.ok(ticks.length>=7)
  assert.equal(ticks.at(-1),'50%')
  prefs.showRemaining=true
  update(now)
  assert.equal(value.textContent,'8%')
  assert.equal(label.textContent,'周')
  assert.equal(edgeTab.dataset.level,'red')
  assert.deepEqual(marks.map(m=>m.style.left),ticks)
  assert.equal(quota.usedPercent,92)
  state.edgePower=true
  state.edgeLeft=true
  let used
  context.window.quotaPowerMeter=(node,n)=>{assert.equal(node,meter);used=n}
  update(now)
  assert.equal(edgeTab.dataset.reverse,'true')
  assert.equal(edgeTab.dataset.power,'true')
  assert.equal(used,92)
  assert.equal(label.textContent,'周余')
  assert.equal(value.textContent,'8%')
  assert.deepEqual(marks.map(m=>m.style.left),ticks)
  state.providers={}
  update(now)
  assert.equal(used,null)
  assert.equal(value.textContent,'—')
})

test('power lamps sweep through amber, settle at solid endpoints and respect reduced motion',()=>{
  const lamps=new Map()
  const ctx={fillRect(x,y,w,h){if(y===7 && x>=5 && x<101)lamps.set(x,this.fillStyle)}}
  const meter={clientWidth:96,prepend(){}}
  let motion=false, frame
  const window={}
  vm.runInNewContext(read('dist/edge-power.js'),{
    window,document:{createElement:()=>({getContext:()=>ctx})},
    matchMedia:()=>({matches:!motion}),performance:{now:()=>0},
    requestAnimationFrame:f=>{frame=f},cancelAnimationFrame:()=>{frame=null}
  })
  const update=value=>window.quotaPowerMeter(meter,value)
  const colors=()=>[...new Set(lamps.values())]
  update(null)
  const idle=colors()[0]
  update(0)
  const green=colors()[0]
  assert.equal(colors().length,1)
  assert.notEqual(green,idle)
  motion=true
  update(100)
  frame(210)
  const [red,amber,remaining]=colors()
  assert.equal(remaining,green)
  assert.notEqual(red,amber)
  assert.equal([...lamps.values()].filter(c=>c===green).length,15)
  frame(420)
  assert.deepEqual(colors(),[red])
  motion=false
  update(25)
  assert.deepEqual(colors(),[red,amber,green])
  assert.equal([...lamps.values()].filter(c=>c===green).length,23)
  for(const value of [1,99]){
    update(value)
    assert.equal(colors()[0],red)
    assert.equal(colors().at(-1),green)
  }
  update(0)
  assert.deepEqual(colors(),[green])
})

test('coupon countdown skips used or expired entries, changes precision and releases its clock',()=>{
  const window={},body={dataset:{dock:'left'}}
  const tab={setAttribute(_,value){this.label=value},append(node){this.timer=node}}
  let job,now=0
  vm.runInNewContext(read('dist/edge-power.js'),{
    window,Date:{now:()=>now},document:{body,createElement:()=>({
      dataset:{},setAttribute(){},remove(){delete tab.timer}
    })},clearTimeout:()=>{job=null},setTimeout:(fn,delay)=>{job={fn,delay}}
  })
  const data={credits:2,creditExpiries:[0,NaN,36*HOUR,1500]}
  const update=()=>window.quotaCreditTimer(tab,data,now,'周 25%')
  update()
  assert.equal(tab.timer.textContent,'00时\n00分\n02秒')
  assert.equal(job.delay,500)
  now=500
  job.fn()
  assert.match(tab.label,/01秒到期/)
  now=1500
  job.fn()
  assert.equal(tab.timer.textContent,'1天\n11时\n59分')
  assert.equal(tab.timer.dataset.urgent,'false')
  body.dataset.dock='top'
  now=35*HOUR
  update()
  assert.equal(tab.timer.textContent,'01:00:00')
  assert.equal(tab.timer.dataset.urgent,'true')
  data.credits=0
  update()
  assert.equal(tab.timer,undefined)
  assert.equal(tab.label,'周 25%')
  assert.equal(job,null)
  data.credits=1
  update()
  tab.hidden=true
  job.fn()
  assert.equal(job,null)
})

test('list tests use saved settings and prevent duplicate requests without collecting samples',async()=>{
  let finish
  const {settings,events,messages,calls}=mock(name=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources')return [{id:'local',name:'Local',saved:true,loopback:true,revision:'v1'},
      {id:'offline',name:'Offline',saved:false}]
    if(name==='refresh')return {providers:{}}
    if(name==='refresh_extra_source')return {source:{revision:'v1'},provider:{data:{windows:[]}}}
    if(name==='codex_charts')return []
    if(name==='codex_network')return {mode:'direct',address:''}
    if(name==='test_codex_network')return 'login'
    if(name==='test_source')return new Promise(resolve=>{finish=resolve})
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const testFor=id=>messages.findLast(m=>m.type==='model').value.items.find(x=>x.id==='extra')
    .children.find(x=>x.id==='provider-'+id).children.find(x=>x.id==='test')
  const before=calls.length
  assert.equal(testFor('offline').enabled,false)
  for(const id of ['glm','local']){
    const item=testFor(id)
    assert.equal(item.label,'测试连接')
    settings.select(item.key)
    assert.equal(testFor(id).enabled,false)
    settings.select(item.key)
    finish()
    await tick()
    assert.equal(testFor(id).enabled,true)
  }
  settings.select(testFor('codex').key)
  await tick()
  assert.deepEqual(structuredClone(calls.slice(before)),[
    ['test_source',{id:'glm',revision:''}],['test_source',{id:'local',revision:'v1'}],
    ['codex_network',undefined],['test_codex_network',{config:{mode:'direct',address:''}}]])
  assert.ok(messages.some(m=>m.type==='codexTest'&&m.value==='login'))
})

test('Codex network drafts stay in settings; testing is read-only and save refreshes once',async()=>{
  const {settings,dialog,calls,messages,storage,events}=mock((name,args)=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources'||name==='codex_charts')return []
    if(name==='refresh')return {providers:{}}
    if(name==='codex_network')return {mode:'auto',address:''}
    if(name==='test_codex_network')return 'login'
    if(name==='save_codex_network')return args.config
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const model=await settings.read()
  const group=model.items.find(item=>item.id==='extra').children.find(item=>item.id==='provider-codex')
  assert.equal(group.children[0].label,'网络设置')
  settings.select(group.children[0].key)
  await tick()
  const click=text=>label(dialog,text).events.click()
  const address=label(dialog,'代理地址').children[0]
  const before=calls.length
  await click('手动代理')
  for(const value of ['http://proxy.example:7897','http://user@localhost:7897','http://localhost:0','http://127.0.0.1:65536','http://[::1]:8080/path']){
    address.value=value
    address.events.input()
    await click('测试连接')
    await click('保存')
  }
  address.value=' http://127.0.0.1:7897 '
  address.events.input()
  assert.equal(calls.length,before)
  await click('测试连接')
  assert.equal(dialog.open,true)
  assert.ok(label(dialog,'网络已连通，请使用 Codex CLI 登录 ChatGPT。'))
  assert.deepEqual(structuredClone(calls.slice(before)),[['test_codex_network',{config:{mode:'manual',address:'http://127.0.0.1:7897'}}]])
  await click('直连')
  assert.equal(label(dialog,'网络已连通，请使用 Codex CLI 登录 ChatGPT。'),undefined)
  await click('保存')
  await tick()
  assert.equal(dialog.open,false)
  assert.deepEqual(structuredClone(calls[before+1]),['save_codex_network',{config:{mode:'direct',address:''}}])
  assert.equal(calls.slice(before).filter(([n])=>n==='refresh').length,1)
  assert.equal(messages.filter(m=>m.type==='changed'&&m.value==='codex').length,1)
  assert.ok(!JSON.stringify([messages,[...storage]]).includes('7897'))
})

test('Codex test cannot overwrite a reopened dialog and errors never expose raw exceptions',async()=>{
  let finish
  const {settings,dialog,calls,messages}=mock(name=>{
    if(name==='codex_network')return {mode:'manual',address:'http://[::1]:8080'}
    if(name==='test_codex_network')return new Promise(resolve=>{finish=resolve})
    if(name==='save_codex_network')throw 'raw internal exception'
    assert.fail(name)
  })
  const open=async()=>{settings.select('codex:configure');await tick()}
  const click=text=>label(dialog,text).events.click()
  await open()
  assert.equal(label(dialog,'代理地址').children[0].value,'http://[::1]:8080')
  const pending=click('测试连接')
  await click('保存')
  assert.equal(calls.length,2)
  await click('取消')
  await open()
  finish('connected')
  await pending
  assert.equal(label(dialog,'连接成功，可以查询额度。'),undefined)
  await click('保存')
  assert.ok(label(dialog,'保存失败，请检查设置后重试。'))
  assert.equal(label(dialog,'raw internal exception'),undefined)
  assert.equal(dialog.open,true)
  assert.ok(!messages.some(m=>m.type==='changed'))
})

test('unreadable network settings can be repaired explicitly without auto-saving a default',async()=>{
  let finish
  const {settings,dialog,calls}=mock(name=>{
    if(name==='codex_network')throw 'unreadable'
    if(name==='save_codex_network')return new Promise(resolve=>{finish=resolve})
    assert.fail(name)
  })
  settings.select('codex:configure')
  await tick()
  assert.ok(label(dialog,'无法读取原设置，请重新选择并保存。'))
  assert.equal(calls.length,1)
  const pending=label(dialog,'保存').events.click()
  assert.deepEqual(structuredClone(calls.at(-1)),['save_codex_network',{config:{mode:'auto',address:''}}])
  await label(dialog,'取消').events.click()
  assert.equal(dialog.open,true)
  finish({mode:'auto',address:''})
  await pending
  assert.equal(dialog.open,false)
})

test('GLM and authorized custom network controls test their own drafts and save independently',async()=>{
  const source={id:'example',revision:'r1',name:'Example',saved:true}
  const {settings,dialog,calls,messages,storage,events}=mock((name,args)=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources')return [source]
    if(name==='refresh')return {providers:{}}
    if(name==='refresh_extra_source')return {source,provider:{data:{windows:[]}}}
    if(name==='codex_charts')return []
    if(name==='provider_network')return {mode:args.id==='glm'?'auto':'direct',address:''}
    if(name==='test_provider_network'){
      if(args.id==='example'&&args.config.mode==='manual')throw '私网供应商仅支持直连'
      return 'connected'
    }
    if(name==='save_provider_network')return args.config
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const model=await settings.read()
  const groups=model.items.find(item=>item.id==='extra').children
  assert.match(read('dist/settings-bridge.js'),/\['configure','network','test'\]\.includes\(item.id\)/)
  const click=text=>label(dialog,text).events.click()
  for(const [id,revision,title] of [['glm','','GLM Coding Plan'],['example','r1','Example']]){
    const group=groups.find(item=>item.id==='provider-'+id)
    const network=group.children.find(item=>item.id==='network')
    assert.equal(network.label,'网络设置')
    const before=calls.length
    settings.select(network.key)
    await tick()
    assert.ok(label(dialog,title+' · 网络设置'))
    assert.equal(!!label(dialog,'自动'),id==='glm')
    await click('手动代理')
    const address=label(dialog,'代理地址').children[0]
    address.value='http://localhost:8123'
    await click('测试连接')
    assert.ok(label(dialog,id==='glm'?'连接成功，可以查询额度。':'私网供应商仅支持直连'))
    assert.deepEqual(structuredClone(calls.slice(before)),[
      ['provider_network',{id,revision}],
      ['test_provider_network',{id,revision,config:{mode:'manual',address:address.value}}]
    ])
    await click('直连')
    await click('保存')
    await tick()
    assert.equal(dialog.open,false)
    assert.deepEqual(structuredClone(calls[before+2]),['save_provider_network',{id,revision,config:{mode:'direct',address:''}}])
    assert.equal(calls.slice(before).filter(([name])=>name==='refresh').length,1)
  }
  assert.ok(!JSON.stringify([messages,[...storage]]).includes('8123'))
})

test('unauthorized custom network stays direct when unreadable; stale tests cannot update another provider',async()=>{
  let finish
  const {events,settings,calls,dialog}=mock((name,args)=>{
    if(name==='smoke_test')return false
    if(name==='list_electron_sources')return [{id:'pending',name:'Pending',revision:'r2',saved:false}]
    if(name==='refresh')return {providers:{}}
    if(name==='codex_charts')return []
    if(name==='provider_network'){
      if(args.id==='pending')throw 'unreadable'
      return {mode:'auto',address:''}
    }
    if(name==='test_provider_network')return new Promise(resolve=>{finish=resolve})
    if(name==='save_provider_network')throw 'internal failure'
    assert.fail(name)
  })
  await events.get('DOMContentLoaded')()
  const click=text=>label(dialog,text).events.click()
  settings.select('glm:network')
  await tick()
  const testing=click('测试连接')
  await click('取消')
  settings.select('pending:network')
  await tick()
  finish('connected')
  await testing
  assert.ok(label(dialog,'请先在「配置 API 与管理」核对地址并授权，再测试连接。'))
  assert.equal(label(dialog,'连接成功，可以查询额度。'),undefined)
  assert.equal(label(dialog,'测试连接').disabled,true)
  await click('测试连接')
  assert.equal(calls.at(-1)[0],'provider_network')
  await click('保存')
  assert.deepEqual(structuredClone(calls.at(-1)),['save_provider_network',{id:'pending',revision:'r2',config:{mode:'direct',address:''}}])
  assert.ok(label(dialog,'保存失败，请检查设置后重试。'))
  assert.equal(label(dialog,'internal failure'),undefined)
})

test('a hidden weekly navigator leaves a plain localized label and the original percent',()=>{
  const renderer=read('dist/renderer.js')
  const start=renderer.indexOf('  head.append(',renderer.indexOf('const percent = displayPercent(win.usedPercent)'))
  const end=renderer.indexOf("  const bar = el('div', 'bar')",start)
  assert.ok(start>=0 && end>start)
  function heading(lang,weekly,weekNav=null) {
    const children=[]
    vm.runInNewContext(renderer.slice(start,end),{
      head:{append:(...nodes)=>children.push(...nodes)},weekNav,percent:100,
      node:{dataset:weekly?{earlyWeek:'1'}:{}},document:{documentElement:{lang}},
      el:(tag,cls,text)=>({tag,cls,text}),win:{label:'5h'}
    })
    assert.equal(children[1].text,'100%')
    return children[0]
  }
  for(const [lang,text] of [['zh-CN','本周'],['en-US','This week']]) {
    assert.deepEqual(heading(lang,true),{tag:'span',cls:'window-label',text})
    assert.equal(heading(lang,false).text,'5h')
    const nav={}
    assert.equal(heading(lang,true,nav),nav)
  }
})

test('weekly controls persist independently and hiding navigation returns to this week',async()=>{
  const {bridge,live,settings,storage,calls}=mock((name,args)=>{
    if(name==='refresh')return {providers:{},weeklyDepth:2}
    if(name==='codex_charts')return [{id:'week',weekOffset:args.weeklyOffset,lastWeek:args.weeklyOffset>0}]
    return []
  })
  bridge.preferences({balanceChart:'medium'})
  await live.events.click()
  settings.select('weeklyView:untilExpiry')
  for(const [toggle,nav,endpoint] of [[null,false,false],['showWeekEndpoint',false,true],
    ['showWeekNav',true,true],['showWeekEndpoint',true,false],['showWeekNav',false,false]]) {
    if(toggle)settings.select(toggle)
    for(const api of [bridge,mock(()=>[],storage).bridge]) {
      const s=await api.state()
      assert.deepEqual([s.showWeekNav,s.showWeekEndpoint,s.weeklyView],[nav,endpoint,'untilExpiry'])
    }
  }
  settings.select('showWeekNav')
  bridge.stepWeek(-1)
  assert.equal((await bridge.state()).previewNextWeek,true)
  settings.select('showWeekNav')
  assert.equal((await bridge.state()).previewNextWeek,false)
  settings.select('showWeekNav')
  bridge.stepWeek(1)
  await new Promise(setImmediate)
  assert.equal((await bridge.state()).charts[0].weekOffset,1)
  settings.select('showWeekNav')
  await new Promise(setImmediate)
  assert.equal((await bridge.state()).charts[0].weekOffset,0)
  assert.equal(calls.filter(([name])=>name==='refresh').length,1)
})

test('weekly arrows are bounded, local and keep the most recent request on rapid clicks',async()=>{
  const pending=[]
  const {bridge,live,calls,native}=mock((name,args)=>{
    if(name==='refresh')return {providers:{},weeklyDepth:2}
    if(name==='codex_charts')return new Promise(resolve=>pending.push({resolve,offset:args.weeklyOffset}))
    return []
  })
  await live.events.click()
  bridge.stepWeek(-1)
  assert.equal((await bridge.state()).previewNextWeek,true)
  bridge.stepWeek(-1)
  assert.equal((await bridge.state()).previewNextWeek,true)
  bridge.stepWeek(1)
  assert.equal((await bridge.state()).previewNextWeek,false)
  assert.equal(pending.length,0)
  bridge.stepWeek(1)
  bridge.stepWeek(1)
  bridge.stepWeek(1)
  assert.deepEqual(pending.map(p=>p.offset),[1,2])
  pending[1].resolve([{weekOffset:2,lastWeek:true}])
  await tick()
  pending[0].resolve([{weekOffset:1,lastWeek:true}])
  await tick()
  assert.equal((await bridge.state()).charts[0].weekOffset,2)
  await native.get('quota-action')({payload:'weeklyReport'})
  assert.equal(calls.at(-1)[1].week,2)
  bridge.stepWeek(-1)
  pending[2].resolve([{weekOffset:1,lastWeek:true}])
  await tick()
  bridge.stepWeek(-1)
  await tick()
  assert.deepEqual((await bridge.state()).charts,[])
  assert.equal(Object.hasOwn((await bridge.state()).preferences,'showLastWeek'),false)
  assert.equal(calls.filter(([name])=>name==='refresh').length,1)
})

test('next week preview preserves live plots and coupon view without new requests',async()=>{
  const {bridge,live,calls}=mock(name=>{
    if(name==='refresh')return {providers:{},weeklyDepth:0}
    if(name==='codex_charts')return [{id:'week',weekOffset:0}]
    return []
  })
  bridge.preferences({balanceChart:'low'})
  bridge.weeklyView('untilExpiry')
  await live.events.click()
  const before=await bridge.state()
  bridge.stepWeek(-1)
  assert.equal((await bridge.state()).previewNextWeek,true)
  bridge.stepWeek(1)
  const after=await bridge.state()
  assert.equal(after.previewNextWeek,false)
  assert.equal(after.weeklyView,'untilExpiry')
  assert.deepEqual(after.charts,before.charts)
  assert.equal(calls.filter(([name])=>name==='refresh').length,1)
  assert.equal(calls.filter(([name])=>name==='codex_charts').length,1)
})

test('a failed week request restores the displayed cursor without swallowing history warnings',async()=>{
  const offsets=[]
  let fail=true
  const {bridge,live}=mock((name,args)=>{
    if(name==='refresh')return {providers:{},weeklyDepth:2,historyNotice:'只读跟随'}
    if(name==='codex_charts'){
      offsets.push(args.weeklyOffset)
      if(fail && args.weeklyOffset)throw Error('calculation failed')
      return [{id:'5h',weekOffset:null},{id:'week',weekOffset:args.weeklyOffset}]
    }
    return []
  })
  bridge.preferences({balanceChart:'low'})
  await live.events.click()
  bridge.stepWeek(1)
  await tick()
  assert.equal((await bridge.state()).chartNotice,'图表计算失败')
  bridge.stepWeek(-1)
  assert.deepEqual(offsets,[0,1])
  assert.equal((await bridge.state()).previewNextWeek,true)
  assert.equal((await bridge.state()).chartNotice,null)
  bridge.stepWeek(1)
  fail=false
  bridge.stepWeek(1)
  await tick()
  fail=true
  bridge.stepWeek(1)
  await tick()
  assert.equal((await bridge.state()).charts[1].weekOffset,1)
  bridge.stepWeek(-1)
  await tick()
  assert.deepEqual(offsets,[0,1,1,2,0])
  assert.equal((await bridge.state()).chartNotice,null)
  assert.equal((await bridge.state()).historyNotice,'只读跟随')
})

test('native drag only re-arms after a rejection, for one more held step in the same gesture',async()=>{
  for(const docked of [true,false]) {
    let attempts=0
    const fail=()=>{attempts++;throw Error('native refused move')}
    const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({edgeAutoHide:docked})]])
    const {bridge}=mock((name,args)=>{
      assert.equal(name,'dock_widget')
      assert.equal(args.action,'drag')
      return fail()
    },storage)
    bridge.moveStart()
    bridge.gestureStep()
    bridge.gestureStep()
    assert.equal(attempts,1)
    await tick()
    assert.equal(attempts,1)
    bridge.gestureStep()
    await tick()
    bridge.gestureStep()
    assert.equal(attempts,2)
    bridge.gestureEnd()
    bridge.gestureStep()
    assert.equal(attempts,2)
  }
})

test('late drag failures cannot revive ended, resized, locked or newer gestures',async()=>{
  for(const action of ['end','resize','lock','new']) {
    let attempts=0,reject
    const {bridge}=mock(()=>{
      if(++attempts===1)return new Promise((_,r)=>{reject=r})
    })
    bridge.moveStart()
    bridge.gestureStep()
    if(action==='end')bridge.gestureEnd()
    if(action==='resize')bridge.resizeStart('e')
    if(action==='lock'){bridge.lock(true);bridge.lock(false)}
    if(action==='new'){bridge.moveStart();bridge.gestureStep()}
    reject(Error('late rejection'))
    await tick()
    bridge.gestureStep()
    assert.equal(attempts,action==='new'?2:1)
  }
})

test('capture refusal and a new primary mouse id cannot wedge native window movement',()=>{
  const source=read('dist/renderer.js')
  const handlers=new Map(),surfaceHandlers=new Map()
  let moves=0,ends=0,steps=0,grabs=0
  const window={
    addEventListener:(k,f)=>handlers.set(k,f),
    quotaDeck:{moveStart(){moves++},gestureEnd(){ends++},gestureStep(){steps++}}
  }
  const surface={
    addEventListener:(k,f)=>surfaceHandlers.set(k,f),
    setPointerCapture(){grabs++;throw Object.assign(Error('inactive pointer'),{name:'NotFoundError'})},
    hasPointerCapture(){return false}
  }
  const document={body:{classList:{add(){},remove(){}}}}
  const functions=source.slice(source.indexOf('function beginWindowGesture('),source.indexOf("document.querySelector('#settings').addEventListener"))
  const listeners=source.slice(source.indexOf("window.addEventListener('blur', () => {",source.indexOf('function endWindowGesture()')),
    source.indexOf("edgeTab.addEventListener('click'",source.indexOf('function endWindowGesture()')))
  const suppressed=vm.runInNewContext(`let windowGesture=null, suppressTitleClick=false,state={locked:false}
    ${source.match(/const MOVE_THRESHOLD = [0-9]+/)[0]}
    ${functions}
    ${listeners}
    ;()=>suppressTitleClick`,{window,document,surface,finishReorder(){}})
  const press=(pointerId,pointerType='mouse',title=false)=>{
    const target={closest:selector=>title && selector==='.card-head'?surface:null}
    const event={isPrimary:true,button:0,pointerId,pointerType,target,clientX:0,clientY:0,preventDefault(){}}
    handlers.get('pointerdown')(event)
    surfaceHandlers.get('pointerdown')(event)
  }
  press(1)
  handlers.get('pointermove')({pointerId:1,buttons:1})
  assert.equal(steps,1)
  press(2,'pen')
  assert.equal(moves,1)
  assert.equal(ends,0)
  press(3)
  assert.equal(grabs,2)
  assert.equal(moves,2)
  assert.equal(ends,1)
  handlers.get('pointermove')({pointerId:3,buttons:0})
  assert.equal(ends,2)
  assert.equal(steps,1)
  press(4,'mouse',true)
  handlers.get('pointermove')({pointerId:4,buttons:1,clientX:4,clientY:0})
  handlers.get('pointerup')({pointerId:4})
  assert.equal(suppressed(),false)
  assert.equal(steps,1)
  press(5,'mouse',true)
  handlers.get('pointermove')({pointerId:5,buttons:1,clientX:5,clientY:0})
  assert.equal(suppressed(),true)
  assert.equal(steps,2)
  handlers.get('blur')()
  handlers.get('pointermove')({pointerId:5,buttons:1})
  assert.equal(steps,2)
  assert.equal(ends,4)
})

test('accepted native drag never repeats, even after its promise resolves',async()=>{
  for(const docked of [true,false]) {
    const storage=new Map([['quota-deck-rust-display-v1',JSON.stringify({edgeAutoHide:docked})]])
    const {bridge,calls}=mock(()=>{},storage)
    bridge.moveStart()
    bridge.gestureStep()
    await tick()
    bridge.gestureStep()
    assert.equal(calls.length,1)
    assert.equal(calls[0][0],'dock_widget')
    assert.equal(calls[0][1].action,'drag')
    assert.equal(calls[0][1].enabled,docked)
  }
})

test('timeline credit marker shares local expiry text with keyboard users',()=>{
  const source=read('dist/renderer.js')
  const code=source.slice(source.indexOf("const marker = svgEl('svg', 'bar-reset'"),source.indexOf('return marker',source.indexOf("const marker = svgEl('svg', 'bar-reset'")))
  const format=require('../../desktop/quota-format.js')
  for(const [preview,expected] of [[false,'02-06 04:03 临期重置券'],[true,'重置券 02-06 04:03 到期']]){
    const marker={style:{},dataset:{},setAttribute(k,v){this[k]=v},append(){}}
    vm.runInNewContext(code,{format,preview,at:new Date(2026,1,6,4,3).getTime(),percent:30,svgEl:()=>marker})
    assert.equal(marker.dataset.tooltip,expected)
    assert.equal(marker['aria-label'],expected)
    assert.equal(marker.tabindex,'0')
  }
})

test('independent heartbeat reports a pending refresh and busy skip without error details',async()=>{
  let reject
  const blocked = new Promise((_,fail)=>{reject=fail})
  const {bridge,live,heartbeat,diagnostics}=mock(name=>name==='refresh'?blocked:[])
  const pending=live.events.click()
  await new Promise(resolve=>setImmediate(resolve))
  heartbeat()
  await bridge.refresh()
  reject(new Error('private fixture'))
  await pending
  heartbeat()
  for(const event of ['waiting','busy','failed','finished','scheduled','beat']){
    assert.ok(diagnostics.some(row=>row.event===event),event)
  }
  assert.ok(!JSON.stringify(diagnostics).includes('private'))
})
