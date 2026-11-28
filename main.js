'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, dialog, clipboard, globalShortcut, nativeImage, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const Links = require('./src/core/links');
const Sub = require('./src/core/subscription');
const X = require('./src/core/xrayConfig');
const SysProxy = require('./src/core/sysproxy');
const Tun = require('./src/core/tun');
const WinAdmin = require('./src/core/winadmin');
const Updater = require('./src/core/updater');
const Auto = require('./src/core/autoSelect');
const { probe } = require('./src/core/socksProbe');
const { Store } = require('./src/core/store');
const { XrayManager } = require('./src/core/xrayManager');

const isDev = !app.isPackaged;
const res = (...p) => path.join(isDev ? path.join(__dirname, 'resources') : process.resourcesPath, ...p);
// Icons live in src/assets so they are inside the packaged app (resources/ is not) — without them the tray icon is never created.
const ICON = path.join(__dirname, 'src', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const TRAY_ICON = path.join(__dirname, 'src', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

// Settings are needed before `ready`: low-power mode turns the GPU process off at startup.
const store = new Store(app.getPath('userData'));
const gpuOffAtStart = !!store.settings.eco;
if (gpuOffAtStart) app.disableHardwareAcceleration();

let win = null, tray = null, xray, quitting = false;
let status = { state: 'down', error: '', since: 0 }; // down | connecting | up | disconnecting
let lastSample = null, busy = Promise.resolve();
let adminNow = false, pendingUpdate = null, pingCancel = false, pingRunning = false;
const S = () => store.settings;

// ---- single instance + chumpy:// deep links ------------------------------------------------
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient('chumpy', process.execPath, [path.resolve(process.argv[1])]);
else app.setAsDefaultProtocolClient('chumpy');
const deepLinkFrom = (argv) => argv.find((a) => /^chumpy:\/\//i.test(a));
let pendingLink = deepLinkFrom(process.argv);
app.on('second-instance', (_e, argv) => { showWindow(); const l = deepLinkFrom(argv); if (l) handleDeepLink(l); });
app.on('open-url', (e, url) => { e.preventDefault(); if (win) handleDeepLink(url); else pendingLink = url; });
function handleDeepLink(link) { const url = Sub.fromDeepLink(link); if (url) send('deeplink', url); }

// ---- helpers --------------------------------------------------------------------------------
const send = (ch, payload) => { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); };
const serial = (fn) => { const r = busy.then(fn, fn); busy = r.catch(() => {}); return r; };
const sel = () => store.data.profiles.find((p) => p.id === store.data.selected) || null;
const pool = () => store.data.profiles.filter((p) => !p.autoExcluded);
const visible = () => !!(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
const firstId = () => (store.data.profiles[0] ? store.data.profiles[0].id : null);

function snapshot() {
  return {
    profiles: store.data.profiles, subscriptions: store.data.subscriptions, selected: store.data.selected,
    settings: store.settings, custom: store.data.custom, traffic: store.data.traffic, status,
    env: { platform: process.platform, version: app.getVersion(), hasCore: xray.hasCore(), tunSupported: Tun.supported(), isAdmin: adminNow, systemDark: nativeTheme.shouldUseDarkColors, restartForEco: (!!S().eco) !== gpuOffAtStart },
  };
}
const pushState = () => send('state', snapshot());
function setStatus(state, error = '') { status = { state, error, since: Date.now() }; updateTray(); send('status', status); }

// ---- connection -----------------------------------------------------------------------------
async function autoPick(opts = {}) {
  const cands = pool();
  if (!cands.length) throw new Error('NO_POOL');
  const best = await Auto.pickBest(cands, xray, { testUrl: S().testUrl, skipId: opts.skipId, onProgress: (done, total) => send('autoProgress', { done, total }) });
  send('autoProgress', null);
  if (!best) throw new Error('NO_ALIVE');
  store.data.selected = best.profile.id; store.save();
  return best;
}

async function doConnect() {
  const s = S(), tun = s.mode === 'tun';
  if (tun && !adminNow) { setStatus('down', 'NEED_ADMIN'); throw new Error('NEED_ADMIN'); } // checked first: no cryptic mutex errors from the core
  setStatus('connecting');
  try {
    if (s.autoSelect && pool().length) await autoPick();
    const p = sel();
    if (!p) throw new Error('Pick a server first');
    let opts = { mode: s.routing, tun, socksPort: s.socksPort, httpPort: s.httpPort, apiPort: s.apiPort, allowLan: s.allowLan,
      custom: store.data.custom, dns: s.dns, bypassLan: s.bypassLan, blockTorrent: s.blockTorrent, logLevel: s.eco ? 'error' : s.logLevel };
    if (tun) opts = { ...opts, bindInterface: (await Tun.defaultRoute()).alias, tunName: 'chumpy0' };
    xray.eco = !!s.eco;
    await xray.start(X.buildFull(p, opts), s.socksPort);
    if (tun) await Tun.up({ tunName: 'chumpy0', serverHost: p.server, dnsServers: s.dns });
    else if (s.mode === 'proxy') await SysProxy.set(s.httpPort, s.socksPort);
    lastSample = null; health.fails = 0;
    setStatus('up'); pushState(); scheduleStats();
  } catch (e) {
    await teardown();
    setStatus('down', String(e.message || e));
    throw e;
  }
}
async function teardown() { await Tun.down().catch(() => {}); await SysProxy.clear().catch(() => {}); await xray.stop(); }
const connect = () => serial(async () => { if (status.state !== 'up') await doConnect(); });
const disconnect = () => serial(async () => { if (status.state === 'down') return; setStatus('disconnecting'); await teardown(); setStatus('down'); });
const toggle = () => (status.state === 'up' ? disconnect() : connect()).catch(() => {});
const reconnect = () => serial(async () => { if (status.state === 'up') { setStatus('disconnecting'); await teardown(); await doConnect(); } });

// ---- stats: adaptive polling (each poll spawns the core's CLI, so don't do it when nobody looks) -------
let statsTimer = null;
function scheduleStats() {
  clearTimeout(statsTimer);
  const eco = !!S().eco;
  const delay = visible() ? (eco ? 3000 : 1000) : (eco ? 60000 : 30000);
  statsTimer = setTimeout(async () => { await pollStats(); scheduleStats(); }, delay);
}
async function pollStats() {
  if (status.state !== 'up') return;
  const t = await xray.stats(S().apiPort);
  if (!t) return;
  const now = Date.now();
  if (lastSample) {
    const dt = (now - lastSample.t) / 1000 || 1, d = (k) => Math.max(0, t[k] - lastSample.v[k]);
    store.addTraffic(d('proxyUp') + d('directUp'), d('proxyDown') + d('directDown'));
    send('speed', { up: d('proxyUp') / dt, down: d('proxyDown') / dt, directUp: d('directUp') / dt, directDown: d('directDown') / dt, at: now });
  }
  lastSample = { t: now, v: t };
}

// ---- auto mode: health check, failover, periodic re-pick ------------------------------------------
const health = { fails: 0, lastPick: Date.now() };
setInterval(async () => {
  const s = S();
  if (!s.autoSelect || status.state !== 'up' || busyPick) return;
  const r = await probe(s.testUrl, s.socksPort, 6000);
  const ok = r.ok && r.status < 500;
  health.fails = ok ? 0 : health.fails + 1;
  if (!ok && s.autoFailover && health.fails >= 2) return switchServer('failover', sel());
  const every = (s.autoInterval || 0) * (s.eco ? 3 : 1) * 60000;
  if (ok && every && Date.now() - health.lastPick > every) switchServer('better', sel(), r.ttfbMs);
}, 30000);

let busyPick = false;
async function switchServer(reason, current, currentMs = -1) {
  if (busyPick || pool().length < 2) { health.lastPick = Date.now(); return; }
  busyPick = true;
  try {
    const best = await Auto.pickBest(pool(), xray, { testUrl: S().testUrl, skipId: current && current.id });
    health.lastPick = Date.now(); health.fails = 0;
    if (!best || best.profile.id === (current && current.id)) return;
    if (reason === 'better' && !Auto.worthSwitching(currentMs, best.ms)) return;
    store.data.selected = best.profile.id; store.save();
    send('autoSwitched', { reason, to: best.profile.remarks || best.profile.server, ms: best.ms, from: current ? (current.remarks || current.server) : '' });
    await reconnect(); pushState();
  } catch { /* try again on the next tick */ } finally { busyPick = false; }
}

// ---- import / subscriptions ------------------------------------------------------------------
function upsert(drafts, subscriptionId) {
  let added = 0; const ids = new Set();
  for (const d of drafts) {
    const id = (subscriptionId ? subscriptionId + ':' : '') + Links.stableId(d);
    ids.add(id);
    const i = store.data.profiles.findIndex((p) => p.id === id);
    if (i >= 0) { const o = store.data.profiles[i]; store.data.profiles[i] = { ...d, id, subscriptionId, ping: o.ping, autoExcluded: o.autoExcluded }; }
    else { store.data.profiles.push({ ...d, id, subscriptionId, ping: null }); added++; }
  }
  return { added, ids };
}
function importText(text) {
  const { profiles } = Sub.parseBody(text);
  if (!profiles.length) return { added: 0, total: 0 };
  const { added } = upsert(profiles, null);
  if (!store.data.selected) store.data.selected = firstId();
  store.save(); pushState();
  return { added, total: profiles.length };
}
async function refreshSub(id) {
  const sub = store.data.subscriptions.find((s) => s.id === id);
  if (!sub) throw new Error('Subscription not found');
  const { profiles, info } = await Sub.fetchSubscription(sub.url, { happ: S().happCompat });
  const { ids } = upsert(profiles, id);
  store.data.profiles = store.data.profiles.filter((p) => p.subscriptionId !== id || ids.has(p.id));
  if (!sel()) store.data.selected = firstId();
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

// ---- latency: batched, cancellable, light on the UI thread -------------------------------------------
async function runPool(items, n, fn) { const q = [...items]; await Promise.all(Array.from({ length: n }, async () => { for (let x; !pingCancel && (x = q.shift());) await fn(x); })); }
async function ping(ids, kind) {
  if (pingRunning) throw new Error('A test is already running');
  pingRunning = true; pingCancel = false;
  const targets = store.data.profiles.filter((p) => !ids || ids.includes(p.id));
  let done = 0, batch = [];
  const flush = () => { if (batch.length) { send('pingBatch', batch); batch = []; } send('pingProgress', { done, total: targets.length }); };
  const timer = setInterval(flush, 200);
  try {
    await runPool(targets, kind === 'real' ? 3 : 24, async (p) => {
      p.ping = kind === 'real' ? await xray.realDelay(p, S().testUrl) : await xray.tcpPing(p.server, p.port);
      done++; batch.push([p.id, p.ping]);
    });
  } finally { clearInterval(timer); flush(); send('pingProgress', null); pingRunning = false; store.save(); }
}

// ---- tests of popular services through the running tunnel ---------------------------------------------
async function testService(url) {
  if (status.state !== 'up') throw new Error('NOT_CONNECTED');
  const r = await probe(url, S().socksPort, 9000);
  return { ok: r.ok, status: r.status, connectMs: r.connectMs, tlsMs: r.tlsMs, ttfbMs: r.ttfbMs, error: r.error };
}

// ---- updates ---------------------------------------------------------------------------------------
async function checkUpdate(manual) {
  try {
    const info = await Updater.check(app.getVersion(), { platform: process.platform, arch: process.arch, portable: !!process.env.PORTABLE_EXECUTABLE_FILE });
    if (info && (manual || info.version !== S().skippedVersion)) { pendingUpdate = info; send('update', info); }
    return info;
  } catch (e) { if (manual) throw e; return null; }
}
async function installUpdate() {
  const u = pendingUpdate;
  if (!u) throw new Error('No update');
  if (!u.asset) { shell.openExternal(u.page); return { opened: 'page' }; }
  const dir = path.join(os.tmpdir(), 'chumpy-update'); fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(u.asset.name));
  await Updater.download(u.asset.url, dest, (f) => send('updateProgress', f));
  send('updateProgress', 1);
  if (process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE) {
    require('child_process').spawn(dest, [], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => app.quit(), 400); return { opened: 'installer' };
  }
  if (process.platform === 'darwin') { await shell.openPath(dest); return { opened: 'dmg' }; }
  shell.showItemInFolder(dest); return { opened: 'folder' };
}

// ---- window / tray ---------------------------------------------------------------------------
function createWindow(hidden) {
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1120, height: 720, minWidth: 900, minHeight: 600, show: false, icon: ICON,
    backgroundColor: dark ? '#141218' : '#FEF7FF',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    titleBarOverlay: process.platform === 'win32' ? { color: '#00000000', symbolColor: dark ? '#E6E0E9' : '#1D1B20', height: 40 } : false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!hidden) win.show(); scheduleStats(); });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.once('did-finish-load', () => {
    if (pendingLink) { handleDeepLink(pendingLink); pendingLink = null; }
    if (pendingUpdate && pendingUpdate.version !== S().skippedVersion) send('update', pendingUpdate);
  });
  win.on('close', (e) => {
    if (quitting) return;
    if (!S().closeToTray) return;
    e.preventDefault();
    if (!tray) { win.minimize(); return; }            // no tray icon → never hide the only way back in
    if (S().eco) { win.destroy(); return; }           // low-power: free the whole renderer process (~100+ MB)
    win.hide();
  });
  win.on('hide', scheduleStats); win.on('show', scheduleStats); win.on('minimize', scheduleStats); win.on('restore', scheduleStats);
  win.on('closed', () => { win = null; scheduleStats(); });
}
function showWindow() { if (!win || win.isDestroyed()) return createWindow(false); if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function createTray() {
  try {
    const img = nativeImage.createFromPath(TRAY_ICON);
    if (img.isEmpty()) throw new Error('tray icon missing: ' + TRAY_ICON);
    tray = new Tray(process.platform === 'win32' ? img : img.resize({ width: 18, height: 18 }));
    tray.on('click', showWindow); tray.on('double-click', showWindow);
    updateTray();
  } catch (e) { console.error(e.message); tray = null; }
}
function updateTray() {
  if (!tray) return;
  const up = status.state === 'up', p = sel();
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
const dropSelected = () => { if (!sel()) store.data.selected = firstId(); };

handle('state', () => snapshot());
handle('connect', connect);
handle('disconnect', disconnect);
handle('select', async (id) => { store.data.selected = id; store.save(); updateTray(); if (status.state === 'up') await reconnect(); pushState(); });
handle('import', (text) => importText(text));
handle('importClipboard', () => importText(clipboard.readText()));
handle('addSub', (url) => addSub(url));
handle('refreshSub', (id) => refreshSub(id));
handle('refreshAll', () => autoUpdateSubs(true));
handle('removeSub', (id) => { store.data.subscriptions = store.data.subscriptions.filter((s) => s.id !== id); store.data.profiles = store.data.profiles.filter((p) => p.subscriptionId !== id); dropSelected(); store.save(); pushState(); });
handle('removeProfile', (id) => { store.data.profiles = store.data.profiles.filter((p) => p.id !== id); dropSelected(); store.save(); pushState(); });
handle('ping', (ids, kind) => ping(ids, kind));
handle('cancelPing', () => { pingCancel = true; });
handle('setExcluded', (ids, excluded) => { const set = new Set(ids); for (const p of store.data.profiles) if (set.has(p.id)) p.autoExcluded = !!excluded; store.save(); pushState(); });
handle('autoPickNow', async () => { const best = await autoPick(); if (status.state === 'up') await reconnect(); pushState(); return { name: best.profile.remarks || best.profile.server, ms: best.ms }; });
handle('testService', (url) => testService(url));
handle('copyLink', (id) => { const p = store.data.profiles.find((x) => x.id === id); if (!p || !p.sourceLink) throw new Error('This server has no share link'); clipboard.writeText(p.sourceLink); });
handle('openExternal', (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); });
handle('readClipboard', () => clipboard.readText());
handle('setCustom', (c) => { store.data.custom = c; store.save(); if (status.state === 'up') return reconnect(); });
handle('setSettings', async (patch) => {
  const before = { ...S() };
  Object.assign(store.settings, patch); store.save();
  let note = null;
  if (patch.autoStart !== undefined) note = await WinAdmin.setAutostart(app, !!patch.autoStart);
  if (patch.hotkey !== undefined) registerHotkey();
  if (patch.theme !== undefined) nativeTheme.themeSource = patch.theme === 'system' ? 'system' : patch.theme === 'light' ? 'light' : 'dark';
  if (patch.eco !== undefined) { xray.eco = !!patch.eco; scheduleStats(); }
  const needs = ['mode', 'routing', 'socksPort', 'httpPort', 'apiPort', 'allowLan', 'dns', 'bypassLan', 'blockTorrent', 'logLevel', 'eco'];
  if (status.state === 'up' && needs.some((k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(before[k]))) await reconnect();
  pushState();
  return { autostart: note };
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
handle('importFile', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
  if (r.canceled) return null; return importText(fs.readFileSync(r.filePaths[0], 'utf8'));
});
handle('isAdmin', () => adminNow);
handle('relaunchAdmin', async () => { await disconnect().catch(() => {}); WinAdmin.relaunchElevated(app, S().autoConnect ? [] : ['--reconnect-if-tun']); quitting = true; store.flush(); setTimeout(() => app.exit(0), 200); });
handle('createShortcut', () => WinAdmin.createAdminShortcuts(app, shell));
handle('restart', async () => { const wasUp = status.state === 'up'; await disconnect().catch(() => {}); store.flush(); app.relaunch({ args: process.argv.slice(1).filter((a) => !a.startsWith('--reconnect')).concat(wasUp ? ['--reconnect'] : []) }); quitting = true; app.exit(0); });
handle('checkUpdate', async () => { const u = await checkUpdate(true); return u ? { version: u.version } : null; });
handle('installUpdate', () => installUpdate());
handle('skipVersion', (v) => { store.settings.skippedVersion = v; store.save(); pendingUpdate = null; });

function registerHotkey() {
  globalShortcut.unregisterAll();
  const k = S().hotkey; if (!k) return;
  try { globalShortcut.register(k, toggle); } catch { /* invalid accelerator */ }
}

// ---- lifecycle -------------------------------------------------------------------------------
app.whenReady().then(async () => {
  const userData = app.getPath('userData');
  const own = path.join(userData, 'core'); // a user-supplied core wins over the bundled one
  xray = new XrayManager({ coreDir: fs.existsSync(path.join(own, process.platform === 'win32' ? 'xray.exe' : 'xray')) ? own : res('core'), geoDir: isDev ? res() : res('geo'), workDir: path.join(userData, 'run') });
  xray.eco = !!S().eco;
  xray.on('log', (l) => send('log', { t: Date.now(), line: l }));
  xray.on('crashed', async (code, tail) => { await Tun.down().catch(() => {}); await SysProxy.clear().catch(() => {}); setStatus('down', `The core stopped unexpectedly (code ${code}).\n${tail}`); });

  adminNow = await WinAdmin.isAdmin();
  nativeTheme.themeSource = S().theme === 'system' ? 'system' : S().theme === 'light' ? 'light' : 'dark';
  createTray();
  createWindow(process.argv.includes('--hidden') || S().startMinimized);
  registerHotkey();
  const wantReconnect = process.argv.includes('--reconnect') || (process.argv.includes('--reconnect-if-tun') && S().mode === 'tun');
  if ((S().autoConnect || wantReconnect) && (sel() || (S().autoSelect && pool().length))) connect().catch(() => {});
  autoUpdateSubs(false);
  setInterval(() => autoUpdateSubs(false), (S().eco ? 6 : 0.5) * 3600e3);
  if (S().autoCheckUpdates) setTimeout(() => checkUpdate(false), 10000); // in the background, never blocks startup
});

app.on('before-quit', (e) => {
  if (app._chumpyQuitting) return;
  app._chumpyQuitting = true; quitting = true; e.preventDefault();
  Promise.race([teardown(), new Promise((r) => setTimeout(r, 4000))]).finally(() => { store.flush(); app.exit(0); });
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* the tray keeps the app alive */ });
