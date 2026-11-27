'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, dialog, clipboard, globalShortcut, nativeImage, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const Links = require('./src/core/links');
const Sub = require('./src/core/subscription');
const X = require('./src/core/xrayConfig');
const SysProxy = require('./src/core/sysproxy');
const Tun = require('./src/core/tun');
const { Store } = require('./src/core/store');
const { XrayManager } = require('./src/core/xrayManager');

const isDev = !app.isPackaged;
const res = (...p) => path.join(isDev ? path.join(__dirname, 'resources') : process.resourcesPath, ...p);
const ICON = path.join(__dirname, 'resources', 'icon.png');

let win = null, tray = null, store, xray, quitting = false;
let status = { state: 'down', error: '', since: 0 }; // down | connecting | up | disconnecting
let lastSample = null;
let busy = Promise.resolve();

// ---- single instance + chumpy:// deep links ------------------------------------------------
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient('chumpy', process.execPath, [path.resolve(process.argv[1])]);
else app.setAsDefaultProtocolClient('chumpy');

const deepLinkFrom = (argv) => argv.find((a) => /^chumpy:\/\//i.test(a));
let pendingLink = deepLinkFrom(process.argv);
app.on('second-instance', (_e, argv) => { showWindow(); const l = deepLinkFrom(argv); if (l) handleDeepLink(l); });
app.on('open-url', (e, url) => { e.preventDefault(); if (win) handleDeepLink(url); else pendingLink = url; });

function handleDeepLink(link) {
  const url = Sub.fromDeepLink(link);
  if (url) send('deeplink', url); // renderer asks for confirmation, like the Android app
}

// ---- helpers --------------------------------------------------------------------------------
const send = (ch, payload) => { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); };
const serial = (fn) => { const r = busy.then(fn, fn); busy = r.catch(() => {}); return r; }; // one connect/disconnect at a time
const sel = () => store.data.profiles.find((p) => p.id === store.data.selected) || null;
const S = () => store.settings;

function snapshot() {
  return {
    profiles: store.data.profiles, subscriptions: store.data.subscriptions, selected: store.data.selected,
    settings: store.settings, custom: store.data.custom, traffic: store.data.traffic, status,
    env: { platform: process.platform, version: app.getVersion(), hasCore: xray.hasCore(), tunSupported: Tun.supported(), systemDark: nativeTheme.shouldUseDarkColors },
  };
}
const pushState = () => send('state', snapshot());
function setStatus(state, error = '') { status = { state, error, since: Date.now() }; updateTray(); send('status', status); }

// ---- connection -----------------------------------------------------------------------------
async function doConnect() {
  const p = sel();
  if (!p) throw new Error('Pick a server first');
  setStatus('connecting');
  const s = S();
  const tun = s.mode === 'tun';
  let opts = { mode: s.routing, tun, socksPort: s.socksPort, httpPort: s.httpPort, apiPort: s.apiPort, allowLan: s.allowLan,
    custom: store.data.custom, dns: s.dns, bypassLan: s.bypassLan, blockTorrent: s.blockTorrent, logLevel: s.logLevel };
  try {
    if (tun) {
      const { alias } = await Tun.defaultRoute();
      opts = { ...opts, bindInterface: alias, tunName: 'chumpy0' };
    }
    await xray.start(X.buildFull(p, opts), s.socksPort);
    if (tun) await Tun.up({ tunName: 'chumpy0', serverHost: p.server, dnsServers: s.dns });
    else if (s.mode === 'proxy') await SysProxy.set(s.httpPort, s.socksPort);
    lastSample = null;
    setStatus('up');
  } catch (e) {
    await teardown();
    setStatus('down', String(e.message || e));
    throw e;
  }
}
async function teardown() {
  await Tun.down().catch(() => {});
  await SysProxy.clear().catch(() => {});
  await xray.stop();
}
const connect = () => serial(async () => { if (status.state === 'up') return; await doConnect(); });
const disconnect = () => serial(async () => {
  if (status.state === 'down') return;
  setStatus('disconnecting'); await teardown(); setStatus('down');
});
const toggle = () => (status.state === 'up' ? disconnect() : connect()).catch(() => {});
const reconnect = () => serial(async () => { if (status.state === 'up') { setStatus('disconnecting'); await teardown(); await doConnect(); } });

// ---- speed / traffic -------------------------------------------------------------------------
setInterval(async () => {
  if (status.state !== 'up') return;
  const t = await xray.stats(S().apiPort);
  if (!t) return;
  const now = Date.now();
  if (lastSample) {
    const dt = (now - lastSample.t) / 1000 || 1;
    const dUp = Math.max(0, t.proxyUp - lastSample.v.proxyUp), dDown = Math.max(0, t.proxyDown - lastSample.v.proxyDown);
    const dDUp = Math.max(0, t.directUp - lastSample.v.directUp), dDDown = Math.max(0, t.directDown - lastSample.v.directDown);
    store.addTraffic(dUp + dDUp, dDown + dDDown);
    send('speed', { up: dUp / dt, down: dDown / dt, directUp: dDUp / dt, directDown: dDDown / dt, totals: t, at: now });
  }
  lastSample = { t: now, v: t };
}, 1000);

// ---- import / subscriptions ------------------------------------------------------------------
function upsert(drafts, subscriptionId) {
  let added = 0;
  const ids = new Set();
  for (const d of drafts) {
    const id = (subscriptionId ? subscriptionId + ':' : '') + Links.stableId(d);
    ids.add(id);
    const i = store.data.profiles.findIndex((p) => p.id === id);
    if (i >= 0) { store.data.profiles[i] = { ...d, id, subscriptionId, ping: store.data.profiles[i].ping, pinned: store.data.profiles[i].pinned }; }
    else { store.data.profiles.push({ ...d, id, subscriptionId, ping: null }); added++; }
  }
  return { added, ids };
}

function importText(text) {
  const { profiles } = Sub.parseBody(text);
  if (!profiles.length) return { added: 0, total: 0 };
  const { added } = upsert(profiles, null);
  if (!store.data.selected) store.data.selected = store.data.profiles[0].id;
  store.save(); pushState();
  return { added, total: profiles.length };
}

async function refreshSub(id) {
  const sub = store.data.subscriptions.find((s) => s.id === id);
  if (!sub) throw new Error('Subscription not found');
  const { profiles, info } = await Sub.fetchSubscription(sub.url, { happ: S().happCompat });
  const { ids } = upsert(profiles, id);
  store.data.profiles = store.data.profiles.filter((p) => p.subscriptionId !== id || ids.has(p.id));
  if (!store.data.profiles.some((p) => p.id === store.data.selected)) store.data.selected = store.data.profiles[0] ? store.data.profiles[0].id : null;
  Object.assign(sub, { info, title: info.title || sub.title || new URL(sub.url).hostname, updatedAt: Date.now(), error: '' });
  store.save(); pushState();
}
async function addSub(url) {
  let u; try { u = new URL(url); } catch { throw new Error('That is not a valid URL'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) subscriptions are supported');
  let sub = store.data.subscriptions.find((s) => s.url === u.href);
  if (!sub) { sub = { id: crypto.randomBytes(6).toString('hex'), url: u.href, title: u.hostname, info: {}, updatedAt: 0, error: '' }; store.data.subscriptions.push(sub); }
  try { await refreshSub(sub.id); }
  catch (e) { if (!sub.updatedAt) store.data.subscriptions = store.data.subscriptions.filter((s) => s !== sub); store.save(); pushState(); throw e; }
  return sub.id;
}
async function autoUpdateSubs(force) {
  if (!S().autoUpdateSubs && !force) return;
  for (const sub of store.data.subscriptions) {
    const every = ((sub.info && sub.info.updateIntervalHours) || 24) * 3600e3;
    if (force || Date.now() - sub.updatedAt > every) await refreshSub(sub.id).catch((e) => { sub.error = String(e.message); store.save(); pushState(); });
  }
}

// ---- latency ---------------------------------------------------------------------------------
async function pool(items, n, fn) { const q = [...items]; await Promise.all(Array.from({ length: n }, async () => { for (let x; (x = q.shift());) await fn(x); })); }
async function ping(ids, kind) {
  const targets = store.data.profiles.filter((p) => !ids || ids.includes(p.id));
  await pool(targets, kind === 'real' ? 4 : 16, async (p) => {
    p.ping = kind === 'real' ? await xray.realDelay(p, S().testUrl) : await xray.tcpPing(p.server, p.port);
    send('ping', { id: p.id, ping: p.ping });
  });
  store.save();
}

// ---- window / tray ---------------------------------------------------------------------------
function createWindow(hidden) {
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1120, height: 720, minWidth: 900, minHeight: 600, show: false, icon: ICON,
    backgroundColor: dark ? '#141218' : '#FEF7FF',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    titleBarOverlay: process.platform === 'win32' ? { color: '#00000000', symbolColor: dark ? '#E6E0E9' : '#1D1B20', height: 40 } : false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!hidden) win.show(); });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.once('did-finish-load', () => { if (pendingLink) { handleDeepLink(pendingLink); pendingLink = null; } });
  win.on('close', (e) => { if (!quitting && S().closeToTray) { e.preventDefault(); win.hide(); } });
}
function showWindow() { if (!win) return createWindow(false); if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function updateTray() {
  if (!tray) return;
  const up = status.state === 'up';
  const p = sel();
  tray.setToolTip(`Chumpy — ${up ? 'connected' : status.state === 'down' ? 'not connected' : status.state}${p ? ' · ' + (p.remarks || p.server) : ''}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: up ? 'Disconnect' : 'Connect', click: toggle, enabled: status.state === 'up' || status.state === 'down' },
    { label: p ? (p.remarks || p.server) : 'No server selected', enabled: false },
    { type: 'separator' },
    { label: 'Open Chumpy', click: showWindow },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

// ---- IPC -------------------------------------------------------------------------------------
const handle = (name, fn) => ipcMain.handle(name, async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });

handle('state', () => snapshot());
handle('connect', connect);
handle('disconnect', disconnect);
handle('select', async (id) => { store.data.selected = id; store.save(); updateTray(); if (status.state === 'up') await reconnect(); pushState(); });
handle('import', (text) => importText(text));
handle('importClipboard', () => importText(clipboard.readText()));
handle('addSub', (url) => addSub(url));
handle('refreshSub', (id) => refreshSub(id));
handle('refreshAll', () => autoUpdateSubs(true));
handle('removeSub', (id) => { store.data.subscriptions = store.data.subscriptions.filter((s) => s.id !== id); store.data.profiles = store.data.profiles.filter((p) => p.subscriptionId !== id); if (!sel()) store.data.selected = store.data.profiles[0] ? store.data.profiles[0].id : null; store.save(); pushState(); });
handle('removeProfile', (id) => { store.data.profiles = store.data.profiles.filter((p) => p.id !== id); if (!sel()) store.data.selected = store.data.profiles[0] ? store.data.profiles[0].id : null; store.save(); pushState(); });
handle('ping', (ids, kind) => ping(ids, kind));
handle('copyLink', (id) => { const p = store.data.profiles.find((x) => x.id === id); if (!p || !p.sourceLink) throw new Error('This server has no share link'); clipboard.writeText(p.sourceLink); });
handle('openExternal', (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); });
handle('readClipboard', () => clipboard.readText());
handle('setCustom', (c) => { store.data.custom = c; store.save(); if (status.state === 'up') return reconnect(); });
handle('setSettings', async (patch) => {
  const before = { ...S() };
  Object.assign(store.settings, patch); store.save();
  if (patch.autoStart !== undefined) app.setLoginItemSettings({ openAtLogin: !!patch.autoStart, args: ['--hidden'] });
  if (patch.hotkey !== undefined) registerHotkey();
  if (patch.theme !== undefined) nativeTheme.themeSource = patch.theme === 'system' ? 'system' : patch.theme === 'light' ? 'light' : 'dark';
  const needs = ['mode', 'routing', 'socksPort', 'httpPort', 'apiPort', 'allowLan', 'dns', 'bypassLan', 'blockTorrent', 'logLevel'];
  if (status.state === 'up' && needs.some((k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(before[k]))) await reconnect();
  pushState();
});
handle('pickWallpaper', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }], properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const dest = path.join(app.getPath('userData'), 'wallpaper' + path.extname(r.filePaths[0]).toLowerCase());
  fs.copyFileSync(r.filePaths[0], dest);
  store.settings.wallpaper = 'image'; store.settings.wallpaperImage = 'file://' + dest.replace(/\\/g, '/') + '?v=' + Date.now();
  store.save(); pushState();
});
handle('exportBackup', async () => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'chumpy-backup.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return false; fs.writeFileSync(r.filePath, JSON.stringify(store.data, null, 2)); return true;
});
handle('importBackup', async () => {
  const r = await dialog.showOpenDialog(win, { filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
  if (r.canceled) return false;
  const d = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
  if (!Array.isArray(d.profiles)) throw new Error('Not a Chumpy backup');
  Object.assign(store.data, d); store.data.settings = { ...store.settings, ...d.settings }; store.save(); pushState(); return true;
});
handle('isAdmin', () => Tun.isAdmin());
handle('importFile', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
  if (r.canceled) return null; return importText(fs.readFileSync(r.filePaths[0], 'utf8'));
});

function registerHotkey() {
  globalShortcut.unregisterAll();
  const k = S().hotkey; if (!k) return;
  try { globalShortcut.register(k, toggle); } catch { /* invalid accelerator */ }
}

// ---- lifecycle -------------------------------------------------------------------------------
app.whenReady().then(async () => {
  const userData = app.getPath('userData');
  store = new Store(userData);
  // A user-supplied core next to the app data wins over the bundled one.
  const own = path.join(userData, 'core');
  xray = new XrayManager({ coreDir: fs.existsSync(path.join(own, process.platform === 'win32' ? 'xray.exe' : 'xray')) ? own : res('core'), geoDir: isDev ? res() : res('geo'), workDir: path.join(userData, 'run') });
  xray.on('log', (l) => send('log', { t: Date.now(), line: l }));
  xray.on('crashed', async (code, tail) => { await Tun.down().catch(() => {}); await SysProxy.clear().catch(() => {}); setStatus('down', `The core stopped unexpectedly (code ${code}).\n${tail}`); });

  nativeTheme.themeSource = S().theme === 'system' ? 'system' : S().theme === 'light' ? 'light' : 'dark';
  if (fs.existsSync(ICON)) { tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 })); tray.on('click', showWindow); updateTray(); }
  createWindow(process.argv.includes('--hidden') || S().startMinimized);
  registerHotkey();
  if (S().autoConnect && sel()) connect().catch(() => {});
  autoUpdateSubs(false);
  setInterval(() => autoUpdateSubs(false), 30 * 60e3);
});

app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true; e.preventDefault();
  Promise.race([teardown(), new Promise((r) => setTimeout(r, 4000))]).finally(() => { store.flush(); app.exit(0); });
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* tray keeps the app alive */ });
