const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {test} = require('node:test')

const source = fs.readFileSync(path.join(__dirname, 'report.js'), 'utf8')
const start = Date.UTC(2026, 10, 1)
const hour = 3_600_000
const section = {
  title:'每周', range:'11-01 至 12-01', start, end:start+hour*24*30,
  days:[{date:'11-01', used:0, rate:0}, {date:'11-02', used:null, rate:null}, {date:'11-03',used:120,rate:6}]
    .map((day,i)=>({...day,start:start+i*hour*24,end:start+(i+1)*hour*24})),
  cycles:[{start,end:start+hour,used:50,partial:true},{start:start+hour,end:start+hour*2,used:70,partial:false}],
  events:[{kind:'full',at:start+hour},{kind:'increase',at:start+1.5*hour},{kind:'inferred',at:start+2*hour}],
  balance:[[[start,100],[start+hour,90]],[[start+hour*4,75],[start+hour*5,65]]],
  rate:[[[start,0],[start+hour,10]],[[start+hour*5,6]]]
}

function api() {
  const texts=[], strokes=[], points=[]
  const ctx = new Proxy({
    fillText:(text,x,y)=>texts.push({text,x,y}),
    stroke:()=>strokes.push(true), arc:()=>points.push(true)
  }, {get:(o,k)=>o[k]??(()=>{})})
  const canvas = {
    getContext:()=>ctx,
    toBlob:cb=>cb(new Blob(['png']))
  }
  const scope = {document:{createElement:()=>canvas}, TextEncoder}
  vm.runInNewContext(source.replace(/startReport\(\)\s*$/, ''),scope)
  return {...scope,canvas,texts,strokes,points}
}

test('separates actual recoveries from inferred changes and distinguishes zero from a gap',()=>{
  const {formatSection}=api()
  const view=formatSection(section,false)
  assert.equal(view.total,'120.00%')
  assert.equal(view.rows[0].used,'0.00%')
  assert.equal(view.rows[1].used,'无记录')
  assert.equal(view.rows[1].fraction,null)
  assert.equal(view.rows[2].fraction,1)
  assert.equal(view.summary,'检测到回满 1 次')
  assert.match(view.events[0].label,/本期实耗 70.00%/)
  const cycles=formatSection(section,true)
  assert.equal(cycles.rows[0].detail,'部分记录')
  assert.equal(cycles.rows[1].used,'70.00%')
  assert.equal(cycles.total,view.total)
})

test('PNG honors the chosen layers and preserves gaps and isolated samples',async()=>{
  const {formatSection,png,strokes,points,texts} = api()
  await png([formatSection(section,true)],{summary:false,balance:true,rate:true},'按周期','')
  assert.equal(strokes.length,3)
  assert.equal(points.length,1)
  assert.ok(texts.some(v=>v.text==='余额'))
  assert.ok(texts.some(v=>v.text==='消耗速率'))
  assert.ok(!texts.some(v=>v.text==='部分记录'))
})

test('full-length PNG includes events and the last rows outside the visible area',async()=>{
  const {formatSection,png,canvas,texts,strokes}=api()
  const cycles = Array.from({length:144},(_,i)=>({start:start+i*hour*5,end:start+(i+1)*hour*5,used:i,partial:i===143}))
  const events = cycles.map(c=>({at:c.start,kind:'full'}))
  await png([formatSection({...section,cycles,events},true)],{summary:true,balance:false,rate:false},'按周期','')
  assert.equal(strokes.length,0)
  assert.ok(texts.some(v=>v.text==='143.00%'))
  assert.ok(texts.some(v=>v.text==='检测到回满 144 次'))
  assert.ok(canvas.height<=16000)
  assert.ok(texts.at(-1).y<canvas.height)
})

test('CSV keeps runs separate, skips unselected layers and neutralizes formula cells',()=>{
  const {csv,formatSection}=api()
  const data = [formatSection({...section,title:'\t=1+1,"x"'},false)]
  const bytes=csv(data,{rate:true})
  assert.deepEqual([...bytes.subarray(0,3)],[239,187,191])
  const [heading,...rows]=new TextDecoder().decode(bytes).trim().split('\r\n')
  assert.equal(heading,'窗口,记录,起始时间,结束时间,实耗(%),每小时均耗(%),余额(%),消耗速率(%/h),分段,备注')
  assert.equal(rows.length,3)
  assert.ok(rows.every(line=>line.startsWith('"\' =1+1,""x"""') && line.includes('消耗速率')))
  assert.match(rows[2],/,6,2,""$/)
  assert.match(rows[2],/2026-\d\d-\d\d \d\d:\d\d:\d\d[+-]\d\d:\d\d/)
  assert.throws(()=>csv([], {summary:true}),/暂无记录/)
})
