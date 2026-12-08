const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('quotaDeck', {
  state: () => ipcRenderer.invoke('quota:state'),
  menu: () => ipcRenderer.send('quota:menu'),
  lock: (enabled) => ipcRenderer.send('quota:lock', enabled),
  refresh: () => ipcRenderer.send('quota:refresh'),
  configureGlmKey: () => ipcRenderer.send('quota:glm-key'),
  openExtraWebsite: (id) => ipcRenderer.send('quota:extra-website', id),
  setIntervalMinutes: (minutes) => ipcRenderer.send('quota:interval', minutes),
  preferences: (update) => ipcRenderer.send('quota:preferences', update),
  moveStart: () => ipcRenderer.send('quota:move-start'),
  resizeStart: (edge) => ipcRenderer.send('quota:resize-start', edge),
  gestureStep: () => ipcRenderer.send('quota:gesture-step'),
  gestureEnd: () => ipcRenderer.send('quota:gesture-end'),
  subscribe: (listener) => {
    const handler = (_event, state) => listener(state)
    ipcRenderer.on('quota:update', handler)
    return () => ipcRenderer.removeListener('quota:update', handler)
  }
})
