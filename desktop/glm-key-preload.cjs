const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('glmKeyDialog', {
  save: (value) => ipcRenderer.invoke('glm-key:save', value),
  cancel: () => ipcRenderer.send('glm-key:cancel')
})
