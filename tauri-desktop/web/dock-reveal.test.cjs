const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')

function fixture(edge, reduced = false) {
  const handlers = {}, calls = [], frames = [], animations = []
  const tab = {
    hidden:false,
    animate(keys) {
      const motion = { keys, cancel(){ this.cancelled = true } }
      motion.finished = new Promise(resolve => { motion.finish = resolve })
      animations.push(motion)
      return motion
    }
  }
  const host = { listen(name, fn) { handlers[name] = fn } }
  const api = {
    window:{ getCurrentWindow:() => host },
    core:{ async invoke(name,args) { calls.push({ name, ...args }) } }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'dock-reveal.js'),'utf8'), {
    window:{ __TAURI__:api },
    document:{ body:{dataset:{dock:edge}},getElementById:() => tab },
    requestAnimationFrame:fn => frames.push(fn),
    matchMedia:() => ({ matches:reduced })
  })
  const step = async () => { frames.shift()(); await new Promise(resolve => setImmediate(resolve)) }
  return {tab,animations,calls,step,start:() => handlers['quota-dock-reveal']({payload:42}),
    cancel:handlers['quota-dock']}
}

test('all four directions leave a transparent frame before requesting the full window', async () => {
  for (const [edge,exit] of Object.entries({left:'-110% 0',right:'110% 0',top:'0 -110%',bottom:'0 110%'})) {
    const f = fixture(edge)
    const done = f.start()
    assert.equal(f.animations[0].keys.translate[1],exit)
    assert.equal(f.tab.hidden,false)
    f.animations[0].finish()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.tab.hidden,true)
    await f.step()
    assert.equal(f.calls.length,0)
    await f.step()
    await done
    assert.deepEqual(f.calls,[{name:'dock_widget',action:'revealed',enabled:true,reveal:42}])
  }
})

test('detaching mid-animation cancels the stale reveal',async () => {
  const f = fixture('left')
  const done = f.start()
  f.cancel()
  assert.ok(f.animations[0].cancelled)
  f.animations[0].finish()
  await done
  assert.equal(f.tab.hidden,false)
  assert.equal(f.calls.length,0)
})

test('reduced motion skips animation but still waits for paint and rejects a cancelled handoff',async () => {
  const f = fixture('right',true)
  const done = f.start()
  assert.equal(f.tab.hidden,true)
  assert.equal(f.animations.length,0)
  await f.step()
  f.cancel()
  await f.step()
  await done
  assert.equal(f.calls.length,0)
})
