'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dvr', {
  platform: process.platform,
  onFullScreen: (fn) => ipcRenderer.on('app:fullscreen', (_e, on) => fn(on)),
  getConfig: () => ipcRenderer.invoke('config:get'),
  testConfig: (c) => ipcRenderer.invoke('config:test', c),
  setConfig: (c) => ipcRenderer.invoke('config:set', c),
  info: () => ipcRenderer.invoke('dvr:info'),
  now: () => ipcRenderer.invoke('dvr:now'),
  recordings: (q) => ipcRenderer.invoke('dvr:recordings', q),
  storage: (q) => ipcRenderer.invoke('dvr:storage', q),
  thumb: (q) => ipcRenderer.invoke('media:thumb', q),
  liveFrame: (q) => ipcRenderer.invoke('media:liveFrame', q),
  snapshot: (q) => ipcRenderer.invoke('media:snapshot', q),
  openStream: (o) => ipcRenderer.invoke('stream:open', o),
  chooseDir: () => ipcRenderer.invoke('export:chooseDir'),
  exportClip: (o) => ipcRenderer.invoke('export:run', o),
  showFile: (f) => ipcRenderer.invoke('shell:show', f),
  onVisibility: (fn) => ipcRenderer.on('app:visibility', (_e, visible) => fn(visible)),
  onGoLive: (fn) => ipcRenderer.on('app:live', () => fn()),
  onResume: (fn) => ipcRenderer.on('app:resume', () => fn()),
  onHostChanged: (fn) => ipcRenderer.on('app:hostChanged', (_e, host) => fn(host)),
  findDvr: () => ipcRenderer.invoke('dvr:find'),
  openMini: (q) => ipcRenderer.invoke('mini:open', q),
  showMain: () => ipcRenderer.invoke('app:showMain'),
  onMiniChannel: (fn) => ipcRenderer.on('mini:channel', (_e, ch) => fn(ch)),
  onExportProgress: (fn) => {
    const h = (_e, p) => fn(p);
    ipcRenderer.on('export:progress', h);
    return () => ipcRenderer.removeListener('export:progress', h);
  },
});
