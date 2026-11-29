'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args).then((r) => { if (!r.ok) throw new Error(r.error); return r.data; });
const on = (ch) => (cb) => { const f = (_e, p) => cb(p); ipcRenderer.on(ch, f); return () => ipcRenderer.removeListener(ch, f); };

contextBridge.exposeInMainWorld('chumpy', {
  state: call('state'), connect: call('connect'), disconnect: call('disconnect'), select: call('select'),
  import: call('import'), importClipboard: call('importClipboard'), importFile: call('importFile'),
  addSub: call('addSub'), refreshSub: call('refreshSub'), refreshAll: call('refreshAll'), removeSub: call('removeSub'),
  removeProfile: call('removeProfile'), ping: call('ping'), cancelPing: call('cancelPing'), copyLink: call('copyLink'),
  setExcluded: call('setExcluded'), autoPickNow: call('autoPickNow'), autoForget: call('autoForget'), testService: call('testService'),
  relaunchAdmin: call('relaunchAdmin'), createShortcut: call('createShortcut'), restart: call('restart'),
  checkUpdate: call('checkUpdate'), installUpdate: call('installUpdate'), skipVersion: call('skipVersion'),
  openExternal: call('openExternal'), readClipboard: call('readClipboard'),
  setCustom: call('setCustom'), setSettings: call('setSettings'), pickWallpaper: call('pickWallpaper'),
  exportBackup: call('exportBackup'), importBackup: call('importBackup'), isAdmin: call('isAdmin'),
  onState: on('state'), onStatus: on('status'), onSpeed: on('speed'), onLog: on('log'), onPingBatch: on('pingBatch'), onPingProgress: on('pingProgress'), onDeepLink: on('deeplink'),
  onAutoProgress: on('autoProgress'), onAutoSwitched: on('autoSwitched'), onUpdate: on('update'), onUpdateProgress: on('updateProgress'),
});
