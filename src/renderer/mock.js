// Dev-only stand-in for the Electron preload bridge, so the UI can be opened in a plain browser.
if (!window.chumpy) {
  const flags = ['🇳🇱', '🇩🇪', '🇫🇮', '🇸🇪', '🇺🇸', '🇯🇵', '🇨🇭', '🇰🇿'];
  const names = ['Amsterdam', 'Frankfurt', 'Helsinki', 'Stockholm', 'New York', 'Tokyo', 'Zurich', 'Almaty'];
  const mk = (i, sub) => ({ id: (sub ? 'sub1:' : '') + 'p' + i, subscriptionId: sub ? 'sub1' : null, type: ['vless', 'vless', 'trojan', 'vmess', 'vless', 'shadowsocks', 'hysteria2', 'vless'][i], remarks: `${flags[i]} ${names[i]}`, server: `${names[i].toLowerCase().replace(' ', '')}.example.net`, port: 443, network: ['tcp', 'xhttp', 'ws', 'grpc', 'tcp', 'tcp', 'hysteria', 'tcp'][i], security: i % 2 ? 'tls' : 'reality', ping: [38, 52, 61, 74, 118, 210, -1, null][i], sourceLink: 'vless://x@x:443' });
  let state = {
    profiles: [0, 1, 2, 3, 4, 5, 6].map((i) => mk(i, true)).concat([mk(7, false)]),
    subscriptions: [{ id: 'sub1', url: 'https://sub.example.com/token', title: 'Example VPN', updatedAt: Date.now() - 36e5, error: '', info: { upload: 3e9, download: 41e9, total: 100e9, expire: Date.now() + 19 * 864e5, announce: 'Продление и тарифы — в личном кабинете.', support: 'https://t.me/example', webPage: 'https://example.com', logo: '' } }],
    selected: 'sub1:p0', memory: { at: Date.now() - 3 * 36e5, count: 10, top: ['🇳🇱 Amsterdam', '🇩🇪 Frankfurt', '🇫🇮 Helsinki'], stale: false }, custom: { direct: ['example.org'], proxy: [], block: [], apps: [] }, traffic: {},
    settings: null, status: { state: 'down', error: '', since: 0 }, env: { platform: 'win32', version: '0.2.1', isAdmin: false, processRules: false, restartForEco: false, hasCore: true, tunSupported: true, systemDark: matchMedia('(prefers-color-scheme: dark)').matches },
  };
  for (let i = 0; i < 14; i++) state.traffic[new Date(Date.now() - i * 864e5).toISOString().slice(0, 10)] = { up: Math.random() * 2e9, down: Math.random() * 9e9 };
  const subs = { state: [], status: [], speed: [], log: [], pingBatch: [], pingProgress: [], deeplink: [], autoProgress: [], autoSwitched: [], update: [], updateProgress: [] };
  const emit = (k, p) => subs[k].forEach((f) => f(p));
  const on = (k) => (cb) => { subs[k].push(cb); return () => {}; };
  let timer;
  const setStatus = (s) => { state.status = { state: s, error: '', since: Date.now() }; emit('status', state.status); };
  const ok = (v) => Promise.resolve(v);
  window.__mockState = () => state;
  window.chumpy = {
    state: () => ok(state), connect: () => { setStatus('connecting'); return new Promise((r) => setTimeout(() => { setStatus('up'); let d = 0; timer = setInterval(() => { d += 1; emit('speed', { up: 1e5 + Math.random() * 6e5, down: 1e6 + Math.random() * 9e6 * (1 + Math.sin(d / 5)), directUp: 0, directDown: 0 }); }, 1000); emit('log', { t: Date.now(), line: '[Info] [1] app/proxyman/inbound: started' }); r(); }, 900)); },
    disconnect: () => { clearInterval(timer); setStatus('down'); return ok(); },
    select: (id) => { state.selected = id; emit('state', state); return ok(); },
    import: () => ok({ added: 1 }), importClipboard: () => ok({ added: 0 }), importFile: () => ok(null), addSub: () => ok(), refreshSub: () => ok(), refreshAll: () => ok(), removeSub: () => ok(), removeProfile: () => ok(),
    ping: async () => { for (let i = 0; i < state.profiles.length; i += 3) { await new Promise((r) => setTimeout(r, 120)); const batch = state.profiles.slice(i, i + 3).map((p) => { p.ping = Math.random() < .12 ? -1 : Math.round(25 + Math.random() * 300); return [p.id, p.ping]; }); emit('pingBatch', batch); emit('pingProgress', { done: Math.min(i + 3, state.profiles.length), total: state.profiles.length }); } emit('pingProgress', null); },
    cancelPing: () => ok(), setExcluded: (ids, v) => { state.profiles.forEach((p) => { if (ids.includes(p.id)) p.autoExcluded = v; }); emit('state', state); return ok(); },
    autoPickNow: (f) => ok({ name: 'Amsterdam', ms: 214, ok: 6, total: 6, source: f ? 'scan' : 'memory', rank: 1 }), autoForget: () => { state.memory = null; emit('state', state); return ok(); }, testService: (url) => new Promise((r) => setTimeout(() => { const x = Math.random(); r(x < .12 ? { ok: false, error: 'timeout' } : { ok: true, status: 200, connectMs: 90 + Math.round(Math.random() * 300), tlsMs: 60 + Math.round(Math.random() * 250), ttfbMs: 150 + Math.round(Math.random() * 1400) }); }, 250 + Math.random() * 900)),
    relaunchAdmin: () => ok(), createShortcut: () => ok(), restart: () => ok(), checkUpdate: () => { emit('update', { version: '0.3.0', notes: '• Новый режим…\n• Исправления', page: 'https://github.com/Samoilik7/Chumpy-Desktop/releases', asset: { name: 'Chumpy-Setup-0.3.0.exe' } }); return ok({ version: '0.3.0' }); }, installUpdate: () => new Promise((r) => { let f = 0; const t = setInterval(() => { f += .2; emit('updateProgress', Math.min(1, f)); if (f >= 1) { clearInterval(t); r({ opened: 'installer' }); } }, 200); }), skipVersion: () => ok(),
    copyLink: () => ok(), openExternal: () => ok(), readClipboard: () => ok(''), setCustom: (c) => { state.custom = c; return ok(); },
    setSettings: (p) => { Object.assign(state.settings, p); emit('state', state); return ok(); }, pickWallpaper: () => ok(), exportBackup: () => ok(), importBackup: () => ok(), isAdmin: () => ok(true),
    onState: on('state'), onStatus: on('status'), onSpeed: on('speed'), onLog: on('log'), onPingBatch: on('pingBatch'), onPingProgress: on('pingProgress'), onDeepLink: on('deeplink'), onAutoProgress: on('autoProgress'), onAutoSwitched: on('autoSwitched'), onUpdate: on('update'), onUpdateProgress: on('updateProgress'),
  };
  state.settings = { theme: 'system', accent: 'sky', customColor: '#6FACED', wallpaper: 'aurora', wallpaperImage: '', wallpaperDim: .35, wallpaperBlur: 24, font: 'Inter', language: 'auto', compact: false, maskAddresses: false, reduceMotion: false, mode: 'proxy', routing: 'global', socksPort: 10808, httpPort: 10809, apiPort: 10813, allowLan: false, dns: ['1.1.1.1', '8.8.8.8'], bypassLan: true, blockTorrent: false, testUrl: 'https://www.gstatic.com/generate_204', logLevel: 'warning', happCompat: false, autoUpdateSubs: true, autoSelect: false, autoTop: 10, autoServices: ['https://www.youtube.com/generate_204', 'https://web.telegram.org/', 'https://chatgpt.com/'], autoInterval: 10, autoFailover: true, eco: false, autoCheckUpdates: true, skippedVersion: '', sortKey: 'default', sortDir: 'asc', customTests: [], autoStart: false, startMinimized: false, autoConnect: false, closeToTray: true, hotkey: 'CommandOrControl+Shift+C' };
}
