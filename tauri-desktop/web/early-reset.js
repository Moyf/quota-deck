'use strict'

;(() => {
  const minute = 60000
  const day = 1440 * minute
  const pad = n => String(n).padStart(2, '0')
  // Intl short names often fall back to GMT offsets. Use the region and its
  // actual offset on the announcement date to identify the abbreviation.
  const places = {
    'America/Los_Angeles': ['洛杉矶',{'-8':'PST','-7':'PDT'},'PT'],
    'America/New_York': ['纽约',{'-5':'EST','-4':'EDT'},'ET'],
    'America/Chicago': ['芝加哥',{'-6':'CST','-5':'CDT'},'CT'],
    'America/Denver': ['丹佛',{'-7':'MST','-6':'MDT'},'MT'],
    'America/Anchorage': ['安克雷奇',{'-9':'AKST','-8':'AKDT'}],
    'Pacific/Honolulu': ['檀香山',{'-10':'HST'}],
    'America/Halifax': ['哈利法克斯',{'-4':'AST','-3':'ADT'}],
    'America/St_Johns': ['圣约翰斯',{'-3.5':'NST','-2.5':'NDT'}],
    'America/Sao_Paulo': ['圣保罗',{'-3':'BRT'}],
    'Europe/London': ['伦敦',{0:'GMT',1:'BST'}],
    'Europe/Lisbon': ['里斯本',{0:'WET',1:'WEST'}],
    'Europe/Berlin': ['柏林',{1:'CET',2:'CEST'}],
    'Europe/Athens': ['雅典',{2:'EET',3:'EEST'}],
    'Europe/Moscow': ['莫斯科',{3:'MSK'}],
    'Europe/Istanbul': ['伊斯坦布尔',{3:'TRT'}],
    'Asia/Shanghai': ['上海',{8:'CST'}],
    'Asia/Hong_Kong': ['香港',{8:'HKT'}],
    'Asia/Singapore': ['新加坡',{8:'SGT'}],
    'Asia/Tokyo': ['东京',{9:'JST'}],
    'Asia/Seoul': ['首尔',{9:'KST'}],
    'Asia/Bangkok': ['曼谷',{7:'ICT'}],
    'Asia/Kolkata': ['新德里',{5.5:'IST'}],
    'Asia/Kathmandu': ['加德满都',{5.75:'NPT'}],
    'Asia/Karachi': ['卡拉奇',{5:'PKT'}],
    'Asia/Dubai': ['迪拜',{4:'GST'}],
    'Africa/Lagos': ['拉各斯',{1:'WAT'}],
    'Africa/Johannesburg': ['约翰内斯堡',{2:'SAST'}],
    'Africa/Nairobi': ['内罗毕',{3:'EAT'}],
    'Australia/Perth': ['珀斯',{8:'AWST'}],
    'Australia/Adelaide': ['阿德莱德',{9.5:'ACST',10.5:'ACDT'}],
    'Australia/Sydney': ['悉尼',{10:'AEST',11:'AEDT'},'AET'],
    'Pacific/Auckland': ['奥克兰',{12:'NZST',13:'NZDT'}]
  }
  const regions = ['local', ...Object.keys(places)]
  // Fixed offsets never follow DST. List both seasonal abbreviations at
  // their respective offsets, even when they are out of season.
  const aliases = {
    '-12':['AoE'],'-11':['SST'],'-9.5':['MART'],'-9':['HDT'],'-5':['COT','PET'],
    '-4':['VET'],'-3':['ART'],'-2':['FNT'],'-1':['AZOT'],0:['Z'],
    2:['CAT'],3.5:['IRST'],4.5:['AFT'],6:['BDT'],6.5:['MMT'],7:['WIB'],
    8:['MYT','PHT'],8.75:['ACWST'],9:['WIT'],10:['ChST'],11:['SBT'],
    12:['FJT'],12.75:['CHAST'],13:['TOT'],13.75:['CHADT'],14:['LINT']
  }
  for (const [,names] of Object.values(places)) {
    for (const [hours,abbr] of Object.entries(names)) (aliases[hours] ??= []).push(abbr)
  }
  const offsets = new Map()
  for (let n = -720; n <= 840; n += 15) {
    const label = n === 0 ? 'UTC' : 'UTC' + (n < 0 ? '-' : '+') + pad(Math.floor(Math.abs(n) / 60)) + ':' + pad(Math.abs(n) % 60)
    offsets.set(label, n)
  }
  const strings = {
    zh: {
      add:'添加提前重置', edit:'修改提前重置', remove:'移除提前重置', save:'保存', cancel:'取消',
      early:'提前重置', natural:'自然重置', local:'本地', time:'公告日期和时间', zone:'时区',
      pst:'PST（Tibo 时区）', system:'本机时区', regional:'地区时区（自动调整夏令时）', fixed:'固定偏移（不随夏令时变化）',
      gap:'此时间不存在，请检查夏令时或日期', fold:'此时间出现两次，请选择本地时间',
      invalid:'请选择未来的时间', changed:'账号或设置已变，请重新打开菜单',
      countdown:ms => window.QuotaFormat.formatCountdown(ms) + '后提前重置'
    },
    en: {
      add:'Add early reset', edit:'Edit early reset', remove:'Remove early reset', save:'Save', cancel:'Cancel',
      early:'Early reset', natural:'Scheduled reset', local:'Local', time:'Announcement date and time', zone:'Time zone',
      pst:'PST (Tibo time zone)', system:'Local time zone', regional:'Regional time zones (auto DST)', fixed:'Fixed UTC offsets (no DST)',
      gap:'Invalid or skipped time', fold:'Repeated time. Choose local time',
      invalid:'Choose a future time', changed:'Account or setting changed. Reopen the menu',
      countdown:ms => 'Early reset in ' + (ms >= day ? Math.floor(ms/day)+'d ' : '') +
        Math.floor(ms/3600000)%24 + 'h ' + pad(Math.floor(ms/minute)%60) + 'm'
    }
  }
  const text = strings[globalThis.document?.documentElement?.lang?.split('-')[0]] || strings.zh
  const formatters = new Map()
  function wall(at, zone) {
    if (offsets.has(zone)) return new Date(at + offsets.get(zone)*minute).toISOString().slice(0,16)
    const id = zone === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone
    if (!formatters.has(id)) formatters.set(id, new Intl.DateTimeFormat('en-GB', {
      timeZone:id, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
    }))
    const p = Object.fromEntries(formatters.get(id).formatToParts(at).map(x => [x.type,x.value]))
    return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute
  }
  // Round-trip both offsets around the target date. Gaps yield zero matches, folds yield two.
  function candidates(value, zone) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) || !(regions.includes(zone) || offsets.has(zone))) return []
    const utc = Date.parse(value+'Z')
    if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0,16)!==value) return []
    const matches = new Set()
    for (const sample of [utc-day, utc, utc+day]) {
      const at = utc - (Date.parse(wall(sample,zone)+'Z') - sample)
      if (wall(at,zone) === value) matches.add(at)
    }
    return [...matches].sort((a,b)=>a-b)
  }
  const zh = text === strings.zh
  const zoneNames = new Map()
  function city(zone) {
    if (zone === 'local') return text.system
    return zh ? places[zone][0] : zone.split('/').pop().replaceAll('_',' ')
  }
  function fixedLabel(id) {
    const hours = offsets.get(id)/60
    const names = aliases[hours]
    if (!names) return id
    const list = names.map(name=>name !== 'CST' ? name :
      hours === 8 ? (zh?'CST(中)':'CST(CN)') : (zh?'CST(美)':'CST(US)'))
    return id.replace(/:00$/,'').replace(/([+-])0/,'$1')+' · '+list.join('/')
  }
  function zoneInfo(zone, at) {
    const id = zone === 'local' ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone
    const minutes = (Date.parse(wall(at,zone)+'Z') - at) / minute
    const offset = 'UTC' + (minutes < 0 ? '-' : '+') + Math.floor(Math.abs(minutes)/60) +
      (minutes%60 ? ':'+pad(Math.abs(minutes)%60) : '')
    const key = {'Asia/Calcutta':'Asia/Kolkata','Asia/Katmandu':'Asia/Kathmandu'}[id] || id
    return {abbr:places[key]?.[1][minutes/60], offset, minutes}
  }
  function regionOption(zone, value, selected) {
    const base = city(zone)
    const times = candidates(value,zone)
    const at = times.length === 1 ? times[0] : times.find(t=>t===Number(selected))
    const label = (name,detail) => zh ? name+'（'+detail+'）' : name+' ('+detail+')'
    if (at === undefined) {
      // Sort a fold by its first occurrence until chosen, a skipped hour by that day's offset.
      const options = times.map(t=>zoneInfo(zone,t))
      const names = options.map(info=>info.abbr || info.offset)
      const minutes = options[0]?.minutes ?? zoneInfo(zone,Date.parse(value.slice(0,10)+'T12:00Z')).minutes
      return {zone,minutes,label:names.length ? label(base,names.join(' / ')) : base}
    }
    const {abbr,offset,minutes} = zoneInfo(zone,at)
    let name = base
    if (zone !== 'local') {
      if (!zoneNames.has(zone)) zoneNames.set(zone,new Intl.DateTimeFormat(zh?'zh-CN':'en-US',{
        timeZone:zone, timeZoneName:'long'
      }))
      name = zoneNames.get(zone).formatToParts(at).find(p=>p.type==='timeZoneName').value
        .replace(/^北美太平洋/,'太平洋').replace(/^澳大利亚/,'澳洲')
      if (/^(GMT|UTC)([+-]|$)/.test(name)) {
        name = zone === 'Europe/London' && abbr === 'GMT' && zh ? '格林尼治标准时间' : base
      }
    }
    return {zone,minutes,label:label(name,abbr ? abbr+(zh?'，':', ')+offset : offset)}
  }
  function sortedRegions(value, current, selected) {
    const options = regions.map(id=>regionOption(id,value,id === current ? selected : undefined))
    const local = options.shift()
    options.sort((a,b)=>a.minutes-b.minutes)
    return [local,...options]
  }
  function valid(entry, now) {
    return Number.isSafeInteger(entry?.at) && entry.at > now && entry.at <= 8.64e15 &&
      (regions.includes(entry.zone) || offsets.has(entry.zone))
  }
  function editor(entry, commit) {
    const dialog = document.createElement('dialog')
    dialog.id = 'early-editor'
    dialog.innerHTML = '<form><strong></strong><select name="zone"></select><input required type="datetime-local" name="time"><select name="fold" hidden></select><output aria-live="polite"></output><div><button type="button"></button><button type="submit"></button></div></form>'
    const form = dialog.querySelector('form')
    const {zone,time,fold} = form.elements
    const output = form.querySelector('output')
    form.querySelector('strong').textContent = entry ? text.edit : text.add
    form.querySelector('button').textContent = text.cancel
    form.querySelector('button').onclick = () => dialog.close()
    const save = form.querySelector('[type=submit]')
    save.textContent = text.save
    zone.setAttribute('aria-label',text.zone)
    time.setAttribute('aria-label',text.time)
    fold.setAttribute('aria-label',text.fold)
    zone.add(new Option(text.system,'local'))
    zone.add(new Option(text.pst,'UTC-08:00'))
    const regionOptions = new Map(regions.slice(1).map(id=>{
      const option = new Option(city(id),id)
      option.title = city(id)
      zone.add(option)
      return [id,option]
    }))
    if (entry && offsets.has(entry.zone) && entry.zone !== 'UTC-08:00') {
      const saved = new Option(fixedLabel(entry.zone),entry.zone)
      saved.hidden = true
      zone.add(saved)
    }
    zone.value = entry?.zone || 'local'
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate()+1)
    tomorrow.setHours(8,0,0,0)
    time.value = wall(entry?.at ?? +tomorrow,zone.value)
    const local = at => wall(at,'local').replace('T',' ')
    function update(selected) {
      if (time.value) {
        const current = zone.value
        const ordered = sortedRegions(time.value,current,selected).slice(1).map(({zone:id,label})=>{
          const option = regionOptions.get(id)
          const name = city(id)
          const title = label.startsWith(name) ? label : name+' · '+label
          if (option.text !== title) option.text = title
          return option
        })
        if (ordered.some((option,i)=>zone.children[i+2] !== option)) {
          ordered.forEach((option,i)=>zone.insertBefore(option,zone.children[i+2]))
          zone.value = current
        }
      }
      const times = candidates(time.value, zone.value)
      fold.hidden = times.length < 2
      fold.replaceChildren()
      if (!fold.hidden) {
        fold.add(new Option(text.fold,''))
        for (const at of times) {
          const {abbr,offset} = zoneInfo(zone.value,at)
          fold.add(new Option(local(at)+' · '+(abbr ? abbr+' ' : '')+offset,String(at)))
        }
        fold.value = selected ? String(selected) : ''
      }
      const at = fold.hidden ? times[0] : Number(fold.value)
      const next = {at, zone:zone.value}
      save.disabled = !valid(next,Date.now())
      output.textContent = !times.length ? text.gap : !at ? text.fold :
        text.local+' '+local(at)+(save.disabled ? ' · '+text.invalid : '')
      return next
    }
    zone.onchange = time.oninput = () => update()
    fold.onchange = () => update(fold.value)
    form.onsubmit = event => {
      event.preventDefault()
      const next = update(fold.value)
      if (save.disabled) return
      if (commit(next)) dialog.close()
      else output.textContent = text.changed
    }
    dialog.addEventListener('keydown', event=>event.stopPropagation())
    dialog.addEventListener('contextmenu', event=>event.stopPropagation())
    dialog.onclose = () => dialog.remove()
    document.body.append(dialog)
    update(entry?.at)
    dialog.showModal()
  }

  function create(saved, changed) {
    // Legacy entries also contain the previous weekly deadline. Only the
    // account/workspace key and the announcement itself survive a refresh.
    const records = new Map(Object.entries(saved || {}).filter(([id,v]) =>
      /^[a-f0-9]{64}$/.test(id) && valid(v,Date.now()))
      .map(([id,{at,zone}]) => [id,{at,zone}]))
    let key, end, timer
    const current = () => valid(records.get(key),Date.now()) ? records.get(key) : null
    function inWeek() {
      const entry = current()
      return entry && Number.isSafeInteger(end) && end-7*day <= Date.now() && entry.at < end ? entry : null
    }
    function arm() {
      clearTimeout(timer)
      let first = Infinity
      for (const {at} of records.values()) first = Math.min(first,at)
      if (!Number.isFinite(first)) return
      // Long-range announcements can exceed the browser's signed 32-bit timer limit.
      timer = setTimeout(()=>{
        const now = Date.now(), size = records.size
        for (const [id,entry] of records) if (entry.at <= now) records.delete(id)
        arm()
        if (records.size !== size) changed()
      },Math.min(0x7fffffff,Math.max(0,first-Date.now())))
    }
    arm()
    function bind(id, data) {
      key = typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? id : null
      end = data?.windows?.find(w=>w.periodMs === 7*day)?.resetAt
    }
    function actions(item, show) {
      const owner = key, entry = current()
      const commit = next => {
        if (!owner || owner !== key || current() !== entry) return false
        if (next && !valid(next,Date.now())) return false
        if (next) records.set(key,next)
        else records.delete(key)
        arm()
        changed()
        return true
      }
      const menu = [item('earlyEdit',(entry ? text.edit : text.add)+'…',()=>{
        show()
        if (!document.getElementById('early-editor')) editor(entry,commit)
      },!!key)]
      if (entry) menu.push(item('earlyRemove',text.remove,()=>commit(null)))
      return menu
    }
    const advice = () => {
      const entry = inWeek()
      return entry ? {owner:key, at:entry.at, end} : null
    }
    return {bind, current, inWeek, advice, actions, serialize:()=>Object.fromEntries(
      [...records].filter(([,entry])=>entry.at > Date.now()))}
  }

  function draw(node, state, now) {
    const at = state.earlyResetAt
    const end = Number(node.dataset.resetAt)
    const limit = Number(node.dataset.viewEnd) || end
    if (!(at > now && at < end) || at > limit || !node.dataset.earlyWeek) return
    const meta = node.querySelector('.window-meta')
    const local = window.QuotaFormat.formatDateTime
    meta.classList.add('early')
    meta.dataset.tooltip = text.early+' '+local(at)+' · '+text.natural+' '+local(end)
    meta.firstChild.textContent = text.countdown(at-now)
    meta.lastChild.textContent = local(at)
    const row = node.querySelector('.bar-resets')
    const start = end-7*day
    if (!row) return
    const marker = document.createElementNS('http://www.w3.org/2000/svg','svg')
    marker.setAttribute('class','bar-reset early-marker')
    marker.setAttribute('viewBox','0 0 12 12')
    marker.innerHTML = '<path d="M6 1.4 10.6 6 6 10.6 1.4 6Z"/>'
    marker.dataset.tooltip = text.early+' '+local(at)
    marker.style.left = (at-start)/(limit-start)*100+'%'
    row.append(marker)
  }
  function fit() {
    for (const meta of document.querySelectorAll('#cards .window-meta.early')) {
      const marker = meta.parentNode.querySelector('.early-marker')
      if (marker) {
        const row = marker.parentNode
        let near = false
        for (const other of row.children) {
          if (other === marker) continue
          const distance = Math.abs(parseFloat(marker.style.left)-parseFloat(other.style.left))*row.clientWidth/100
          other.classList.toggle('near', distance < 11)
          near ||= distance < 11
        }
        marker.classList.toggle('near',near)
      }
      meta.style.removeProperty('--fit-size')
      if (meta.scrollWidth > meta.clientWidth && meta.clientWidth > 8) {
        const factor = (meta.clientWidth-8)/(meta.scrollWidth-8)
        meta.style.setProperty('--fit-size',Math.floor(parseFloat(getComputedStyle(meta).fontSize)*factor*10)/10+'px')
      }
    }
  }
  const api = {create, wall, candidates, regionOption, sortedRegions, fixedLabel, valid, draw, fit, strings, text}
  if (typeof module !== 'undefined') module.exports = api
  else {
    window.earlyReset = api
    window.addEventListener('resize',fit)
  }
})()
