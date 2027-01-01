function updateEdgeTab(now = Date.now()) {
  if (!state || edgeTab.hidden) return
  const visible = prefs().order.filter(id => prefs().visible.includes(id))
  const selected = (state.edgeReadings ?? []).filter(item => visible.includes(item.id.split(':')[0]))
  const multiple = selected.length > 1
  const automatic = visible.includes('codex') ? ['codex', ...visible.filter(id => id !== 'codex')] : visible
  const vertical = ['left','right'].includes(document.body.dataset.dock)
  const reverse = vertical ? state.edgeBottom === true : state.edgeLeft === true
  edgeTab.dataset.reverse = String(prefs().showRemaining ? reverse : !reverse)
  edgeTab.dataset.power = String(state.edgePower === true)

  // Retain the original single-source markup and reuse each meter between ticks.
  const key = multiple ? selected.map(item => item.id).join(',') : ''
  if ((edgeTab.dataset.multiple ?? '') !== key) {
    for (const part of edgeTab.querySelectorAll('.edge-reading')) part.remove()
    if (multiple) {
      edgeTab.dataset.multiple = key
      edgeTab.style.setProperty('--edge-lanes',selected.length)
      delete edgeTab.dataset.balance
      delete edgeTab.dataset.level
      for (const item of selected) {
        const part = el('span','edge-reading')
        part.append(el('span','edge-meter'),el('span','edge-label'),el('strong','edge-value'))
        edgeTab.append(part)
      }
    } else delete edgeTab.dataset.multiple
  }
  const tabs = multiple ? [...edgeTab.querySelectorAll('.edge-reading')] : [edgeTab]
  const power = []
  const captions = tabs.map((tab,index) => {
    const item = selected[index]
    const [sourceId,slot] = item ? item.id.split(':') : []
    const meter = tab.querySelector('.edge-meter')
    meter.replaceChildren()
    delete tab.dataset.balance
    let label = '额度', value = '—', level = 'unknown', percent = 0, used = null
    for (const id of item ? [sourceId] : automatic) {
      const provider = state.providers?.[id]
      const data = provider?.data
      const weekly = data?.weeklyWindow ?? data?.windows?.find(win => win.periodMs === 7 * format.DAY_MS)
      const quota = item ? (id === 'glm' ? data?.[slot] : data?.windows?.find(win => win.id === slot))
        : weekly ?? data?.tokenWindow ?? data?.windows?.[0]
      if (Number.isFinite(quota?.balance)) {
        const source = state.extraProviders.find(s => s.id === id)
        tab.dataset.balance = provider.error ? 'stale' : 'true'
        label = provider.error ? '旧数据' : '余额'
        value = quota.balance.toFixed(source?.display?.decimals ?? 2) + ' ' + (source?.prepaid?.unit ?? '')
        level = quota.balance > 0 ? 'green' : 'red'
        // A balance-only response has no denominator for a progress meter.
        if (multiple && Number.isFinite(quota.total) && quota.total > 0 && Number.isFinite(quota.used)) {
          used = Math.max(0,Math.min(100,100 * quota.used / quota.total))
          percent = displayPercent(used)
        }
        break
      }
      if (!Number.isFinite(quota?.usedPercent)) continue
      used = Math.min(100, Math.max(0, quota.usedPercent))
      percent = displayPercent(used)
      level = format.levelForUsed(used)
      label = provider.error ? '旧数据' : quota === weekly ? (state.edgePower && prefs().showRemaining ? '周余' : '周')
        : item && quota.periodMs === 5 * 3600000 ? '5h' : prefs().showRemaining ? '余量' : '用量'
      value = Math.round(percent) + '%'
      const { resetAt, periodMs } = quota
      const elapsed = format.expectedPercent(resetAt, periodMs, now)
      if (elapsed != null) {
        if (periodMs === 7 * format.DAY_MS) {
          for (const { end } of format.daySegments(resetAt, periodMs).slice(0, -1)) {
            const mark = el('span','edge-day')
            mark.style.left = format.expectedPercent(resetAt, periodMs, end) + '%'
            meter.append(mark)
          }
        }
        const cursor = el('span','edge-now')
        cursor.style.left = elapsed + '%'
        meter.append(cursor)
      }
      break
    }
    const stale = label === '旧数据' ? '旧数据 ' : ''
    const title = tab.querySelector('.edge-label')
    title.textContent = multiple ? stale + item.caption : label
    if (multiple) title.dataset.period = label
    tab.querySelector('.edge-value').textContent = value
    tab.dataset.level = level
    tab.style.setProperty('--edge-percent',percent + '%')
    if (state.edgePower) power.push([meter,used])
    return (multiple ? stale + item.label : label) + ' ' + value
  })
  const creditIndex = selected.findIndex(item => item.id.startsWith('codex:'))
  const codex = selected.length ? creditIndex >= 0 : visible.includes('codex')
  const credits = state.edgePower && codex ? state.providers?.codex?.data : null
  window.quotaCreditTimer(edgeTab,credits,now,captions.join('，') + '，展开 Quota Deck',tabs[creditIndex])
  for (const [meter,used] of power) window.quotaPowerMeter(meter,used)
}
