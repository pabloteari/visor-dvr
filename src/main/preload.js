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
  onOpenAt: (fn) => ipcRenderer.on('app:openAt', (_e, o) => fn(o)),
  onDvrEvent: (fn) => ipcRenderer.on('dvr:event', (_e, ev) => fn(ev)),
  onEventsStatus: (fn) => ipcRenderer.on('dvr:eventsStatus', (_e, st) => fn(st)),
  onRebooting: (fn) => ipcRenderer.on('dvr:rebooting', () => fn()),
  dvrset: {
    channel: (q) => ipcRenderer.invoke('dvrset:channel', q),
    saveChannel: (q) => ipcRenderer.invoke('dvrset:saveChannel', q),
    general: () => ipcRenderer.invoke('dvrset:general'),
    ntp: (q) => ipcRenderer.invoke('dvrset:ntp', q),
    p2p: (q) => ipcRenderer.invoke('dvrset:p2p', q),
    clock: () => ipcRenderer.invoke('dvrset:clock'),
    reboot: () => ipcRenderer.invoke('dvrset:reboot'),
    log: (q) => ipcRenderer.invoke('dvrset:log', q),
    journal: () => ipcRenderer.invoke('dvrset:journal'),
    undo: (q) => ipcRenderer.invoke('dvrset:undo', q),
    addViewer: (q) => ipcRenderer.invoke('dvrset:addViewer', q),
    deleteUser: (q) => ipcRenderer.invoke('dvrset:deleteUser', q),
    unlock: (q) => ipcRenderer.invoke('dvrset:unlock', q),
  },
  alerts: {
    get: () => ipcRenderer.invoke('alerts:get'),
    set: (s) => ipcRenderer.invoke('alerts:set', s),
    test: (q) => ipcRenderer.invoke('alerts:test', q),
  },
  openMini: (q) => ipcRenderer.invoke('mini:open', q),
  showMain: () => ipcRenderer.invoke('app:showMain'),
  onMiniChannel: (fn) => ipcRenderer.on('mini:channel', (_e, ch) => fn(ch)),
  onExportProgress: (fn) => {
    const h = (_e, p) => fn(p);
    ipcRenderer.on('export:progress', h);
    return () => ipcRenderer.removeListener('export:progress', h);
  },
});
