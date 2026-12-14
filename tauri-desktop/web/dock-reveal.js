'use strict'

;(() => {
  const host = window.__TAURI__.window.getCurrentWindow()
  const tab = document.getElementById('edge-tab')
  const exits = { left:'-110% 0', right:'110% 0', top:'0 -110%', bottom:'0 110%' }
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))
  let active

  function cancel() {
    active?.animation?.cancel()
    active = null
  }

  // The ordinary dock event owns the final hidden state and the existing
  // full-size surface transition, including detach and interrupted reveals.
  host.listen('quota-dock', cancel)
  host.listen('quota-dock-reveal', async ({payload:reveal}) => {
    cancel()
    const step = active = {}
    const exit = exits[document.body.dataset.dock]
    if (exit && !tab.hidden) {
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches && tab.animate) {
        // Individual translate preserves the perpendicular centering transform.
        step.animation = tab.animate({translate:['0 0',exit]}, {
          duration:110, easing:'cubic-bezier(.45,0,.8,.55)', fill:'forwards'
        })
        try { await step.animation.finished } catch { /* dock changed */ }
      }
      if (active !== step) return
      tab.hidden = true
      // Present one completely transparent frame *before* native bounds grow.
      await nextFrame()
      await nextFrame()
    }
    if (active !== step) return
    // The native watchdog also releases the tab if IPC or painting stalls.
    await window.__TAURI__.core.invoke('dock_widget',{action:'revealed',enabled:true,reveal})
      .catch(() => {})
  })
})()
