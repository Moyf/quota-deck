'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')

function widget(result=()=>undefined) {
  const calls = []
  const classes = new Set()
  const label = {
    dataset: {}, toggleAttribute(name, value) { this[name] = value },
    setAttribute(name, value) { this[name] = value }, removeAttribute(name) { delete this[name] }
  }
  const card = {
    dataset: { collapsed: 'true' }, height: 66.5,
    getBoundingClientRect() { return this }, querySelector() { return label }
  }
  const elements = {
    '#surface': { paddingTop: '10px', paddingBottom: '10px' },
    '#cards': {
      children: [card], rowGap: '14px', paddingTop: '12px', paddingBottom: '16px',
      querySelector(selector) { return selector === '.dragging' ? null : label }
    },
    '#footer': { marginTop: '2px', getBoundingClientRect: () => ({ height: 30 }) }
  }
  const window = {
    innerWidth: 390, innerHeight: 390, devicePixelRatio: 1.5,
    __TAURI__: { core: { async invoke(name, args) { calls.push({ name, ...args }); return result(name,args,window) } } }
  }
  const document = {
    querySelector: selector => elements[selector],
    body: { classList: {
      toggle(key, enabled) { if (enabled) classes.add(key); else classes.delete(key) },
      contains: key => classes.has(key)
    } }
  }
  class Observer { observe() {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'widget-layout.js'), 'utf8'), {
    window, document, getComputedStyle: el => el, requestAnimationFrame: fn => fn(),
    ResizeObserver: Observer, MutationObserver: Observer
  })
  const state = { preferences: { collapsed: { codex: true } }, providers: {} }
  return { state, window, card, label, calls, classes, body:document.body, ...window.quotaLayout }
}

test('card templates show both integer percentages and fall back independently', () => {
  const {state,applyPercentTemplate}=widget()
  state.percentTemplates={used:'已用 {used}% 余 {remaining}%',remaining:'余 {remaining}% / {used}%'}
  const render=(remaining,used)=>{
    state.preferences.showRemaining=remaining
    const label={textContent:Math.round(remaining?100-used:used)+'%'}
    const head={querySelector:selector=>selector==='.window-percent'?label:null,classList:{add(){}}}
    applyPercentTemplate(head,state,used)
    return label.textContent
  }
  assert.equal(render(false,25),'已用 25% 余 75%')
  assert.equal(render(true,25),'余 75% / 25%')
  assert.equal(render(false,0),'已用 0% 余 100%')
  assert.equal(render(false,100),'已用 100% 余 0%')
  assert.equal(render(false,25.5),'已用 26% 余 74%')
  assert.equal(render(true,25.5),'余 74% / 26%')
  state.percentTemplates.remaining='余 {remaining} {unit}'
  assert.equal(render(true,25.5),'余 74 %')
  state.percentTemplates.remaining=' '
  assert.equal(render(true,25.5),'75%')
  state.percentTemplates.used='<b>{used}</b> {used} {other}'
  assert.equal(render(false,10),'<b>10</b> 10 {other}')
  state.percentTemplates.used=''
  assert.equal(render(false,19.6),'20%')
})

test('fit content on layout changes, preserving vertical and diagonal resizes and lock', () => {
  const { state, window, card, classes, calls, render } = widget()
  render({ ...state, disconnected: true }, 0)
  render({ ...state, refreshing: true }, 0)
  assert.equal(calls.length, 0)
  render(state, 0)
  assert.deepEqual(calls, [{ name: 'fit_widget_height', height: 224, viewportWidth: 585, viewportHeight: 585 }])
  assert.ok(classes.has('floating-footer'))
  window.innerHeight = 560
  state.floatingFooter = false
  render(state, 1)
  assert.ok(!classes.has('floating-footer'))
  window.innerWidth = 310
  card.height += 12
  render(state, 2)
  classes.add('locked')
  card.height += 100
  render(state, 3)
  classes.delete('locked')
  render(state, 4)
  assert.equal(calls.length, 1)
  card.height += 200
  render(state, 5)
  assert.equal(calls[1].height, 692)
})

test('folded cards follow the same active template and clear it for defaults or missing quota', () => {
  const {card, label, state, summary, applyPercentTemplate}=widget()
  state.percentTemplates={used:'已用 {used}% 余 {remaining}%',remaining:'余 {remaining}%'}
  for (const remaining of [false,true]) {
    state.preferences.showRemaining=remaining
    const original=remaining?'8%':'92%'
    const expanded={textContent:original}
    applyPercentTemplate({querySelector:()=>expanded,classList:{add(){}}},state,92)
    label.dataset.level='red'
    label.textContent=original
    summary(card,{},state,92)
    assert.equal(label.textContent,expanded.textContent)
    assert.equal(label.textContent,remaining?'余 8%':'已用 92% 余 8%')
    assert.equal(label['data-custom-percent'],true)
    assert.equal(label.dataset.level,'red')
  }
  state.percentTemplates.remaining=''
  label.textContent='8%'
  summary(card,{},state,92)
  assert.equal(label.textContent,'8%')
  assert.equal(label['data-custom-percent'],false)
  state.preferences.showRemaining=false
  delete label.dataset.level
  summary(card,{},state)
  assert.equal(label.textContent,'暂无额度')
  assert.equal(label['data-custom-percent'],false)
})

test('collapsed offline status and 24-hour credit warning follow the renderer clock', () => {
  const { card, label, state, render, summary } = widget()
  state.percentTemplates={used:'已用 {used}% 余 {remaining}%',remaining:''}
  summary(card, { error: 'offline' },state)
  assert.equal(label.textContent, '离线')
  assert.equal(label.dataset.level, 'offline')
  const data = { credits: 1, creditExpiries: [0, 86400001] }
  state.providers.codex = { data }
  label.dataset.level = 'red'
  label.textContent = '95%'
  summary(card, { data },state,95)
  render(state, 0)
  assert.equal(label['data-expiring'], false)
  render(state, 1)
  assert.equal(label['data-expiring'], true)
  assert.equal(label.dataset.level, 'red')
  assert.match(label['aria-label'], /已用 95% 余 5%.*24 小时/)
  render(state, 86400001)
  assert.equal(label['data-expiring'], false)
  assert.equal(label.dataset.tooltip, undefined)
})

test('only undocked content measurements can resize the native widget',()=>{
  const {state,render,body,calls}=widget()
  body.dataset={dock:'left'}
  render(state,0)
  assert.equal(calls.length,0)
  delete body.dataset.dock
  render(state,1)
  assert.equal(calls.length,1)
})

test('changing chart height refits even a locked floating window and retries stale geometry', async()=>{
  const {state,card,classes,calls,render}=widget((_,args,win)=>{
    if (args.height>224 && win.innerHeight===390) {
      win.innerHeight=430
      return false
    }
    return true
  })
  render(state,0)
  classes.add('locked')
  state.preferences.balanceChart='high'
  card.height+=84
  render(state,1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(calls.length,3)
  assert.equal(calls[1].height,350)
  assert.equal(calls[2].height,350)
  assert.equal(calls[2].viewportHeight,645)
  state.preferences.balanceChart='low'
  card.height-=56
  render(state,2)
  assert.equal(calls.at(-1).height,266)
})
