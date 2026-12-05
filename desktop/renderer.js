'use strict'

const format = window.QuotaFormat
const surface = document.querySelector('#surface')
const cards = document.querySelector('#cards')
const footerText = document.querySelector('#footer-text')
const refreshButton = document.querySelector('#refresh')
const lockButton = document.querySelector('#lock')
const tooltip = document.querySelector('#tooltip')
let tooltipTarget = null

function hideTooltip() {
  tooltipTarget?.removeAttribute('aria-describedby')
  tooltipTarget = null
  tooltip.hidden = true
}

function showTooltip(target) {
  if (target === tooltipTarget) return
  hideTooltip()
  tooltipTarget = target
  tooltip.textContent = target.dataset.tooltip
  tooltip.hidden = false
  target.setAttribute('aria-describedby', 'tooltip')
  const anchor = target.getBoundingClientRect()
  const { width, height } = tooltip.getBoundingClientRect()
  const above = anchor.top - height - 7
  const top = above >= 6 ? above : anchor.bottom + 7
  tooltip.style.left = `${Math.max(6, Math.min(innerWidth - width - 6, anchor.right - width))}px`
  tooltip.style.top = `${Math.max(6, Math.min(innerHeight - height - 6, top))}px`
}

for (const type of ['pointerover', 'focusin']) {
  surface.addEventListener(type, (event) => {
    const target = event.target.closest('[data-tooltip]')
    if (target && !windowGesture && !reorder && !event.buttons) showTooltip(target)
  })
}
for (const type of ['pointerout', 'focusout']) {
  surface.addEventListener(type, (event) => {
    if (tooltipTarget?.contains(event.target) && !tooltipTarget.contains(event.relatedTarget))
      hideTooltip()
  })
}
window.addEventListener('resize', hideTooltip)
window.addEventListener('blur', hideTooltip)
cards.addEventListener('scroll', hideTooltip)
surface.addEventListener('pointerdown', hideTooltip)

const PROVIDER_TITLES = { glm: 'GLM Coding Plan', codex: 'OpenAI Codex' }
const cardNodes = new Map()
let state = null
let windowGesture = null
let suppressTitleClick = false
const MOVE_THRESHOLD = 4
// 拖动手柄调序：卡片留在槽位里，指针越过另一张卡中线时交换。
let reorder = null

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgEl(tag, className, attributes = {}) {
  const node = document.createElementNS(SVG_NS, tag)
  if (className) node.setAttribute('class', className)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

function prefs() {
  return (
    state?.preferences || {
      fontSize: 'medium',
      showMcp: false,
      codexDaily: false,
      cardOpacity: 'medium',
      visible: ['glm', 'codex'],
      collapsed: { glm: false, codex: false },
      order: ['glm', 'codex']
    }
  )
}

// 折叠时标题行右侧的摘要：主窗口百分比，离线或无数据时降级显示。
function providerSummary(provider) {
  if (!provider) return { text: '…', level: null }
  if (provider.error && !provider.data) return { text: '离线', level: null }
  const data = provider.data
  const window = data?.tokenWindow || data?.windows?.[0]
  if (!window) return { text: '—', level: null }
  return {
    text: `${Math.round(window.usedPercent)}%`,
    level: format.levelForUsed(window.usedPercent)
  }
}

// 所有 API 派生文本（level、planType、error）都经 textContent 写入，
// 不使用 innerHTML，来源数据无法注入标记。
function windowBlock(win, now, options = {}) {
  const node = el('div', 'window')
  node.dataset.level = format.levelForUsed(win.usedPercent)
  node.dataset.resetAt = Number.isFinite(win.resetAt) ? String(win.resetAt) : ''
  node.dataset.periodMs = Number.isFinite(win.periodMs) ? String(win.periodMs) : ''
  if (Array.isArray(options.creditExpiries))
    node.dataset.creditExpiries = JSON.stringify(options.creditExpiries)
  // 按天显示只对周窗口有意义：切成 7 个时间块，下方逐块标日期。
  const daily = options.daily === true && win.periodMs === 7 * format.DAY_MS
  if (daily) node.classList.add('window-daily')
  const head = el('div', 'window-head')
  head.append(
    el('span', 'window-label', win.label),
    el('span', 'window-percent', `${Math.round(win.usedPercent)}%`)
  )
  const bar = el('div', 'bar')
  const fill = el('div', 'bar-fill')
  fill.style.width = `${Math.min(100, Math.max(0, win.usedPercent))}%`
  bar.append(fill)
  // 时间进度预估层：按窗口已流逝比例推算的预期用量位置。
  if (node.dataset.resetAt && node.dataset.periodMs) bar.append(el('div', 'bar-expected'))
  // 自然日块的边界分隔线：位置随首尾不满一天变化，覆盖在进度条与预估层之上。
  if (daily) bar.append(el('div', 'bar-seps'))
  // 标记层是进度条的兄弟：菱形标记比进度条高，不能被它的 overflow 裁掉。
  const row = el('div', 'bar-row')
  row.append(bar)
  if (node.dataset.resetAt && node.dataset.periodMs && node.dataset.creditExpiries)
    row.append(el('div', 'bar-resets'))
  const meta = el('div', 'window-meta')
  node.append(head, row, meta)
  if (daily) node.insertBefore(el('div', 'bar-days'), meta)
  updateWindowMeta(node, now)
  return node
}

function updateWindowMeta(node, now) {
  const meta = node.querySelector('.window-meta')
  if (!meta) return
  const resetAt = Number(node.dataset.resetAt)
  if (!Number.isFinite(resetAt) || resetAt <= 0) {
    meta.textContent = node.dataset.meta || ''
    return
  }
  const periodMs = Number(node.dataset.periodMs)
  const expected = format.expectedPercent(resetAt, periodMs, now)
  const ghost = node.querySelector('.bar-expected')
  if (ghost && expected !== null) ghost.style.width = `${expected}%`
  const start = resetAt - periodMs
  const segments = format.daySegments(resetAt, periodMs)
  const seps = node.querySelector('.bar-seps')
  if (seps)
    seps.replaceChildren(
      ...segments.slice(0, -1).map(({ end }) => {
        const line = el('span', 'bar-sep')
        line.style.left = `${((end - start) / periodMs) * 100}%`
        return line
      })
    )
  const days = node.querySelector('.bar-days')
  if (days) {
    // 块按本地自然日划分（首尾不满一天），标签宽度与实际块宽一致；今天所在块高亮。
    days.replaceChildren(
      ...segments.map(({ label, start: from, end }) => {
        const day = el('span', 'bar-day', label)
        day.style.flex = `0 0 ${(((end - from) / periodMs) * 100).toFixed(4)}%`
        if (now >= from && now < end) day.classList.add('is-today')
        return day
      })
    )
  }
  const resets = node.querySelector('.bar-resets')
  if (resets) {
    let expiries = []
    try {
      expiries = JSON.parse(node.dataset.creditExpiries) || []
    } catch {
      expiries = []
    }
    resets.replaceChildren(
      ...format.inPeriodResets(expiries, resetAt, periodMs, now).map(({ percent, at }) => {
        const marker = svgEl('svg', 'bar-reset', { viewBox: '0 0 12 12' })
        marker.style.left = `${percent}%`
        marker.dataset.tooltip = `本周期内有重置券可用：${format.formatMonthDay(at)} 到期`
        marker.append(svgEl('path', '', { d: 'M6 1.4 10.6 6 6 10.6 1.4 6Z' }))
        return marker
      })
    )
  }
  // 倒计时居左、重置时间居右；时间进度只画在进度条预估层里，不再进文字。
  meta.replaceChildren(
    el('span', 'meta-countdown', `${format.formatCountdown(resetAt - now)}后重置`),
    el('span', 'meta-reset-at', format.formatDateTime(resetAt))
  )
}

function providerNote(provider) {
  if (!provider) return { kind: 'pending', text: '等待数据…' }
  if (provider.error && !provider.data)
    return { kind: 'error', text: provider.error === '请在右键菜单配置 API Key'
      ? provider.error
      : `查询失败：${provider.error}` }
  if (provider.error && provider.data)
    return { kind: 'stale', text: `网络波动，显示 ${format.formatClock(provider.dataAt)} 数据` }
  return null
}

function updateCardBody(card, provider, now) {
  const body = card.querySelector('.card-body')
  body.replaceChildren()
  const note = providerNote(provider)
  if (note) {
    const noteNode = el('div', 'note', note.text)
    noteNode.dataset.kind = note.kind
    body.append(noteNode)
    if (!state.demo && card.dataset.provider === 'glm' &&
        format.isGlmKeyError(provider?.error)) {
      const configure = el('button', 'configure-key', '配置 GLM API Key')
      configure.type = 'button'
      configure.addEventListener('click', () => window.quotaDeck.configureGlmKey())
      body.append(configure)
    }
    if (note.kind !== 'stale') return
  }
  const data = provider?.data
  if (!data) return
  const id = card.dataset.provider
  if (id === 'glm') {
    if (data.tokenWindow)
      body.append(windowBlock({ label: '5h 窗口', ...data.tokenWindow }, now))
    if (prefs().showMcp) {
      for (const other of data.others || []) {
        const line = el('div', 'quota-line')
        line.append(el('span', 'name', other.label))
        line.append(el('span', 'value', `${other.current}/${other.total}（剩 ${other.remaining}）`))
        body.append(line)
      }
    }
  } else {
    const expiries = Array.isArray(data.creditExpiries) ? data.creditExpiries : []
    for (const win of data.windows || [])
      body.append(windowBlock(win, now, { daily: prefs().codexDaily, creditExpiries: expiries }))
    if (Number.isFinite(data.credits)) {
      // 左侧是最近一张可用券的到期提示，右侧是总数；悬浮查看各券到期日。
      const line = el('div', 'quota-line credit-line')
      line.append(
        el(
          'span',
          'name',
          data.credits > 0 ? format.creditExpiryLabel(expiries) : '暂无重置'
        ),
        el('span', 'value', `共 ${data.credits} 张可用`)
      )
      if (data.credits > 0) {
        line.tabIndex = 0
        line.dataset.tooltip = format.creditExpiryTooltip(data.credits, expiries)
      }
      body.append(line)
    }
  }
}

function updateCard(card, provider, now) {
  const id = card.dataset.provider
  const collapsed = prefs().collapsed[id] === true
  card.dataset.collapsed = String(collapsed)
  const head = card.querySelector('.card-head')
  head.setAttribute('aria-expanded', String(!collapsed))
  const chip = card.querySelector('.plan-chip')
  const chipText = id === 'glm' ? provider?.data?.level : provider?.data?.planType
  chip.textContent = chipText || ''
  chip.hidden = !chipText
  const summary = card.querySelector('.head-summary')
  const { text, level } = providerSummary(provider)
  summary.textContent = text
  if (level) summary.dataset.level = level
  else delete summary.dataset.level
  updateCardBody(card, provider, now)
}

function finishReorder(save = true) {
  if (!reorder) return
  const { card, pointerId, startOrder } = reorder
  reorder = null
  card.classList.remove('dragging')
  if (cards.hasPointerCapture(pointerId)) cards.releasePointerCapture(pointerId)
  if (!save) return
  const visibleOrder = [...cards.children].map((node) => node.dataset.provider)
  if (visibleOrder.every((id, index) => id === startOrder[index])) return
  // 保存完整排列，隐藏卡保留原来的槽位。
  const order = prefs().order.map((id) =>
    prefs().visible.includes(id) ? visibleOrder.shift() : id
  )
  state.preferences.order = order
  window.quotaDeck.preferences({ order })
}

// 指针捕获在这里靠不住：实测按下时请求的捕获通常不会生效，偶尔生效也会在按键还按着时丢失。
// 所以拖动不依赖它——移动与结束都监听在 window 的捕获阶段，不管事件目标在哪都能收到；
// 「丢失指针捕获」本身不再视为拖动结束，只有松手、取消，或出现不带按键的移动才结束。
function onReorderMove(event) {
  if (reorder?.pointerId !== event.pointerId) return
  if ((event.buttons & 1) === 0) return finishReorder()
  const { card, y } = reorder
  const direction = Math.sign(event.clientY - y)
  reorder.y = event.clientY
  if (!direction) return
  // 只比较拖动方向的邻卡，避免一次移动触发交换后又换回去。
  let neighbor = direction < 0 ? card.previousElementSibling : card.nextElementSibling
  while (neighbor) {
    const rect = neighbor.getBoundingClientRect()
    if ((event.clientY - (rect.top + rect.height / 2)) * direction <= 0) break
    cards.insertBefore(card, direction < 0 ? neighbor : neighbor.nextElementSibling)
    neighbor = direction < 0 ? card.previousElementSibling : card.nextElementSibling
  }
}
window.addEventListener('pointermove', onReorderMove, true)
for (const type of ['pointerup', 'pointercancel']) {
  window.addEventListener(type, (event) => {
    if (reorder?.pointerId === event.pointerId) finishReorder()
  }, true)
}

function createCard(provider) {
  const section = el('section', 'provider-card')
  section.dataset.provider = provider
  const headRow = el('div', 'card-head-row')
  const head = el('button', 'card-head')
  head.type = 'button'
  const chevron = el('span', 'chevron')
  chevron.setAttribute('aria-hidden', 'true')
  const title = el('h2', 'card-title', PROVIDER_TITLES[provider])
  const chip = el('span', 'plan-chip')
  const summary = el('span', 'head-summary')
  head.append(chevron, title, chip, summary)
  const grip = el('span', 'grip')
  grip.setAttribute('role', 'button')
  grip.setAttribute('aria-label', '拖动调整卡片顺序')
  grip.dataset.tooltip = '拖动调整顺序'
  headRow.append(head, grip)
  const body = el('div', 'card-body')
  section.append(headRow, body)
  head.addEventListener('click', (event) => {
    if (suppressTitleClick && event.detail > 0) return
    if (!state) return
    // 乐观更新本地状态，避免等主进程回推造成闪烁。
    const collapsed = prefs().collapsed[provider] !== true
    state.preferences.collapsed[provider] = collapsed
    render(state)
    window.quotaDeck.preferences({ collapsed: { [provider]: collapsed } })
  })
  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary || windowGesture) return
    // 捕获不可靠时，在窗口外松手收不到 pointerup，上一次拖动会遗留到这里：先结算再开始新的。
    finishReorder()
    event.preventDefault()
    // 仍然请求指针捕获：它生效时，指针移出窗口后的移动也会送达；不生效也不影响拖动。
    cards.setPointerCapture(event.pointerId)
    reorder = {
      card: section,
      pointerId: event.pointerId,
      y: event.clientY,
      startOrder: [...cards.children].map((node) => node.dataset.provider)
    }
    section.classList.add('dragging')
  })
  return section
}

function render(next) {
  state = next
  const now = Date.now()
  document.body.classList.toggle('locked', state.locked)
  document.body.dataset.theme = prefs().theme ?? 'dark'
  lockButton.setAttribute('aria-pressed', String(state.locked))
  lockButton.dataset.tooltip = state.locked ? '解锁位置和大小' : '锁定位置和大小'
  if (tooltipTarget === lockButton) tooltip.textContent = lockButton.dataset.tooltip
  document.body.classList.toggle('refreshing', state.refreshing === true)
  document.body.dataset.demo = String(state.demo)
  document.body.dataset.size = prefs().fontSize
  document.body.dataset.cardOpacity = prefs().cardOpacity
  document.title = state.demo ? 'Quota Deck · 演示' : 'Quota Deck'
  const order = prefs().order
  const visible = prefs().visible || []
  if (next.locked) endWindowGesture()
  if (
    reorder &&
    (visible.length !== reorder.startOrder.length ||
      !reorder.startOrder.every((id) => visible.includes(id)))
  )
    finishReorder(false)
  for (const id of order) {
    if (!cardNodes.has(id)) cardNodes.set(id, createCard(id))
  }
  for (const [id, node] of cardNodes) {
    if (!order.includes(id) || !visible.includes(id)) node.remove()
  }
  if (reorder) {
    // 拖动调序进行中：只更新内容，不动 DOM 顺序。
    for (const id of order) updateCard(cardNodes.get(id), state.providers?.[id], now)
  } else {
    order.filter((id) => visible.includes(id)).forEach((id, index) => {
      const node = cardNodes.get(id)
      updateCard(node, state.providers?.[id], now)
      if (cards.children[index] !== node) cards.insertBefore(node, cards.children[index] || null)
    })
  }
  renderFooter(now)
  if (tooltipTarget && !tooltipTarget.isConnected) hideTooltip()
}

function renderFooter(now) {
  if (!state) {
    footerText.textContent = ''
    return
  }
  const parts = []
  if (state.demo) parts.push('演示数据')
  if (Number.isFinite(state.fetchedAt)) parts.push(`更新 ${format.formatClock(state.fetchedAt)}`)
  if (state.refreshing) parts.push('刷新中…')
  else if (Number.isFinite(state.nextRefreshAt))
    parts.push(format.formatRefreshIn(state.nextRefreshAt - now))
  footerText.textContent = parts.join(' · ')
}

// 倒计时是相对时长：本地每 30 秒重算，不依赖主进程推送。
function tick() {
  if (!state) return
  const now = Date.now()
  for (const node of cards.querySelectorAll('.window')) updateWindowMeta(node, now)
  renderFooter(now)
}

function beginWindowGesture(event, target, { edge, waitForDrag } = {}) {
  target.setPointerCapture(event.pointerId)
  windowGesture = {
    target,
    pointerId: event.pointerId,
    press: waitForDrag ? { x: event.clientX, y: event.clientY } : null
  }
  if (!waitForDrag) document.body.classList.add('gesture-active')
  if (edge) window.quotaDeck.resizeStart(edge)
  else window.quotaDeck.moveStart()
}

function endWindowGesture() {
  if (!windowGesture) return
  const { target, pointerId } = windowGesture
  windowGesture = null
  if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
  document.body.classList.remove('gesture-active')
  window.quotaDeck.gestureEnd()
}

lockButton.addEventListener('click', () => {
  if (state) window.quotaDeck.lock(!state.locked)
})
refreshButton.addEventListener('click', () => window.quotaDeck.refresh())
window.addEventListener('contextmenu', (event) => {
  event.preventDefault()
  hideTooltip()
  window.quotaDeck.menu()
})
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (tooltipTarget) hideTooltip()
    else window.quotaDeck.lock(true)
  }
  if (event.key === 'F10' && event.shiftKey) {
    event.preventDefault()
    window.quotaDeck.menu()
  }
})

window.addEventListener('blur', () => {
  endWindowGesture()
  finishReorder()
})
window.addEventListener('pointermove', (event) => {
  if (windowGesture?.pointerId !== event.pointerId) return
  if ((event.buttons & 1) === 0) return endWindowGesture()
  const { press } = windowGesture
  if (press) {
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= MOVE_THRESHOLD) return
    windowGesture.press = null
    suppressTitleClick = true
    document.body.classList.add('gesture-active')
  }
  window.quotaDeck.gestureStep()
})
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  window.addEventListener(type, (event) => {
    if (windowGesture?.pointerId === event.pointerId) endWindowGesture()
  })
}
surface.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !event.isPrimary) return
  suppressTitleClick = false
  if (!state || state.locked || windowGesture) return
  // 手柄上的按下由它自己的监听开始拖动，这里不能再结算，否则刚开始的拖动会被立刻结束。
  if (event.target.closest('.grip')) return
  finishReorder()
  const title = event.target.closest('.card-head')
  if (title) return beginWindowGesture(event, title, { waitForDrag: true })
  if (event.target.closest('button, .credit-line')) return
  const handle = event.target.closest('.resize')
  event.preventDefault()
  beginWindowGesture(event, handle || surface, { edge: handle?.dataset.edge })
})

window.quotaDeck.subscribe(render)
window.quotaDeck.state().then(render)
setInterval(tick, 30000)

// smoke 探针：只回读汇总数字与 DOM 结构，状态里本来就没有 token 或正文。
window.quotaDeckProbe = () => {
  if (!state) return null
  const glm = state.providers?.glm
  const codex = state.providers?.codex
  return {
    demo: state.demo,
    locked: state.locked,
    intervalMinutes: state.intervalMinutes,
    fontSize: state.preferences?.fontSize ?? null,
    theme: document.body.dataset.theme,
    showMcp: state.preferences?.showMcp ?? null,
    codexDaily: state.preferences?.codexDaily ?? null,
    cardOpacity: state.preferences?.cardOpacity ?? null,
    visible: state.preferences?.visible ?? null,
    order: state.preferences?.order ?? null,
    collapsed: state.preferences?.collapsed ?? null,
    glm: {
      used: glm?.data?.tokenWindow?.usedPercent ?? null,
      level: glm?.data?.level ?? null,
      error: glm?.error || null
    },
    codex: {
      used: codex?.data?.windows?.[0]?.usedPercent ?? null,
      weekly: codex?.data?.windows?.[1]?.usedPercent ?? null,
      credits: codex?.data?.credits ?? null,
      planType: codex?.data?.planType ?? null,
      error: codex?.error || null
    },
    dom: {
      cardOrder: [...document.querySelectorAll('.provider-card')]
        .filter((node) => node.isConnected)
        .map((node) => node.dataset.provider),
      windowCount: document.querySelectorAll('.window').length,
      glmLines: document.querySelectorAll('.provider-card[data-provider="glm"] .quota-line').length,
      glmCollapsed:
        document.querySelector('.provider-card[data-provider="glm"]')?.dataset.collapsed ===
        'true',
      ghostBars: document.querySelectorAll('.bar-expected').length,
      ghostWidths: [...document.querySelectorAll('.bar-expected')].map((node) => node.style.width)
    }
  }
}
