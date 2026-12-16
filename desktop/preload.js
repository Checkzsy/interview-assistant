const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  hideWindow: () => ipcRenderer.invoke('hide-window'),
  minimizeWindow: () => ipcRenderer.invoke('minimize-window'),
  quitApp: () => ipcRenderer.invoke('quit-app'),
  showWindow: () => ipcRenderer.invoke('show-window'),
  getShortcuts: () => ipcRenderer.invoke('get-shortcuts'),
  updateShortcuts: (shortcuts) => ipcRenderer.invoke('update-shortcuts', shortcuts),
  resetShortcuts: () => ipcRenderer.invoke('reset-shortcuts'),
  toggleAlwaysOnTop: () => ipcRenderer.invoke('toggle-always-on-top'),
  toggleContentProtection: () => ipcRenderer.invoke('toggle-content-protection'),
  setContentProtection: (enabled) => ipcRenderer.invoke('set-content-protection', enabled),
  getWindowState: () => ipcRenderer.invoke('get-window-state'),
  getCaptureCapability: () => ipcRenderer.invoke('get-capture-capability'),
  getLanAccess: () => ipcRenderer.invoke('get-lan-access'),
  setLanAccess: (enabled) => ipcRenderer.invoke('set-lan-access', Boolean(enabled)),
  setClipboardWatch: (enabled) => ipcRenderer.invoke('set-clipboard-watch', Boolean(enabled)),
  onClipboardText: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('clipboard:text', wrapped);
    return () => ipcRenderer.removeListener('clipboard:text', wrapped);
  },
  syncOverlayWindow: (payload) => ipcRenderer.invoke('sync-overlay-window', payload),
  resizeOverlayWindow: (payload) => ipcRenderer.invoke('resize-overlay-window', payload),
  destroyOverlay: () => ipcRenderer.invoke('destroy-overlay'),
  moveOverlayWindow: (dx, dy) => ipcRenderer.invoke('move-overlay-window', dx, dy),
  overlayDragStart: () => ipcRenderer.sendSync('overlay-drag-start'),
  overlayDragEnd: () => ipcRenderer.send('overlay-drag-end'),
  getOverlayState: () => ipcRenderer.invoke('get-overlay-state'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  getUpdaterState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdate: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: (options) => ipcRenderer.invoke('updater:install', options),
  onUpdaterState: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('updater:state', wrapped);
    return () => ipcRenderer.removeListener('updater:state', wrapped);
  },

  onOverlayState: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('overlay-state', wrapped);
    return () => ipcRenderer.removeListener('overlay-state', wrapped);
  },
  onCycleOverlayOpacity: (listener) => {
    const wrapped = () => listener();
    ipcRenderer.on('cycle-overlay-opacity', wrapped);
    return () => ipcRenderer.removeListener('cycle-overlay-opacity', wrapped);
  },
  onShortcuts: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('shortcuts-state', wrapped);
    return () => ipcRenderer.removeListener('shortcuts-state', wrapped);
  },
  onFocusTabCommand: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('focus-tab-command', wrapped);
    return () => ipcRenderer.removeListener('focus-tab-command', wrapped);
  },
  onOverlayQuestionCommand: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('overlay-question-command', wrapped);
    return () => ipcRenderer.removeListener('overlay-question-command', wrapped);
  },
  onOverlayScrollCommand: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('overlay-scroll-command', wrapped);
    return () => ipcRenderer.removeListener('overlay-scroll-command', wrapped);
  },
  onDesktopToast: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('desktop-toast', wrapped);
    return () => ipcRenderer.removeListener('desktop-toast', wrapped);
  },
  onConfigUpdated: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('config-updated', wrapped);
    return () => ipcRenderer.removeListener('config-updated', wrapped);
  },
  removeOverlayStateListener: (listener) => {
    if (listener) ipcRenderer.removeListener('overlay-state', listener);
  },
});
