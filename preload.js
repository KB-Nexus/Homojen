const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  savePDF: name => ipcRenderer.invoke('save-pdf', name),
  loadData: () => ipcRenderer.invoke('data-load'),
  saveData: data => ipcRenderer.invoke('data-save', data),
  backupData: data => ipcRenderer.invoke('data-backup', data),
  restoreData: () => ipcRenderer.invoke('data-restore'),
  exportData: data => ipcRenderer.invoke('data-export', data),
  restoreFocus: () => ipcRenderer.send('restore-focus'),
  onInstanceKicked: callback => ipcRenderer.on('instance-kicked', (_e, info) => callback(info))
});
