'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const vm=require('node:vm')
const window={}
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'prepaid.js'),'utf8'),{window})
const {history,bounds,text}=window.quotaPrepaid
const hour=3600000,day=24*hour
const tuning={gapFactor:1.5,rateRadius:30}

test('current, previous and next prepaid ranges share a local calendar or a centered clock',()=>{
  const now=+new Date(2028,1,16,12)
  for(const [range,radius] of [['week',3.5],['around',7],['month',15]]){
    const view={range,weekStart:'rolling',monthRange:'around'}
    assert.deepEqual([...bounds(view,now)],[now-radius*day,now+radius*day])
    assert.equal(bounds(view,now,1)[0]-bounds(view,now)[0],(range==='month'?30:7)*day)
  }
  for(const [weekday,weekStart] of ['sun','mon','tue','wed','thu','fri','sat'].entries()){
    const view={range:'week',weekStart}
    const [from,to]=bounds(view,now)
    assert.equal(new Date(from).getDay(),weekday)
    assert.equal(new Date(from).getHours(),0)
    assert.ok(from<=now&&to>now)
    assert.equal(bounds(view,now,-1)[1],from)
  }
  assert.deepEqual([...bounds({range:'month'},now)],[+new Date(2028,1,1),+new Date(2028,2,1)])
})
test('a manual top-up leaves past balances and measured cumulative spending intact',()=>{
  const rows=Array.from({length:8},(_,i)=>[i*hour,(i>=4?250:200)-i*2,2*i,hour])
  const h=history(rows,7*hour,tuning,false)
  assert.equal(h.mean,2)
  assert.equal(h.rate[0][3][1],2)
  assert.equal(h.balance[0][3][1],194)
  assert.equal(h.balance[0][4][1],242)
  assert.deepEqual([...h.changes[0]],[4*hour,242,48])
  assert.equal(history(rows,7*hour,tuning,true).mean,null)
  assert.equal(history(rows,9*hour,tuning,false).mean,null)
  const direct=history(rows.map(([t,n])=>[t,n,null,hour]),7*hour,tuning,false)
  assert.equal(direct.mean,2)
  assert.equal(direct.rate.length,2)
})
test('no consumption inferred across missed polls, short samples or counter resets',()=>{
  const rows=[[0,70,30,hour],[hour,60,40,hour],[4*hour,20,80,hour],[5*hour,90,10,hour]]
  const h=history(rows,5*hour,tuning,false)
  assert.equal(h.balance.length,3)
  assert.equal(h.rate.length,1)
  assert.equal(h.mean,null)
  assert.equal(history(rows.slice(0,1),0,tuning,false).mean,null)
})
test('prepaid templates use absolute values and do not migrate stored percentage strings',()=>{
  const state={preferences:{showRemaining:true},percentTemplates:{used:'已用 {used} {unit}',remaining:'余 {remaining}%'}}
  const w={balance:86.4,used:113.6}
  assert.equal(text(state,w,'核时'),'余 86.40 核时')
  assert.equal(text(state,w,'核时',0),'余 86 核时')
  assert.equal(text(state,w,'核时',6),'余 86.400000 核时')
  assert.equal(state.percentTemplates.remaining,'余 {remaining}%')
  state.preferences.showRemaining=false
  assert.equal(text(state,w,'积分'),'已用 113.60 积分')
  assert.equal(text(state,w,'积分',0),'已用 114 积分')
  assert.equal(text(state,{balance:101},'积分'),'余 101.00 积分')
})
