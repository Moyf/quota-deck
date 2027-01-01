'use strict'
;(() => {
  const channel=new BroadcastChannel('quota-deck-settings-v2')
  const send=(type,value)=>channel.postMessage({type,value})
  const invoke=window.__TAURI__.core.invoke
  const current=window.__TAURI__.window.getCurrentWindow()
  const listeners=new Set()
  let first, generation=0
  const initial=new Promise(resolve=>{first=resolve})
  const panel=document.createElement('dialog')
  const notice=document.createElement('div')
  notice.className='settings-notice'
  notice.hidden=true
  notice.setAttribute('role','status')
  document.body.append(panel,notice)
  let timer
  function toast(text) {
    notice.hidden=false;notice.textContent=text
    clearTimeout(timer);timer=setTimeout(()=>{notice.hidden=true},5000)
  }
  const networkResults={
    connected:'连接成功，可以查询额度。',
    login:'网络已连通，请使用 Codex CLI 登录 ChatGPT。',
    denied:'服务拒绝访问，请检查账号权限或网络环境。',
    limited:'请求过于频繁，请稍后重试。',
    proxy:'通过代理连接失败，请检查代理服务和端口。',
    network:'直连失败，请检查网络或尝试手动代理。',
    service:'服务响应异常，请稍后重试。'
  }
  function el(tag,text){
    const n=document.createElement(tag)
    if(text!==undefined)n.textContent=text
    return n
  }
  // The connection editor and the supplier window use the same mapping.
  function meterFields(parent,initial,refresh){
    const row=(label,input)=>{
      const line=el('label',label)
      line.className='meter-field'
      input.setAttribute('aria-label',label)
      line.append(input)
      parent.append(line)
      return line
    }
    const select=(label,values,value)=>{
      const input=el('select')
      for(const [key,text] of values){
        const option=el('option',text)
        option.value=key
        input.append(option)
      }
      input.className='rate-mode'
      input.value=value
      input.addEventListener('change',update)
      return [input,row(label,input)]
    }
    const [kind]=select('额度类型',[['cycle','周期重置'],['prepaid','充值制']],initial?'prepaid':'cycle')
    const [mode,methodRow]=select('余额计算方式',[
      ['manual','手动总额 − 累计已用'],['api','接口总额 − 累计已用'],['balance','接口直接返回余额']
    ],initial?.mode??'manual')
    const units=['元','美元','积分','核时','Token']
    const [preset,unitRow]=select('额度单位',[...units.map(u=>[u,u]),['custom','自定义']],
      units.includes(initial?.unit)?initial.unit:'custom')
    const custom=el('input'),total=el('input')
    custom.value=initial?.unit??''
    custom.maxLength=32
    custom.placeholder='例如 点数'
    const customRow=row('自定义单位',custom)
    total.type='number';total.min='0';total.step='any';total.value=initial?.total??''
    const totalRow=row('额度总额',total)
    function update(){
      const active=kind.value==='prepaid'
      methodRow.hidden=unitRow.hidden=!active
      customRow.hidden=!active||preset.value!=='custom'
      totalRow.hidden=!active||mode.value!=='manual'
      refresh(active?mode.value:null)
    }
    update()
    return ()=>{
      if(kind.value!=='prepaid')return null
      const unit=preset.value==='custom'?custom.value.trim():preset.value
      if(!unit||new TextEncoder().encode(unit).length>32)throw '请填写不超过 32 字节的额度单位'
      const spec={mode:mode.value,unit}
      if(mode.value==='manual'){
        if(total.value===''||!Number.isFinite(Number(total.value))||Number(total.value)<0)throw '请填写非负额度总额'
        spec.total=Number(total.value)
      }
      return spec
    }
  }
  // Each supplier has its own native window. Only the main settings window
  // receives tray requests for the connection editor.
  const providerId=current.label?.startsWith('provider-')?current.label.slice(9):null
  if(providerId)document.body.classList.add('provider-window')
  function providerGear(parent,row,id,meta){
    const line=el('div'),gear=el('button')
    line.className='provider-heading'
    gear.className='footer-button provider-gear'
    gear.type='button'
    gear.setAttribute('aria-label',meta.name+' 设置')
    gear.title=meta.name+' 设置'
    gear.append(document.querySelector('#provider-gear').content.cloneNode(true))
    gear.addEventListener('click',async()=>{
      if(gear.disabled)return
      gear.disabled=true
      try{await invoke('open_provider_settings',{id})}
      catch(error){toast(error?.settingsError||'无法打开供应商设置')}
      finally{gear.disabled=false}
    })
    line.append(row,gear)
    parent.append(line)
  }
  let editor
  async function loadMeter(id,revision,form){
    const message=el('small','正在读取配置…')
    message.setAttribute('role','status')
    form.append(message)
    try{
      const draft=await invoke('source_draft',{id,revision})
      if(editor?.form!==form)return
      form.replaceChildren()
      const path=(label,value)=>{
        const line=el('label'),name=el('span',label),input=el('input')
        line.className='meter-field'
        input.value=value
        line.append(name,input)
        return {line,name,input}
      }
      const used=path('已用字段',draft.primary.used)
      const limit=path('总量字段',draft.primary.limit)
      const spec=meterFields(form,draft.prepaid,mode=>{
        used.name.textContent=mode==='balance'?'余额字段':'已用字段'
        limit.line.hidden=!!mode&&mode!=='api'
        limit.input.placeholder=mode?'data.total':'已用为百分比时留空'
      })
      const save=el('button','保存额度'),actions=el('div')
      save.className='action'
      actions.className='meter-actions'
      actions.append(message,save)
      message.textContent=''
      form.append(used.line,limit.line,actions)
      form.addEventListener('submit',async event=>{
        event.preventDefault()
        if(save.disabled)return
        save.disabled=true
        try{
          const prepaid=spec()
          const primary={...draft.primary,used:used.input.value.trim(),limit:limit.input.value.trim()}
          if(!primary.used||prepaid?.mode==='api'&&!primary.limit)throw '请填写所需的接口字段'
          if(prepaid){
            primary.hours=primary.reset=''
            if(prepaid.mode!=='api')primary.limit=''
          }
          const next={...draft,primary}
          if(prepaid)next.prepaid=prepaid
          else delete next.prepaid
          await invoke('edit_source',{id,revision,draft:next})
          message.textContent='已保存'
          send('changed',id)
        }catch(error){message.textContent=typeof error==='string'?error:'配置保存失败'}
        finally{save.disabled=false}
      })
    }catch(error){message.textContent=typeof error==='string'?error:'无法读取供应商配置'}
  }
  function providerPage(model,group,controls){
    const id=providerId,meta=model.supplierSettings[id]
    const options=model.items.find(item=>item.id==='extra')?.children.find(item=>item.id==='provider-'+id)?.children
    if(!meta||!options){void current.close();return}
    document.querySelector('h1').textContent=meta.name+' 设置'
    document.title=meta.name+' 设置 · Quota Deck'
    if(id==='codex'){
      if(meta.readOnly)group('网络设置').append(el('p','请在采集端设置网络'))
      else if(!panel.open)void dialog('codex')
      return
    }
    const connections=group('连接')
    const line=el('div')
    line.className='row actions'
    const connection=item=>['configure','network','test'].includes(item.id)
    for(const item of options.filter(connection)){
      if(item.id==='test')continue
      const button=el('button',item.label)
      button.className='action'
      button.disabled=!item.enabled
      button.addEventListener('click',()=>{
        const target=item.id==='configure'?id:{id,name:meta.name,revision:meta.revision??'',authorized:meta.authorized}
        void dialog(target).catch(()=>toast('无法读取供应商配置'))
      })
      line.append(button)
    }
    connections.append(line)
    if(id!=='glm'&&!meta.readOnly){
      if(editor?.revision!==meta.revision||!editor){
        editor={revision:meta.revision,form:el('form')}
        editor.form.className='supplier-meter'
        void loadMeter(id,meta.revision,editor.form)
      }
      group('额度').append(editor.form)
    }else editor=null
    controls(group('显示'),options.filter(item=>!connection(item)))
  }
  // A native dialog also targets itself on its backdrop. Check the bounds so
  // padding, scrollbars and drags out of an input aren't mistaken for a click.
  let backdropPointer=null, savingNetwork=false
  const outside=e=>{
    if(!panel.open||!['editor','network'].includes(panel.dataset.kind)||e.target!==panel)return false
    const r=panel.getBoundingClientRect()
    return e.clientX<r.left||e.clientX>=r.right||e.clientY<r.top||e.clientY>=r.bottom
  }
  panel.addEventListener('pointerdown',e=>{
    backdropPointer=e.isPrimary&&e.button===0&&outside(e)?e.pointerId:null
  })
  panel.addEventListener('pointercancel',()=>{backdropPointer=null})
  // Keep the modal in the top layer until click; closing on pointerup can
  // deliver the following click to the settings row underneath it.
  panel.addEventListener('click',e=>{
    const startedOutside=backdropPointer!==null&&e.pointerId===backdropPointer
    backdropPointer=null
    if(!startedOutside||e.button!==0||!outside(e))return
    e.preventDefault()
    e.stopPropagation()
    close()
  })
  const close=()=>{
    if(savingNetwork)return
    backdropPointer=null
    ++generation
    for(const field of panel.querySelectorAll('input'))field.value=''
    if(providerId){
      panel.open=false
      document.querySelector('main').hidden=false
      if(providerId==='codex')void current.close()
    }else panel.close()
    panel.replaceChildren()
  }
  panel.addEventListener('cancel',e=>{e.preventDefault();close()})
  window.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&panel.open){e.preventDefault();e.stopImmediatePropagation();close()}
  },true)
  async function dialog(target,edit=null,removing=null){
    if(!providerId)send('opened')
    const source=typeof target==='object'?target:null
    const id=source?source.id:target
    const network=!!source||id==='codex'
    if(savingNetwork||(panel.open && panel.dataset.source===id && (panel.dataset.kind==='network')===network))return
    if(panel.open)close()
    panel.dataset.source=id
    panel.dataset.kind=network?'network':removing?'remove':edit||id==='@new'?'editor':id==='glm'?'glm':'authorize'
    const rev=++generation
    const status=el('small')
    status.setAttribute('role','status')
    const body=el('section'),actions=el('div')
    const styled=panel.dataset.kind!=='remove'
    actions.className=styled?'dialog-actions':'actions choices'
    const buttons=styled?el('div'):actions
    if(styled)buttons.className='dialog-buttons'
    let busy=false
    const button=(text,fn,kind='')=>{
      const b=el('button',text)
      b.className=kind?'action '+kind:'action'
      b.type='button'
      b.addEventListener('click',async()=>{
        if(b.disabled||rev!==generation||(busy&&fn!==close))return
        busy=true
        b.setAttribute('aria-busy','true')
        try{await fn()}catch(error){
          status.textContent=typeof error==='string'?error:'操作失败，请检查配置或授权'
        }finally{busy=false;b.setAttribute('aria-busy','false')}
      })
      if(kind==='dialog-clear'||kind==='dialog-test')actions.prepend(b)
      else buttons.append(b)
      return b
    }
    const field=(title,placeholder,type='text',container=body,prefix='')=>{
      const input=el('input'),label=el('label',title)
      input.type=type;input.placeholder=placeholder;input.autocomplete='off'
      input.maxLength=2048
      input.setAttribute('aria-label',prefix+title)
      label.append(input);container.append(label)
      return input
    }
    const title=el('h2',id==='@new'?'新增自定义供应商':id==='glm'?'GLM Coding Plan':'核对连接目标')
    if(network)title.textContent=(source?.name??'OpenAI Codex')+' · 网络设置'
    title.id='settings-dialog-title'
    panel.setAttribute('aria-labelledby',title.id)
    if(styled)actions.append(buttons)
    panel.append(title,body,status,actions)
    if(providerId){
      document.querySelector('main').hidden=true
      panel.open=true
      panel.scrollTop=0
    }else panel.showModal()
    const reopen=(sourceId=id,draft=null,remove=null)=>{
      if(rev!==generation)return
      close()
      return dialog(sourceId,draft,remove)
    }
    const cancel=button('取消',edit||removing?()=>reopen():close)
    const changed=()=>{send('changed',id);if(rev===generation)close()}
    if(network){
      const custom=id!=='codex'&&id!=='glm'
      const request=(prefix,config)=>{
        const args=config?{config}:{}
        if(!source)return invoke(prefix+'codex_network',config?args:undefined)
        return invoke(prefix+'provider_network',{id,revision:source.revision,...args})
      }
      const modes=[
        ['auto','自动',id==='glm'?'读取代理环境变量；未设置时直连，不读取系统代理。':'优先读取代理环境变量，其次使用系统静态代理。不支持 PAC。'],
        ['manual','手动代理',custom?'仅支持本机 HTTP 代理。私网供应商请使用直连。':'仅支持本机 HTTP 代理。请填写代理软件的实际端口。'],
        ['direct','直连',custom?'不使用代理。仅此供应商生效。':'忽略环境变量和系统代理，直接连接 '+(id==='glm'?'GLM':'OpenAI')+'。']
      ].filter(([value])=>!custom||value!=='auto')
      const safeErrors=new Set([
        '未授权此供应商','地址或配置已变化，已暂停；请核对并重新授权','私网供应商仅支持直连',
        'GLM 连接失败，请核对配置','代理连接失败，请检查本机 HTTP 代理','代理连接超时',
        '网络请求失败或超时','网络设置无效，请重新设置本机 HTTP 代理或连接方式',
        '只读跟随中，请在采集端测试连接','供应商凭据不可用，请重新授权','供应商 DNS 查询失败',
        '供应商 DNS 超时','GLM 代理环境变量无效','认证失败（HTTP 401）','访问被拒绝（HTTP 403）',
        '请求太频繁，请稍后重试'
      ])
      const row=el('div'),choices=el('div'),hint=el('small'),manual=el('div')
      row.className='row'
      choices.className='choices'
      choices.setAttribute('role','group')
      choices.setAttribute('aria-label','连接方式')
      row.append(el('span','连接方式'),choices)
      body.append(row,manual,hint)
      const needsAuth=custom&&!source.authorized
      if(needsAuth)body.append(el('small','请先在「配置 API 与管理」核对地址并授权，再测试连接。'))
      const address=field('代理地址','http://127.0.0.1:7897','text',manual)
      address.spellcheck=false
      address.maxLength=64
      address.addEventListener('input',()=>{status.textContent=''})
      manual.hidden=true
      let mode
      const options=modes.map(([value,label])=>{
        const b=el('button',label)
        b.type='button';b.className='option';b.disabled=true
        b.addEventListener('click',()=>{if(!b.disabled)select(value)})
        choices.append(b)
        return b
      })
      function select(value){
        mode=value
        manual.hidden=value!=='manual'
        modes.forEach(([key,,description],i)=>{
          options[i].setAttribute('aria-pressed',String(key===mode))
          if(key===mode)hint.textContent=description
        })
        status.textContent=''
      }
      async function run(saving){
        const config={mode,address:mode==='manual'?address.value.trim():''}
        const local=/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/.exec(config.address)
        if(mode==='manual'&&(!local||Number(local[1])<1||Number(local[1])>65535)){
          status.textContent='请输入本机 HTTP 代理地址，例如 http://127.0.0.1:7897。'
          address.focus()
          return
        }
        disable(true)
        status.textContent=saving?'正在保存…':'正在测试连接…'
        try{
          if(saving){
            savingNetwork=cancel.disabled=true
            try{await request('save_',config)}
            finally{savingNetwork=cancel.disabled=false}
            if(source){send('networkChanged',id);close()}
            else changed()
          }else{
            const result=await request('test_',config)
            if(rev===generation)status.textContent=networkResults[result]??networkResults.service
          }
        }catch(error){
          if(rev===generation)status.textContent=safeErrors.has(error)?error:
            saving?'保存失败，请检查设置后重试。':'测试失败，请检查设置后重试。'
        }finally{if(rev===generation)disable(false)}
      }
      const test=button('测试连接',()=>run(false),'dialog-test')
      const save=button('保存',()=>run(true),'dialog-save')
      function disable(value){
        for(const control of [...options,address,save])control.disabled=value
        test.disabled=value||needsAuth
      }
      disable(true)
      status.textContent='正在读取网络设置…'
      try{
        const config=await request('')
        if(!modes.some(([value])=>value===config.mode))throw Error('invalid mode')
        if(rev!==generation)return
        address.value=config.address
        select(config.mode)
        disable(false)
      }catch{
        if(rev!==generation)return
        select(custom?'direct':'auto')
        disable(false)
        status.textContent='无法读取原设置，请重新选择并保存。'
      }
      return
    }
    if(removing){
      title.textContent='删除「'+removing.name+'」？'
      status.textContent=removing.url+' · 将从配置文件移除此供应商，同时清除本机 Rust 客户端保存的 Key。此操作无法撤销。'
      button('确认删除并忘记 Key',async()=>{
        await invoke('delete_source',{id,revision:removing.revision})
        changed()
      })
      return
    }
    if(id==='@new'||edit){
      if(edit)title.textContent='编辑供应商配置'
      const initial=edit?.draft
      const name=field('名称','供应商名称')
      const local=field('本机 HTTP 接口（仅回环直连）','','checkbox')
      local.checked=initial?.allowLocal===true
      const url=field('HTTPS 接口','https://example.org/usage')
      const updateMode=()=>{
        const title=local.checked?'接口地址':'HTTPS 接口'
        if(url.parentElement)url.parentElement.firstChild.textContent=title
        url.setAttribute('aria-label',title)
        url.placeholder=local.checked?'http://127.0.0.1:8080/usage':'https://example.org/usage'
      }
      local.addEventListener('change',updateMode)
      updateMode()
      name.value=initial?.name??''
      url.value=initial?.url??''
      const header=el('select')
      for(const [value,label] of [['bearer','Authorization · Bearer'],['raw','Authorization'],['api','X-API-Key']]){
        const option=el('option',label);option.value=value;header.append(option)
      }
      const line=el('label','认证方式');line.append(header);body.append(line)
      header.value=initial?.header??'bearer'
      const meter=el('div')
      body.append(meter)
      let primaryFields
      const windowFields=(slot,label)=>{
        const previous=initial?.[slot]
        const group=el('div')
        const optional=slot!=='primary'
        let enabled
        if(optional){
          enabled=field('启用'+label,'','checkbox')
          enabled.checked=!!previous
          group.hidden=!enabled.checked
          enabled.addEventListener('change',()=>{group.hidden=!enabled.checked})
        }else body.append(el('h3',label))
        body.append(group)
        const fields={
          used:field('已用字段','data.used','text',group,label),
          limit:field('总量字段','留空则已用字段为百分比','text',group,label),
          reset:field('重置时间','data.reset_at（Unix 时间）','text',group,label),
          hours:field('周期小时','1–8784，留空按自然日绘图','number',group,label)
        }
        fields.hours.min=1;fields.hours.max=8784
        if(!optional)primaryFields=fields
        for(const [k,input] of Object.entries(fields))input.value=previous?.[k]??''
        return ()=>{
          if(optional&&!enabled.checked)return null
          if(fields.hours.validity?.badInput)throw '周期请填 1 到 8784 的整数小时'
          return Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value.trim()]))
        }
      }
      const primary=windowFields('primary','主窗口')
      const spec=meterFields(meter,initial?.prepaid,mode=>{
        const {used,limit,reset,hours}=primaryFields
        if(!used.parentElement)return
        const fieldName=mode==='balance'?'余额字段':'已用字段'
        used.parentElement.firstChild.textContent=fieldName
        used.setAttribute('aria-label','主窗口'+fieldName)
        used.placeholder=mode==='balance'?'data.balance':'data.used'
        limit.parentElement.hidden=!!mode&&mode!=='api'
        limit.placeholder=mode?'data.total':'留空则已用字段为百分比'
        reset.parentElement.hidden=hours.parentElement.hidden=!!mode
      })
      const weekly=windowFields('weekly','周额度')
      const monthly=windowFields('monthly','月额度')
      status.textContent='请勿在这里填写 Key。'+(edit?'更改接口或认证方式会清除旧授权。取消勾选会移除对应窗口。':'保存后请核对地址并单独授权。')
      button(edit?'保存配置':'保存并核对',async()=>{
        const draft={name:name.value.trim(),url:url.value.trim(),header:header.value,
          primary:primary(),weekly:weekly(),monthly:monthly()}
        const prepaid=spec()
        if(prepaid){
          draft.prepaid=prepaid
          draft.primary.hours=draft.primary.reset=''
          if(prepaid.mode!=='api')draft.primary.limit=''
        }
        if(local.checked)draft.allowLocal=true
        let sourceId=id
        if(edit)await invoke('edit_source',{id,revision:edit.revision,draft})
        else sourceId=(await invoke('add_source',{draft})).id
        send('changed',sourceId)
        await reopen(sourceId)
      },'dialog-save')
      return
    }
    const key=field('API Key','不回填已保存的密钥','password')
    key.disabled=true
    const take=()=>{const value=key.value;key.value='';return value}
    if(id==='glm'){
      const save=button('保存 GLM Key',async()=>{await invoke('save_glm_key',{key:take()});changed()},'dialog-save')
      const clear=button('清除本机 GLM Key',async()=>{await invoke('clear_glm_key');changed()},'dialog-clear')
      save.disabled=clear.disabled=true
      const result=await invoke('glm_key_status')
      status.textContent=result.environment?'GLM_API_KEY 环境变量优先':result.error?'无法读取本机凭据，请检查系统授权':result.saved?'已保存在 '+(result.vault||'系统凭据存储'):'尚未保存 Key'
      save.disabled=clear.disabled=key.disabled=!result.supported
      return
    }
    const endpoint=el('div'),address=el('div'),details=el('div'),badge=el('span')
    endpoint.className='auth-endpoint'
    address.className='auth-url'
    badge.className='auth-state'
    endpoint.append(address,details)
    body.prepend(endpoint)
    const management=el('div')
    management.className='auth-management'
    management.setAttribute('role','group')
    management.setAttribute('aria-label','供应商管理')
    panel.append(management)
    let review,info
    const setTarget=source=>{
      title.textContent=source.name
      // Inspection returns endpoint metadata only. Never infer consent from a DNS result.
      const current=info?.revision===source.revision?info:null
      badge.textContent=current?.needsReview?'需重新授权':current?.saved?'已授权':'待授权'
      badge.dataset.saved=String(!!current?.saved&&!current.needsReview)
      title.append(badge)
      address.textContent=source.url
    }
    const resetReview=()=>{
      key.value='';key.disabled=authorize.disabled=true;review=null
      status.className=''
      details.replaceChildren()
      panel.dataset.reviewed='false'
      inspect.className='action dialog-save'
      inspect.textContent='核对地址'
    }
    const inspect=button('核对地址',async()=>{
      resetReview()
      status.textContent='正在核对地址…'
      const checked=await invoke('inspect_extra_source',{id})
      if(rev!==generation)return
      review=checked
      setTarget(checked.source)
      const local=checked.source.loopback===true
      details.append(el('div','认证头  '+checked.header),el('div',(local?'本机直连  ':'DNS  ')+checked.addresses.join(', ')))
      status.textContent=local?'请确认本机服务和端口，仅使用该服务的独立 Key。':
        checked.private?'含私有地址，请确认网络可信后再输入 Key。':'确认地址和认证头无误后，输入 Key 并授权。'
      status.className=local||checked.private?'auth-warning':''
      panel.dataset.reviewed='true'
      inspect.className='action'
      inspect.textContent='重新核对'
      key.disabled=authorize.disabled=false;key.focus()
    },'dialog-save')
    const authorize=button('保存并授权',async()=>{
      if(!review)return
      try{
        await invoke('authorize_extra_source',{id,revision:review.source.revision,binding:review.binding,key:take()})
      }catch(error){
        resetReview()
        throw error
      }
      changed()
    },'dialog-save auth-submit')
    resetReview()
    const forget=button('忘记 Key',async()=>{
      resetReview()
      await invoke('clear_extra_source',{id})
      changed()
    })
    management.append(forget)
    let list
    try{list=await invoke('list_electron_sources')}
    catch{
      if(!review)status.textContent='无法读取供应商配置，请检查配置文件后重新打开。'
      return
    }
    info=list.find(x=>x.id===id)
    if(!info&&!review)status.textContent='未找到该供应商，请刷新后重新打开。'
    if(info&&rev===generation){
      setTarget(review?.source??info)
      if(!review){
        status.textContent=info.saved&&!info.needsReview?'如需更换 Key，请先核对地址。':'先核对地址，再输入 API Key。'
      }
      const configure=button('编辑配置',async()=>{
        resetReview()
        const draft=await invoke('source_draft',{id,revision:info.revision})
        await reopen(id,{draft,revision:info.revision})
      })
      const remove=button('删除供应商',()=>{
        resetReview()
        return reopen(id,null,info)
      },'auth-remove')
      management.prepend(configure)
      management.append(remove)
    }
  }
  channel.onmessage=({data:{type,value}})=>{
    if(type==='model'){
      first(value)
      for(const listener of listeners)listener(value)
    }else if(type==='codexTest'&&!providerId)toast('OpenAI Codex · '+(networkResults[value]??networkResults.service))
    else if(type==='notice')toast(value)
    else if(type==='dialog'&&!providerId)void dialog(value).catch(()=>toast('无法读取供应商配置'))
  }
  document.querySelector('header').addEventListener('mousedown',e=>{
    if(e.button===0&&!e.target.closest('button'))void current.startDragging()
  })
  // Reuse the controls when a provider refresh rebuilds the General page.
  const loginSwitch=el('button','登录时启动 Quota Deck')
  loginSwitch.className='row toggle'
  loginSwitch.setAttribute('role','switch')
  const knob=el('span')
  knob.className='switch'
  loginSwitch.append(knob)
  const detail=el('p')
  detail.className='notice'
  detail.setAttribute('role','status')
  const actions=el('div')
  actions.className='row'
  const loginButton=text=>{
    const b=el('button',text)
    b.className='action'
    actions.append(b)
    return b
  }
  const manage=loginButton('系统登录项')
  const retry=loginButton('刷新')
  const cancel=loginButton('取消')
  const save=loginButton('保存')
  let snapshot, draft=false, busy=false, revision=0
  function paintLogin(error=''){
    const {state,exe,target}=snapshot||{}
    const registered=['on','approval','missing','duplicate'].includes(state)
    const messages={
      preview:'开发、测试或临时目录中的副本不能设置登录启动。',
      manual:'请将正式应用放入“应用程序”。临时签名版请在系统设置 → 通用 → 登录项中手动管理。',
      legacy:'请在系统偏好设置 → 用户与群组 → 登录项中手动管理。',
      approval:'需要在系统登录项中批准。关闭开关可取消登记。',
      disabled:'Windows 已禁用启动项，请在 Windows 设置 → 应用 → 启动中检查后刷新。',
      duplicate:'已登记两个指向当前程序的快捷方式。关闭并保存将移除两项，再开启可只登记一次。',
      conflict:'同名启动项无法确认归属，请在 shell:startup 中检查。',
      other:'另一份程序已登记，请先从原版关闭或在 shell:startup 中移除对应快捷方式。'+target,
      missing:'原路径已失效。关闭并保存以清除，再开启登记当前程序。'+target,
      on:exe?'快捷方式已登记。请在 Windows 设置 → 应用 → 启动中核对是否允许。':'已登记系统登录项。',
      off:'登录后以普通方式打开挂件。'
    }
    loginSwitch.disabled=busy||!['on','off','approval','missing','duplicate'].includes(state)
    loginSwitch.setAttribute('aria-checked',String(draft?!registered:registered))
    save.hidden=cancel.hidden=!draft
    save.disabled=cancel.disabled=retry.disabled=manage.disabled=busy
    manage.hidden=!!exe||!state||state==='preview'
    retry.hidden=draft
    const hint=draft?(state==='duplicate'?'保存后将移除两个登录项。':registered?'保存后将移除登录项。':'确认将此程序用作日用版本，保存后登记登录项。'):messages[state]
    detail.textContent=[error,hint,exe&&('当前程序：'+exe)].filter(Boolean).join(' ')
  }
  async function refreshLogin(args={}){
    if(busy)return
    const id=++revision
    busy=!!args.expected||!!args.manage
    draft=false
    paintLogin()
    let error=''
    try{const next=await invoke('login_item',args);if(id===revision)snapshot=next}
    catch(e){
      error='登录项操作失败：'+String(e)
      if(id!==revision)return
      snapshot=null
      if(busy)try{snapshot=await invoke('login_item')}catch{}
    }
    if(id===revision){busy=false;paintLogin(error)}
  }
  loginSwitch.onclick=()=>{++revision;draft=!draft;paintLogin()}
  cancel.onclick=retry.onclick=()=>refreshLogin()
  save.onclick=()=>refreshLogin({expected:snapshot})
  manage.onclick=()=>refreshLogin({manage:true})
  window.addEventListener('focus',()=>{if(loginSwitch.isConnected&&!draft)void refreshLogin()})
  // Each selection rebuilds the settings page. Keep the checklist outside
  // that subtree so mouse and keyboard users can continue selecting.
  let sourceMenu
  function edgeSource(item){
    const row=el('div'),trigger=el('button')
    row.className='row'
    trigger.className='rate-mode edge-source'
    trigger.type='button'
    trigger.disabled=!item.enabled
    const checked=item.children.filter(c=>c.checked).map(c=>c.label)
    const summary=checked.length>1?'已选 '+checked.length+' 个数据源':checked[0]
    trigger.append(el('span',summary))
    trigger.title=checked.join('、')
    trigger.setAttribute('aria-label',item.label+'，'+trigger.title)
    trigger.setAttribute('aria-expanded',String(!!sourceMenu))
    row.append(el('span',item.label),trigger)
    function refresh(){
      const menu=sourceMenu
      menu.trigger=trigger
      const signature=JSON.stringify(item.children.map(c=>[c.key,c.label,c.enabled]))
      if(menu.signature!==signature){
        menu.signature=signature
        const active=document.activeElement.value
        menu.replaceChildren(...item.children.map(c=>{
          const label=el('label'),input=el('input')
          input.type='checkbox'
          input.value=c.key
          input.disabled=!c.enabled
          input.addEventListener('change',()=>send('select',c.key))
          label.append(el('span',c.label),input)
          return label
        }))
        const inputs=[...menu.querySelectorAll('input')]
        ;(inputs.find(input=>input.value===active)??inputs[0])?.focus({preventScroll:true})
      }
      menu.querySelectorAll('input').forEach((input,i)=>{input.checked=item.children[i].checked})
      requestAnimationFrame(menu.position)
    }
    if(sourceMenu)refresh()
    trigger.addEventListener('click',()=>{
      if(sourceMenu)return sourceMenu.close()
      const menu=sourceMenu=el('div')
      menu.className='edge-source-menu'
      menu.setAttribute('role','group')
      menu.setAttribute('aria-label',item.label)
      trigger.setAttribute('aria-expanded','true')
      document.body.append(menu)
      const controller=new AbortController()
      const options={capture:true,signal:controller.signal}
      menu.close=()=>{
        controller.abort()
        menu.trigger.setAttribute('aria-expanded','false')
        sourceMenu=null
        menu.remove()
      }
      menu.position=()=>{
        if(!menu.isConnected)return
        if(!menu.trigger.isConnected)return menu.close()
        const rect=menu.trigger.getBoundingClientRect()
        const below=innerHeight-rect.bottom-10,above=rect.top-10
        const up=below<Math.min(240,menu.scrollHeight+2)&&above>below
        Object.assign(menu.style,{left:rect.left+'px',width:rect.width+'px',
          top:up?'auto':rect.bottom+4+'px',bottom:up?innerHeight-rect.top+4+'px':'auto',
          maxHeight:Math.min(260,up?above:below)+'px'})
      }
      const outside=e=>{if(!menu.contains(e.target)&&!menu.trigger.contains(e.target))menu.close()}
      window.addEventListener('pointerdown',outside,options)
      window.addEventListener('focusin',outside,options)
      window.addEventListener('resize',menu.position,options)
      document.querySelector('main').addEventListener('scroll',menu.position,options)
      window.addEventListener('keydown',e=>{
        if(e.key==='Escape'){
          e.preventDefault()
          e.stopImmediatePropagation()
          menu.close()
          menu.trigger.focus({preventScroll:true})
        }
      },options)
      refresh()
      menu.position()
    })
    return row
  }
  window.settings={
    edgeSource,
    providerId,providerGear,providerPage,
    percentTemplates(templates){
      const row=el('div'),fields=el('div')
      row.className='row percent-templates'
      row.append(el('span','显示模板'),fields)
      for(const [mode,label] of [['used','用量'],['remaining','余量']]){
        const input=el('textarea')
        input.rows=1
        input.autocomplete='off'
        input.spellcheck=false
        input.maxLength=80
        input.value=templates[mode]
        input.placeholder=mode==='used'?'已用 {used} {unit}':'余 {remaining} {unit}'
        input.setAttribute('aria-label',label+'模式显示模板')
        input.title='已用 {used} {unit} 余 {remaining} {unit}\n周期制单位为 %，充值制使用供应商单位。留空恢复默认显示'
        const save=()=>{
          if(input.value.includes('\n'))input.value=input.value.replaceAll('\n',' ')
          send('percentTemplate',{mode,text:input.value})
        }
        input.addEventListener('input',event=>{if(!event.isComposing)save()})
        input.addEventListener('compositionend',save)
        input.addEventListener('keydown',event=>{
          if(event.key==='Enter'&&!event.isComposing){event.preventDefault();input.blur()}
        })
        fields.append(input)
      }
      return row
    },
    decimalPlaces(item){
      const row=el('div'),box=el('div'),input=el('input')
      row.className='row'
      box.className='decimal-stepper'
      input.className='decimal-places'
      input.setAttribute('aria-label',item.label)
      input.type='number'
      input.min=item.children[0].id
      input.max=item.children.at(-1).id
      input.step='1'
      input.disabled=!item.enabled
      let selected=item.children.find(choice=>choice.checked)
      const stepButton=(delta,label)=>{
        const button=el('button')
        button.type='button'
        button.setAttribute('aria-label',label+item.label)
        button.addEventListener('click',()=>choose(item.children[item.children.indexOf(selected)+delta]))
        return button
      }
      const minus=stepButton(-1,'减少'),plus=stepButton(1,'增加')
      function sync(){
        input.value=selected.id
        const index=item.children.indexOf(selected)
        minus.disabled=input.disabled||!item.children[index-1]?.enabled
        plus.disabled=input.disabled||!item.children[index+1]?.enabled
      }
      function choose(next){
        if(!next||!next.enabled||next===selected)return
        selected=next
        sync()
        send('select',next.key)
      }
      sync()
      input.addEventListener('input',()=>choose(item.children.find(choice=>choice.id===input.value)))
      input.addEventListener('blur',sync)
      input.addEventListener('keydown',event=>{
        if(event.key==='Enter')input.blur()
      })
      box.append(minus,input,plus)
      row.append(el('span',item.label),box)
      return row
    },
    rateMode(item){
      const row=el('label'), select=el('select')
      row.className='row'
      select.className='rate-mode'
      select.dataset.key=item.id
      select.disabled=!item.enabled
      for(const choice of item.children){
        const option=el('option',choice.label)
        option.value=choice.key
        option.selected=choice.checked
        option.disabled=!choice.enabled
        select.append(option)
      }
      select.addEventListener('change',()=>send('select',select.value))
      // Make room below the trigger in short windows without moving it on a closed-menu click.
      const revealPicker=()=>{
        if(!CSS.supports('appearance:base-select') || select.matches(':open'))return
        requestAnimationFrame(()=>{
          if(select.matches(':open'))select.scrollIntoView({block:'nearest'})
        })
      }
      select.addEventListener('mousedown',revealPicker)
      select.addEventListener('keydown',event=>{
        if(event.key==='Escape' && CSS.supports('selector(:open)') && select.matches(':open')) event.stopPropagation()
        else if(['Enter',' ','ArrowDown','ArrowUp'].includes(event.key))revealPicker()
      })
      row.append(el('span',item.label),select)
      return row
    },
    login(panel){
      panel.append(loginSwitch,detail,actions)
      if(!draft&&!busy)void refreshLogin()
    },
    read(){send('read');return initial},
    subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    select(key){send('select',key)},
    adjust(key,amount){send('adjust',{key,amount})},
    resetTuning(){send('reset')},
    navigate(page,chartPage){send('navigate',{page,chartPage})},
    open(action){void invoke('widget_action',{action}).catch(()=>toast('无法打开目标'))},
    close(){if(!providerId)close();if(!savingNetwork)void current.close()}
  }
})()
