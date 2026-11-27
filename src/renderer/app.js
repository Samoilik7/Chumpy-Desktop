'use strict';
const api = window.chumpy;
const NS = 'http://www.w3.org/2000/svg';
const $ = (s, r = document) => r.querySelector(s);

// ---- tiny DOM helper: everything from subscriptions goes through textContent, never innerHTML ----
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(9)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}
function icon(name, size = 24) {
  const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('width', size); svg.setAttribute('height', size);
  const u = document.createElementNS(NS, 'use'); u.setAttribute('href', '#i-' + name); svg.append(u); return svg;
}

// ---- state -------------------------------------------------------------------------------------
let S = null;                    // snapshot from main
let page = 'home';
let speed = { up: 0, down: 0 };
const history = [];              // [{up, down}] last 120 s
let session = { up: 0, down: 0 };
let pinging = new Set();
let serverFilter = '', sortByPing = false;
const openGroups = new Set(['manual']);
let groupsSeeded = false;
let logs = [], logFilter = 'all';

const NAV = [['home', 'home', 'nav_home'], ['servers', 'servers', 'nav_servers'], ['stats', 'stats', 'nav_stats'], ['routing', 'explore', 'nav_routing'], ['logs', 'database', 'nav_logs'], ['settings', 'settings', 'nav_settings']];
const ACCENTS = { red: 25, orange: 55, yellow: 95, green: 145, sky: 250, blue: 265, indigo: 282, violet: 305 };
const REGIONS = ['global', 'ru', 'cn', 'ir', 'af', 'id', 'tr', 'br'];

// ---- helpers -----------------------------------------------------------------------------------
const FLAG_RE = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const flagOf = (s) => (FLAG_RE.exec(s || '') || [''])[0];
const cleanName = (p) => (p.remarks || '').replace(FLAG_RE, '').trim() || p.server;
function fmtBytes(n, d = 1) { if (!n) return '0 B'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; const i = Math.min(4, Math.floor(Math.log(n) / Math.log(1024))); return (n / 1024 ** i).toFixed(i ? d : 0) + ' ' + u[i]; }
function fmtRate(n) { const u = ['B/s', 'KB/s', 'MB/s', 'GB/s']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return [n >= 100 || !i ? n.toFixed(0) : n.toFixed(1), u[i]]; }
const fmtDur = (ms) => { const s = Math.floor(ms / 1000); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, '0')).join(':'); };
const fmtAgo = (ts) => { if (!ts) return '—'; const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? '< 1 min' : m < 60 ? m + ' min' : m < 1440 ? Math.round(m / 60) + ' h' : Math.round(m / 1440) + ' d'; };
const pingClass = (p) => (p == null ? '' : p < 0 ? 'bad' : p < 120 ? 'good' : p < 300 ? 'mid' : 'bad');
const pingText = (p) => (p == null ? '—' : p < 0 ? '✕' : p + ' ' + t('ms'));
const sel = () => S.profiles.find((p) => p.id === S.selected);
function toast(msg, err) { const el = h('div', { class: 'toast' + (err ? ' err' : '') }, msg); $('#toasts').append(el); setTimeout(() => el.remove(), err ? 6000 : 2800); }
async function run(fn, okMsg) { try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r; } catch (e) { toast(e.message || String(e), true); } }

// ---- theme -------------------------------------------------------------------------------------
function hexToHueChroma(hex) { // sRGB -> OKLab -> hue/chroma
  const n = parseInt(hex.slice(1), 16), c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
  const l = Math.cbrt(.4122214708 * c[0] + .5363325363 * c[1] + .0514459929 * c[2]), m = Math.cbrt(.2119034982 * c[0] + .6806995451 * c[1] + .1073969566 * c[2]), s = Math.cbrt(.0883024619 * c[0] + .2817188376 * c[1] + .6299787005 * c[2]);
  const a = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, b = .0259040371 * l + .7827717662 * m - .808675766 * s;
  return [((Math.atan2(b, a) * 180 / Math.PI) + 360) % 360, Math.hypot(a, b)];
}
let rainbowTimer = null;
function applyTheme() {
  const s = S.settings, root = document.documentElement;
  const dark = s.theme === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : s.theme !== 'light';
  root.dataset.scheme = s.theme === 'amoled' ? 'amoled' : dark ? 'dark' : 'light';
  clearInterval(rainbowTimer); rainbowTimer = null;
  let hue = 250, chroma = .16;
  if (s.accent === 'mono') chroma = .012;
  else if (s.accent === 'custom') { const [hh, cc] = hexToHueChroma(s.customColor || '#6FACED'); hue = hh; chroma = Math.min(.2, Math.max(.05, cc)); }
  else if (s.accent === 'rainbow') { let x = 0; rainbowTimer = setInterval(() => { x = (x + 1) % 360; root.style.setProperty('--h', x); }, 100); }
  else hue = ACCENTS[s.accent] ?? 250;
  if (s.accent !== 'rainbow') root.style.setProperty('--h', hue);
  root.style.setProperty('--c', chroma);
  root.style.setProperty('--font', { Inter: "'Inter'", System: 'system-ui', Segoe: "'Segoe UI'", Serif: 'Georgia', Mono: 'Consolas, monospace' }[s.font] || "'Inter'");
  root.dataset.wall = s.wallpaper === 'aurora' ? 'aurora' : s.wallpaper;
  root.dataset.motion = s.reduceMotion ? 'off' : 'on';
  root.style.setProperty('--wdim', s.wallpaperDim); root.style.setProperty('--wimgblur', s.wallpaperBlur + 'px');
  $('.wall-img').style.backgroundImage = s.wallpaperImage ? `url("${s.wallpaperImage}")` : '';
  document.body.classList.toggle('compact', !!s.compact); document.body.classList.toggle('masked', !!s.maskAddresses);
  document.body.classList.toggle('mac', S.env.platform === 'darwin');
  setLang(s.language);
  document.querySelectorAll('[data-i]').forEach((el) => { el.textContent = t(el.dataset.i); });
}

// ---- shell -------------------------------------------------------------------------------------
function renderRail() {
  const rail = $('#rail'); rail.replaceChildren(...NAV.map(([id, ic, key]) => h('button', { class: 'nav' + (page === id ? ' on' : ''), title: `Alt+${NAV.findIndex((n) => n[0] === id) + 1}`, onclick: () => go(id) },
    h('div', { class: 'pill' }, icon(page === id && id === 'home' ? 'home-fill' : ic)), h('span', null, t(key)))));
}
function go(p) { page = p; renderRail(); render(); $('#view').scrollTop = 0; }
function render() {
  const v = $('#view');
  const fn = { home: pageHome, servers: pageServers, stats: pageStats, routing: pageRouting, logs: pageLogs, settings: pageSettings }[page];
  v.replaceChildren(fn()); afterRender();
}
function afterRender() { if (page === 'home' || page === 'stats') drawCharts(); if (page === 'logs') { const b = $('.logbox'); if (b) b.scrollTop = b.scrollHeight; } }

// ---- reusable controls --------------------------------------------------------------------------
const toggle = (on, cb) => { const el = h('button', { class: 'sw' + (on ? ' on' : ''), role: 'switch', 'aria-checked': !!on, onclick: () => { const v = !el.classList.contains('on'); el.classList.toggle('on', v); cb(v); } }); return el; };
const seg = (opts, cur, cb) => h('div', { class: 'seg' }, opts.map(([v, label, disabled]) => h('button', { class: v === cur ? 'on' : '', disabled, onclick: () => cb(v) }, label)));
const setting = (title, desc, control) => h('div', { class: 'setting' }, h('div', { class: 'grow' }, h('div', { class: 't' }, title), desc && h('div', { class: 'd' }, desc)), control);
const setS = (patch) => run(() => api.setSettings(patch));
const numInput = (key, min = 1024, max = 65535) => h('input', { class: 'num', type: 'number', min, max, value: S.settings[key], onchange: (e) => { const n = Math.min(max, Math.max(min, parseInt(e.target.value, 10) || S.settings[key])); e.target.value = n; setS({ [key]: n }); } });

// ---- HOME --------------------------------------------------------------------------------------
function cookiePath(lobes = 12, amp = .075, R = 45, steps = 360) {
  let d = '';
  for (let i = 0; i <= steps; i++) { const a = (i / steps) * Math.PI * 2, r = R * (1 + amp * Math.cos(lobes * a)); d += (i ? 'L' : 'M') + (50 + r * Math.cos(a)).toFixed(2) + ' ' + (50 + r * Math.sin(a)).toFixed(2); }
  return d + 'Z';
}
function pageHome() {
  const st = S.status.state, p = sel(), busy = st === 'connecting' || st === 'disconnecting';
  const shape = document.createElementNS(NS, 'svg'); shape.setAttribute('viewBox', '0 0 100 100'); shape.setAttribute('class', 'shape');
  const path = document.createElementNS(NS, 'path'); path.setAttribute('d', cookiePath()); shape.append(path);
  const power = h('div', { class: 'power' }, icon('power', 84));
  const orb = h('button', { class: 'orb', 'aria-label': st === 'up' ? t('disconnect') : t('connect'), disabled: busy, onclick: () => (st === 'up' ? api.disconnect() : p ? api.connect() : go('servers')).catch((e) => toast(e.message, true)) }, shape, power);
  const [dv, du] = fmtRate(speed.down), [uv, uu] = fmtRate(speed.up);
  const today = S.traffic[new Date().toISOString().slice(0, 10)] || { up: 0, down: 0 };
  const modeHint = { proxy: t('mode_hint_proxy'), tun: t('mode_hint_tun'), manual: t('mode_hint_manual') }[S.settings.mode];

  return h('div', { class: 'page' },
    !S.env.hasCore && h('div', { class: 'banner err' }, icon('error'), h('div', null, t('no_core'))),
    S.status.error && h('div', { class: 'banner err' }, icon('error'), h('div', null, h('b', null, t('conn_failed')), h('pre', { class: 'sel' }, S.status.error))),
    h('div', { class: 'home-grid' },
      h('div', { class: 'col' },
        h('div', { class: 'hero' },
          h('div', { class: 'orb-wrap ' + (st === 'up' ? 'up' : busy ? 'busy' : '') }, orb),
          h('div', { class: 'state', id: 'state-text' }, t('st_' + st)),
          h('div', { class: 'timer', id: 'timer' }, st === 'up' ? fmtDur(Date.now() - S.status.since) : '')),
        h('div', { class: 'card', style: { marginTop: '14px' } },
          h('div', { style: { fontWeight: 600 } }, t('mode')), h('div', { class: 'small muted', style: { margin: '2px 0 10px' } }, modeHint),
          seg([['proxy', t('mode_proxy')], ['tun', t('mode_tun'), !S.env.tunSupported], ['manual', t('mode_manual')]], S.settings.mode, (m) => setS({ mode: m })))),
      h('div', { class: 'col' },
        h('div', { class: 'tiles' },
          h('div', { class: 'tile act', onclick: () => go('servers') }, h('div', { class: 'lab' }, icon('servers', 16), t('server')),
            p ? h('div', { class: 'row', style: { gap: '10px' } }, h('div', { class: 'flag' }, flagOf(p.remarks) || icon('public', 20)), h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 700, fontSize: '17px' } }, cleanName(p)), h('div', { class: 'small muted ell addr' }, `${p.type.toUpperCase()} · ${p.server}`)))
              : h('div', { class: 'val', style: { fontSize: '17px' } }, t('pick_server'))),
          h('div', { class: 'tile act', onclick: () => go('routing') }, h('div', { class: 'lab' }, icon('explore', 16), t('routing')), h('div', { class: 'val', style: { fontSize: '17px' } }, t('r_' + S.settings.routing)),
            h('div', { class: 'small muted' }, `${t('today')}: ↓ ${fmtBytes(today.down)} · ↑ ${fmtBytes(today.up)}`)),
          h('div', { class: 'tile' }, h('div', { class: 'lab' }, icon('speed-normal', 16), t('download')), h('div', { class: 'val' }, h('span', { id: 'sp-down' }, dv), ' ', h('small', { id: 'sp-down-u' }, du))),
          h('div', { class: 'tile' }, h('div', { class: 'lab' }, icon('speed-2', 16), t('upload')), h('div', { class: 'val' }, h('span', { id: 'sp-up' }, uv), ' ', h('small', { id: 'sp-up-u' }, uu)))),
        h('div', { class: 'card', style: { marginTop: '12px', paddingBottom: '8px' } }, h('canvas', { class: 'chart', id: 'live-chart', style: { height: '190px' } })))));
}

// ---- SERVERS -----------------------------------------------------------------------------------
function srvRow(p) {
  const on = p.id === S.selected;
  const prox = pinging.has(p.id);
  return h('div', { class: 'srv' + (on ? ' on' : ''), 'data-id': p.id, onclick: () => run(() => api.select(p.id)) },
    h('div', { class: 'flag' }, flagOf(p.remarks) || icon('public', 20)),
    h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 600 } }, cleanName(p)), h('div', { class: 'small ell addr', style: { opacity: .75 } }, `${p.server}:${p.port}`)),
    h('span', { class: 'chip' }, p.type === 'hysteria2' ? 'HY2' : p.type.toUpperCase()), p.security === 'reality' && h('span', { class: 'chip' }, 'Reality'),
    p.network && !['tcp', 'hysteria'].includes(p.network) && h('span', { class: 'chip' }, p.network),
    h('div', { class: 'ping ' + (prox ? 'pending' : pingClass(p.ping)), 'data-ping': p.id }, prox ? '…' : pingText(p.ping)),
    h('div', { class: 'acts' },
      p.sourceLink && h('button', { class: 'icon-btn sm', title: t('copy_link'), onclick: (e) => { e.stopPropagation(); run(() => api.copyLink(p.id), t('copied')); } }, icon('content-copy', 18)),
      !p.subscriptionId && h('button', { class: 'icon-btn sm', title: t('delete'), onclick: (e) => { e.stopPropagation(); run(() => api.removeProfile(p.id)); } }, icon('delete', 18))));
}
function groupCard(key, titleText, logoEl, profiles, sub) {
  const open = openGroups.has(key), info = (sub && sub.info) || {};
  const list = profiles.filter((p) => !serverFilter || (p.remarks + p.server + p.type).toLowerCase().includes(serverFilter));
  if (sortByPing) list.sort((a, b) => (a.ping == null || a.ping < 0 ? 1e9 : a.ping) - (b.ping == null || b.ping < 0 ? 1e9 : b.ping));
  const pct = info.total ? Math.min(100, ((info.upload + info.download) / info.total) * 100) : 0;
  const g = h('div', { class: 'group' + (open || serverFilter ? ' open' : '') },
    h('div', { class: 'group-h', onclick: () => { open ? openGroups.delete(key) : openGroups.add(key); render(); } },
      h('div', { class: 'logo' }, logoEl), h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 700, fontSize: '16px' } }, titleText), h('div', { class: 'small muted' }, t('servers_n', { n: profiles.length }) + (sub ? ' · ' + t('updated_at', { t: fmtAgo(sub.updatedAt) }) : ''))),
      info.total ? h('span', { class: 'chip' }, t('used_of', { u: fmtBytes(info.upload + info.download), t: fmtBytes(info.total, 0) })) : null,
      info.expire ? h('span', { class: 'chip' }, t('expires', { d: new Date(info.expire).toLocaleDateString() })) : null,
      sub && h('button', { class: 'icon-btn sm', title: t('refreshed'), onclick: (e) => { e.stopPropagation(); run(() => api.refreshSub(sub.id), t('refreshed')); } }, icon('renew', 20)),
      sub && h('button', { class: 'icon-btn sm', title: t('delete'), onclick: (e) => { e.stopPropagation(); confirmDialog(t('delete'), t('confirm_del', { n: titleText }), () => run(() => api.removeSub(sub.id))); } }, icon('delete', 20)),
      h('span', { class: 'chev' }, icon('chevron-right', 24))),
    sub && h('div', { class: 'group-meta' },
      info.total ? h('div', { class: 'bar' }, h('i', { style: { width: pct + '%' } })) : null,
      sub.error && h('div', { class: 'chip bad' }, sub.error),
      info.announce && h('div', { class: 'small' }, info.announce),
      h('div', { class: 'row gap' }, info.support && h('button', { class: 'btn text sm', onclick: () => api.openExternal(info.support) }, t('support')), info.webPage && h('button', { class: 'btn text sm', onclick: () => api.openExternal(info.webPage) }, t('website')))),
    h('div', { style: { paddingBottom: '6px', display: open || serverFilter ? 'block' : 'none' } }, list.map(srvRow)));
  return g;
}
function pageServers() {
  if (!groupsSeeded) { // first visit: open the group that holds the selected server
    groupsSeeded = true;
    const cur = sel(); openGroups.add(cur && cur.subscriptionId ? 'sub:' + cur.subscriptionId : 'manual');
  }
  const subs = S.subscriptions, manual = S.profiles.filter((p) => !p.subscriptionId);
  const blocks = subs.map((s) => {
    const logo = s.info && s.info.logo ? h('img', { src: s.info.logo, referrerpolicy: 'no-referrer', onerror: (e) => e.target.replaceWith((s.title || '?')[0].toUpperCase()) }) : (s.title || '?')[0].toUpperCase();
    return groupCard('sub:' + s.id, s.title || s.url, logo, S.profiles.filter((p) => p.subscriptionId === s.id), s);
  });
  if (manual.length) blocks.push(groupCard('manual', t('manual'), icon('keep', 22), manual, null));
  return h('div', { class: 'page' }, h('h1', null, t('servers')),
    h('div', { class: 'toolbar' },
      h('label', { class: 'field' }, icon('search', 20), h('input', { placeholder: t('search_servers'), value: serverFilter, oninput: (e) => { serverFilter = e.target.value.toLowerCase(); const pos = e.target.selectionStart; render(); const i = $('.field input'); i.focus(); i.setSelectionRange(pos, pos); } })),
      h('button', { class: 'btn', onclick: () => addSubDialog() }, icon('add', 20), t('add_sub')),
      h('button', { class: 'btn tonal', onclick: pasteImport }, icon('content-paste', 20), t('paste')),
      h('button', { class: 'icon-btn', title: t('import_file'), onclick: () => run(() => api.importFile(), (r) => r && t('imported', { n: r.added })) }, icon('upload-file')),
      h('button', { class: 'icon-btn', title: t('ping_tcp'), onclick: () => pingAll('tcp') }, icon('speed-normal')),
      h('button', { class: 'icon-btn', title: t('ping_real'), onclick: () => pingAll('real') }, icon('speed-2')),
      h('button', { class: 'icon-btn', title: t('refresh_all'), onclick: () => run(() => api.refreshAll(), t('refreshed')) }, icon('renew')),
      h('button', { class: 'icon-btn' + (sortByPing ? ' on' : ''), style: sortByPing ? { background: 'var(--primary-c)' } : null, title: t('sort_ping'), onclick: () => { sortByPing = !sortByPing; render(); } }, icon('sort'))),
    blocks.length ? blocks : h('div', { class: 'empty' }, icon('servers'), h('div', { style: { fontWeight: 700, fontSize: '18px' } }, t('no_servers')), h('div', null, t('no_servers_hint'))));
}
async function pasteImport() { const r = await run(() => api.importClipboard()); if (r) r.total ? toast(t('imported', { n: r.added })) : toast(t('nothing_found'), true); }
async function pingAll(kind) { pinging = new Set(S.profiles.map((p) => p.id)); if (page === 'servers') render(); await run(() => api.ping(null, kind)); pinging.clear(); if (page === 'servers') render(); }

// ---- STATS -------------------------------------------------------------------------------------
function pageStats() {
  const days = Array.from({ length: 14 }, (_, i) => { const k = new Date(Date.now() - (13 - i) * 864e5).toISOString().slice(0, 10); return { k, ...(S.traffic[k] || { up: 0, down: 0 }) }; });
  const today = days[13], sum = days.reduce((a, d) => ({ up: a.up + d.up, down: a.down + d.down }), { up: 0, down: 0 });
  const tile = (lab, ic, a, b) => h('div', { class: 'tile' }, h('div', { class: 'lab' }, icon(ic, 16), lab), h('div', { class: 'val' }, a), h('div', { class: 'small muted' }, b));
  return h('div', { class: 'page' }, h('h1', null, t('stats')),
    h('div', { class: 'tiles', style: { marginTop: 0 } },
      tile(t('today'), 'clock', fmtBytes(today.down + today.up), `↓ ${fmtBytes(today.down)} · ↑ ${fmtBytes(today.up)}`),
      tile(t('last_days'), 'stats', fmtBytes(sum.down + sum.up), `↓ ${fmtBytes(sum.down)} · ↑ ${fmtBytes(sum.up)}`),
      tile(t('session'), 'swap-horizontal', fmtBytes(session.down + session.up), `↓ ${fmtBytes(session.down)} · ↑ ${fmtBytes(session.up)}`)),
    h('h2', null, t('live')), h('div', { class: 'card' }, h('canvas', { class: 'chart', id: 'live-chart' })),
    h('h2', null, t('last_days')), h('div', { class: 'card' }, h('canvas', { class: 'chart', id: 'days-chart', 'data-days': JSON.stringify(days) })));
}
function drawCharts() {
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const live = $('#live-chart'); if (live) drawArea(live, history, col);
  const days = $('#days-chart'); if (days) drawBars(days, JSON.parse(days.dataset.days), col);
}
function setup(c) { const r = c.getBoundingClientRect(), dpr = devicePixelRatio || 1; c.width = r.width * dpr; c.height = r.height * dpr; const g = c.getContext('2d'); g.scale(dpr, dpr); return [g, r.width, r.height]; }
function drawArea(c, data, col) {
  const [g, w, hgt] = setup(c); g.clearRect(0, 0, w, hgt);
  const N = 120, max = Math.max(1024 * 64, ...data.map((d) => Math.max(d.up, d.down))) * 1.15, pad = 4;
  const X = (i) => (i / (N - 1)) * w, Y = (v) => hgt - pad - (v / max) * (hgt - pad * 2);
  g.strokeStyle = col('--outline-v'); g.lineWidth = 1; g.setLineDash([3, 4]); for (let i = 1; i < 4; i++) { g.beginPath(); g.moveTo(0, (hgt / 4) * i); g.lineTo(w, (hgt / 4) * i); g.stroke(); } g.setLineDash([]);
  const draw = (key, color, alpha) => {
    const pts = data.map((d, i) => [X(N - data.length + i), Y(d[key])]); if (pts.length < 2) return;
    g.beginPath(); g.moveTo(pts[0][0], hgt); pts.forEach(([x, y], i) => { if (!i) g.lineTo(x, y); else { const [px, py] = pts[i - 1], mx = (px + x) / 2; g.bezierCurveTo(mx, py, mx, y, x, y); } }); g.lineTo(pts[pts.length - 1][0], hgt); g.closePath();
    const gr = g.createLinearGradient(0, 0, 0, hgt); gr.addColorStop(0, color); gr.addColorStop(1, 'transparent'); g.globalAlpha = alpha; g.fillStyle = gr; g.fill(); g.globalAlpha = 1;
    g.beginPath(); pts.forEach(([x, y], i) => { if (!i) g.moveTo(x, y); else { const [px, py] = pts[i - 1], mx = (px + x) / 2; g.bezierCurveTo(mx, py, mx, y, x, y); } }); g.strokeStyle = color; g.lineWidth = 2.5; g.lineJoin = 'round'; g.stroke();
  };
  draw('up', col('--tertiary-c') && `oklch(.72 .13 ${(parseFloat(col('--h')) + 60) % 360})`, .35); draw('down', col('--primary'), .45);
  g.fillStyle = col('--on-surface-v'); g.font = '11px Inter, sans-serif'; g.fillText(fmtRate(max).join(' '), 6, 14);
}
function drawBars(c, days, col) {
  const [g, w, hgt] = setup(c); g.clearRect(0, 0, w, hgt);
  const max = Math.max(1, ...days.map((d) => d.up + d.down)), bw = w / days.length, lab = 18;
  days.forEach((d, i) => {
    const x = i * bw + bw * .18, ww = bw * .64, th = ((d.up + d.down) / max) * (hgt - lab - 6), dh = (d.down / max) * (hgt - lab - 6);
    g.fillStyle = col('--primary-c'); g.beginPath(); g.roundRect(x, hgt - lab - th, ww, Math.max(th, 3), 8); g.fill();
    g.fillStyle = col('--primary'); g.beginPath(); g.roundRect(x, hgt - lab - dh, ww, Math.max(dh, 3), 8); g.fill();
    g.fillStyle = col('--on-surface-v'); g.font = '10.5px Inter, sans-serif'; g.textAlign = 'center'; g.fillText(d.k.slice(8), x + ww / 2, hgt - 4);
  });
}

// ---- ROUTING -----------------------------------------------------------------------------------
function listBox(key, label) {
  const ta = h('textarea', { class: 'area sel', spellcheck: 'false', placeholder: label === t('l_direct') ? 'example.com\ngeosite:category-ru\n192.168.0.0/16' : '' }, (S.custom[key] || []).join('\n'));
  ta.addEventListener('change', () => { S.custom[key] = ta.value.split('\n').map((x) => x.trim()).filter(Boolean); run(() => api.setCustom(S.custom), t('save')); });
  return h('div', { style: { marginBottom: '12px' } }, h('div', { style: { fontWeight: 600, margin: '0 4px 6px' } }, label), ta);
}
function pageRouting() {
  const apps = S.custom.apps || [];
  const procIn = h('input', { class: 'sel', placeholder: t('process') + ' — chrome.exe' });
  const actSel = h('select', { class: 'num', style: { width: 'auto', background: 'var(--surface-2)', border: 0, borderRadius: '12px', padding: '0 10px', height: '36px' } }, ['direct', 'proxy', 'block'].map((a) => h('option', { value: a }, t(a === 'direct' ? 'l_direct' : a === 'proxy' ? 'l_proxy' : 'l_block'))));
  const addApp = () => { const v = procIn.value.trim(); if (!v) return; S.custom.apps = [...apps, { process: v, action: actSel.value }]; run(() => api.setCustom(S.custom)).then(render); };
  return h('div', { class: 'page' }, h('h1', null, t('routing_t')),
    h('div', { class: 'card' }, h('div', { style: { fontWeight: 600 } }, t('region')), h('div', { class: 'small muted', style: { marginBottom: '10px' } }, t('region_hint')),
      h('div', { class: 'row wrap gap' }, REGIONS.map((r) => h('button', { class: 'chip' + (S.settings.routing === r ? ' on' : ''), style: { height: '34px', padding: '0 16px', fontSize: '13px', borderRadius: '17px' }, onclick: () => setS({ routing: r }) }, t('r_' + r)))),
      setting(t('bypass_lan'), t('bypass_lan_d'), toggle(S.settings.bypassLan, (v) => setS({ bypassLan: v }))),
      setting(t('torrent'), t('torrent_d'), toggle(S.settings.blockTorrent, (v) => setS({ blockTorrent: v })))),
    h('h2', null, t('lists')), h('div', { class: 'small muted', style: { margin: '0 4px 10px' } }, t('lists_hint')),
    h('div', { class: 'card' }, listBox('direct', t('l_direct')), listBox('proxy', t('l_proxy')), listBox('block', t('l_block'))),
    h('h2', null, t('apps')), h('div', { class: 'small muted', style: { margin: '0 4px 10px' } }, t('apps_hint')),
    h('div', { class: 'card' },
      apps.map((a, i) => h('div', { class: 'row', style: { padding: '6px 0' } }, h('span', { class: 'chip' }, a.action), h('div', { class: 'grow sel' }, a.process), h('button', { class: 'icon-btn sm', onclick: () => { S.custom.apps = apps.filter((_, j) => j !== i); run(() => api.setCustom(S.custom)).then(render); } }, icon('delete', 18)))),
      h('div', { class: 'row gap', style: { marginTop: apps.length ? '10px' : 0 } }, h('label', { class: 'field grow' }, procIn), actSel, h('button', { class: 'btn', onclick: addApp }, icon('add', 20), t('add')))));
}

// ---- LOGS --------------------------------------------------------------------------------------
const logClass = (l) => (/\[?(error|fatal)\]?|failed|panic/i.test(l) ? 'e' : /\[?warn/i.test(l) ? 'w' : '');
function logLines() { return logs.filter((l) => logFilter === 'all' || (logFilter === 'warn' ? ['w', 'e'].includes(logClass(l.line)) : logClass(l.line) === 'e')); }
function renderLogLines(box) { const ls = logLines(); box.replaceChildren(...(ls.length ? ls.map((l) => h('div', { class: logClass(l.line) }, h('span', { class: 't' }, new Date(l.t).toLocaleTimeString()), l.line)) : [h('div', { class: 'muted' }, t('no_logs'))])); }
function pageLogs() {
  const box = h('div', { class: 'logbox sel' }); renderLogLines(box);
  return h('div', { class: 'page' }, h('h1', null, t('logs'), h('span', { class: 'sp' }),
    h('button', { class: 'btn tonal sm', onclick: () => { navigator.clipboard.writeText(logs.map((l) => l.line).join('\n')); toast(t('copied')); } }, icon('content-copy', 18), t('copy')),
    h('button', { class: 'btn tonal sm', onclick: () => { logs = []; render(); } }, icon('delete', 18), t('clear'))),
    h('div', { class: 'row gap', style: { marginBottom: '12px' } }, [['all', 'all'], ['warn', 'warnings'], ['err', 'errors']].map(([k, l]) => h('button', { class: 'chip' + (logFilter === k ? ' on' : ''), style: { height: '32px', padding: '0 14px' }, onclick: () => { logFilter = k; render(); } }, t(l)))), box);
}

// ---- SETTINGS ----------------------------------------------------------------------------------
function pageSettings() {
  const s = S.settings;
  const sw = (cls, hueVar, on, onclick, label, inner) => h('button', { class: `swatch ${cls}`, style: hueVar != null ? { '--sh': hueVar } : null, title: label, onclick }, on && icon('check', 22), inner);
  const swatches = [
    ...Object.entries(ACCENTS).map(([k, hue]) => sw('', hue, s.accent === k, () => setS({ accent: k }), k)),
    sw('mono', null, s.accent === 'mono', () => setS({ accent: 'mono' }), t('ac_mono')),
    sw('rainbow', null, s.accent === 'rainbow', () => setS({ accent: 'rainbow' }), t('ac_rainbow')),
  ];
  const colorIn = h('input', { type: 'color', value: s.customColor, style: { opacity: 0, position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: 'pointer' }, oninput: (e) => setS({ accent: 'custom', customColor: e.target.value }) });
  swatches.push(h('div', { class: 'swatch', style: { position: 'relative', background: s.customColor, '--sh': 0 }, title: t('pick_color') }, s.accent === 'custom' ? icon('check', 22) : icon('format-paint', 22), colorIn));
  const walls = [['aurora', 'wp_aurora', 'linear-gradient(135deg, var(--primary-c), var(--tertiary-c))'], ['sunset', 'wp_sunset', 'linear-gradient(135deg,#f5a572,#d86a9a)'], ['ocean', 'wp_ocean', 'linear-gradient(135deg,#4f8fd9,#76d0d9)'], ['forest', 'wp_forest', 'linear-gradient(135deg,#4d9b6a,#a6c96b)'], ['plain', 'wp_plain', 'var(--surface-2)', 'var(--on-surface-v)']];
  const hotIn = h('input', { class: 'num sel', style: { width: '210px' }, value: s.hotkey, placeholder: 'CommandOrControl+Shift+C', onchange: (e) => setS({ hotkey: e.target.value.trim() }) });
  const dnsIn = h('input', { class: 'num sel', style: { width: '210px' }, value: s.dns.join(', '), onchange: (e) => setS({ dns: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) }) });
  const urlIn = h('input', { class: 'num sel', style: { width: '260px' }, value: s.testUrl, onchange: (e) => setS({ testUrl: e.target.value.trim() }) });
  return h('div', { class: 'page' }, h('h1', null, t('settings')),
    h('h2', null, t('s_interface')),
    h('div', { class: 'card' },
      setting(t('theme'), null, seg([['system', t('th_system')], ['light', t('th_light')], ['dark', t('th_dark')], ['amoled', t('th_amoled')]], s.theme, (v) => setS({ theme: v }))),
      h('div', { class: 'setting', style: { display: 'block' } }, h('div', { class: 't' }, t('accent')), h('div', { class: 'swatches' }, swatches)),
      h('div', { class: 'setting', style: { display: 'block' } }, h('div', { class: 't' }, t('wallpaper')),
        h('div', { class: 'walls' }, walls.map(([k, lab, bg, fg]) => h('div', { class: 'wallcard' + (s.wallpaper === k ? ' on' : ''), style: fg ? { background: bg, color: fg, textShadow: 'none' } : { background: bg }, onclick: () => setS({ wallpaper: k }) }, t(lab))),
          h('div', { class: 'wallcard' + (s.wallpaper === 'image' ? ' on' : ''), style: { background: s.wallpaperImage ? `center/cover url("${s.wallpaperImage}")` : 'var(--surface-3)', ...(s.wallpaperImage ? {} : { color: 'var(--on-surface-v)', textShadow: 'none' }) }, onclick: () => run(() => api.pickWallpaper()) }, t('wp_image'))),
        s.wallpaper === 'image' && h('div', { class: 'row gap', style: { marginTop: '8px' } }, h('span', { class: 'small muted' }, t('dim')), h('input', { type: 'range', min: 0, max: 0.9, step: .05, value: s.wallpaperDim, onchange: (e) => setS({ wallpaperDim: +e.target.value }) }), h('span', { class: 'small muted' }, t('blur')), h('input', { type: 'range', min: 0, max: 60, step: 2, value: s.wallpaperBlur, onchange: (e) => setS({ wallpaperBlur: +e.target.value }) }))),
      setting(t('font'), null, seg([['Inter', 'Inter'], ['System', 'System'], ['Segoe', 'Segoe UI'], ['Serif', 'Serif'], ['Mono', 'Mono']], s.font, (v) => setS({ font: v }))),
      setting(t('language'), null, seg([['auto', t('lang_auto')], ['en', 'English'], ['ru', 'Русский']], s.language, (v) => setS({ language: v }))),
      setting(t('compact'), t('compact_d'), toggle(s.compact, (v) => setS({ compact: v }))),
      setting(t('mask'), t('mask_d'), toggle(s.maskAddresses, (v) => setS({ maskAddresses: v }))),
      setting(t('reduce_motion'), t('reduce_motion_d'), toggle(s.reduceMotion, (v) => setS({ reduceMotion: v })))),
    h('h2', null, t('s_connection')),
    h('div', { class: 'card' },
      setting(t('mode'), S.env.tunSupported ? t('restart_note') : t('tun_win_only'), seg([['proxy', t('mode_proxy')], ['tun', t('mode_tun'), !S.env.tunSupported], ['manual', t('mode_manual')]], s.mode, (v) => { if (v === 'tun') api.isAdmin().then((a) => !a && toast(t('need_admin'), true)); setS({ mode: v }); })),
      setting(t('ports'), null, h('div', { class: 'row gap' }, h('span', { class: 'small muted' }, t('socks')), numInput('socksPort'), h('span', { class: 'small muted' }, t('http')), numInput('httpPort'), h('span', { class: 'small muted' }, t('api')), numInput('apiPort'))),
      setting(t('lan'), t('lan_d'), toggle(s.allowLan, (v) => setS({ allowLan: v }))),
      setting(t('dns'), t('dns_d'), dnsIn), setting(t('test_url'), t('test_url_d'), urlIn),
      setting(t('log_level'), null, seg([['warning', 'Warning'], ['info', 'Info'], ['debug', 'Debug']], s.logLevel, (v) => setS({ logLevel: v }))),
      setting(t('happ'), t('happ_d'), toggle(s.happCompat, (v) => setS({ happCompat: v }))),
      setting(t('auto_subs'), t('auto_subs_d'), toggle(s.autoUpdateSubs, (v) => setS({ autoUpdateSubs: v })))),
    h('h2', null, t('s_desktop')),
    h('div', { class: 'card' },
      setting(t('autostart'), null, toggle(s.autoStart, (v) => setS({ autoStart: v }))),
      setting(t('start_min'), null, toggle(s.startMinimized, (v) => setS({ startMinimized: v }))),
      setting(t('auto_connect'), null, toggle(s.autoConnect, (v) => setS({ autoConnect: v }))),
      setting(t('close_tray'), t('close_tray_d'), toggle(s.closeToTray, (v) => setS({ closeToTray: v }))),
      setting(t('hotkey'), t('hotkey_d'), hotIn)),
    h('h2', null, t('s_data')),
    h('div', { class: 'card' }, setting(t('backup'), t('backup_d'), h('div', { class: 'row gap' },
      h('button', { class: 'btn tonal', onclick: () => run(() => api.exportBackup()) }, icon('download', 20), t('export')),
      h('button', { class: 'btn tonal', onclick: () => run(() => api.importBackup(), (r) => r && t('restored')) }, icon('upload-file', 20), t('import'))))),
    h('h2', null, t('s_about')),
    h('div', { class: 'card row' }, h('div', { style: { color: 'var(--primary)' } }, icon('chumpy-mark', 48)), h('div', { class: 'grow' }, h('div', { style: { fontWeight: 700, fontSize: '18px' } }, 'Chumpy for PC'), h('div', { class: 'small muted' }, `${t('version')} ${S.env.version} · ${t('about_d')}`)),
      h('button', { class: 'btn tonal', onclick: () => api.openExternal('https://github.com/ChumpyXray/Chumpy') }, t('open_gh'))));
}

// ---- dialogs / palette -------------------------------------------------------------------------
function modal(node, dismiss = true) { const root = $('#modal-root'); const close = () => root.replaceChildren(); const scrim = h('div', { class: 'scrim', onmousedown: (e) => { if (dismiss && e.target === scrim) close(); } }, node); root.replaceChildren(scrim); return close; }
function confirmDialog(title, body, onYes, yesLabel) {
  const close = modal(h('div', { class: 'dialog' }, h('h3', null, title), h('p', { class: 'muted sel' }, body), h('div', { class: 'acts' }, h('button', { class: 'btn text', onclick: () => close() }, t('cancel')), h('button', { class: 'btn', onclick: () => { close(); onYes(); } }, yesLabel || 'OK'))));
}
function addSubDialog(prefill = '') {
  const inp = h('input', { class: 'sel', placeholder: 'https://sub.example.com/token', value: prefill });
  const go_ = async () => { const url = inp.value.trim(); if (!url) return; close(); const id = await run(() => api.addSub(url), t('refreshed')); if (id) openGroups.add('sub:' + id); };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go_(); });
  const close = modal(h('div', { class: 'dialog' }, h('h3', null, t('add_sub')), h('label', { class: 'field' }, inp), h('div', { class: 'acts' }, h('button', { class: 'btn text', onclick: () => close() }, t('cancel')), h('button', { class: 'btn', onclick: go_ }, t('add')))));
  setTimeout(() => inp.focus(), 30);
}
function palette() {
  const themes = ['system', 'light', 'dark', 'amoled'];
  const items = [
    { label: t('cmd_toggle'), ic: 'power', k: 'Ctrl+Shift+C', run: () => (S.status.state === 'up' ? api.disconnect() : api.connect()).catch((e) => toast(e.message, true)) },
    ...NAV.map(([id, ic, key], i) => ({ label: t('cmd_go', { p: t(key) }), ic, k: 'Alt+' + (i + 1), run: () => go(id) })),
    { label: t('cmd_ping'), ic: 'speed-normal', run: () => { go('servers'); pingAll('tcp'); } },
    { label: t('cmd_refresh'), ic: 'renew', run: () => run(() => api.refreshAll(), t('refreshed')) },
    { label: t('cmd_paste'), ic: 'content-paste', k: 'Ctrl+V', run: pasteImport },
    { label: t('add_sub'), ic: 'add', run: () => addSubDialog() },
    { label: t('cmd_theme'), ic: 'contrast', run: () => setS({ theme: themes[(themes.indexOf(S.settings.theme) + 1) % themes.length] }) },
    ...REGIONS.map((r) => ({ label: t('cmd_region', { r: t('r_' + r) }), ic: 'explore', run: () => setS({ routing: r }) })),
    ...S.profiles.map((p) => ({ label: `${t('cmd_server')}: ${p.remarks || p.server}`, ic: 'servers', k: p.type, run: () => run(() => api.select(p.id)) })),
  ];
  let q = '', idx = 0, shown = items;
  const ul = h('ul'), inp = h('input', { class: 'sel', placeholder: t('palette_ph') });
  const paint = () => { shown = items.filter((i) => i.label.toLowerCase().includes(q)); idx = Math.min(idx, Math.max(0, shown.length - 1)); ul.replaceChildren(...shown.slice(0, 40).map((it, n) => h('li', { class: n === idx ? 'on' : '', onclick: () => { close(); it.run(); }, onmousemove: () => { if (idx !== n) { idx = n; paint(); } } }, icon(it.ic, 20), it.label, it.k && h('span', { class: 'k' }, it.k)))); const on = $('li.on', ul); if (on) on.scrollIntoView({ block: 'nearest' }); };
  inp.addEventListener('input', () => { q = inp.value.toLowerCase(); idx = 0; paint(); });
  inp.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { idx = Math.min(shown.length - 1, idx + 1); paint(); e.preventDefault(); } else if (e.key === 'ArrowUp') { idx = Math.max(0, idx - 1); paint(); e.preventDefault(); } else if (e.key === 'Enter' && shown[idx]) { close(); shown[idx].run(); } else if (e.key === 'Escape') close(); });
  const close = modal(h('div', { class: 'palette' }, h('label', { class: 'field' }, icon('search', 22), inp), ul));
  paint(); setTimeout(() => inp.focus(), 20);
}

// ---- input: shortcuts, drag & drop ---------------------------------------------------------------
async function importDropped(text) {
  const x = text.trim(); if (!x) return;
  if (/^https?:\/\/\S+$/i.test(x)) return confirmDialog(t('confirm_sub_t'), x, async () => { const id = await run(() => api.addSub(x), t('refreshed')); if (id) { openGroups.add('sub:' + id); go('servers'); } }, t('add'));
  const r = await run(() => api.import(x)); if (r) r.total ? (toast(t('imported', { n: r.added })), go('servers')) : toast(t('nothing_found'), true);
}
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette(); }
  else if (e.altKey && /^[1-6]$/.test(e.key)) { e.preventDefault(); go(NAV[+e.key - 1][0]); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && !typing) { e.preventDefault(); pasteImport(); }
  else if (e.key === 'Escape') $('#modal-root').replaceChildren();
});
$('#cmdk').addEventListener('click', palette);
let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#drop').classList.add('show'); });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').classList.remove('show'); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', async (e) => {
  e.preventDefault(); dragDepth = 0; $('#drop').classList.remove('show');
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f && f.size < 2e6) return importDropped(await f.text());
  importDropped(e.dataTransfer.getData('text/plain') || e.dataTransfer.getData('text/uri-list') || '');
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (S && S.settings.theme === 'system') { applyTheme(); render(); } });

// ---- live events ---------------------------------------------------------------------------------
function setText(id, v) { const el = document.getElementById(id); if (el && el.textContent !== v) el.textContent = v; }
api.onSpeed((s) => {
  speed = s; history.push({ up: s.up, down: s.down }); if (history.length > 120) history.shift();
  session.up += s.up; session.down += s.down;
  if (page === 'home') { const [dv, du] = fmtRate(s.down), [uv, uu] = fmtRate(s.up); setText('sp-down', dv); setText('sp-down-u', du); setText('sp-up', uv); setText('sp-up-u', uu); drawCharts(); }
  else if (page === 'stats') drawCharts();
});
api.onStatus((st) => {
  const was = S.status.state; S.status = st;
  if (st.state === 'up' && was !== 'up') { session = { up: 0, down: 0 }; history.length = 0; }
  if (st.state === 'down') speed = { up: 0, down: 0 };
  if (page === 'home') render();
});
api.onState((s) => { const keepStatus = S.status; S = s; S.status = keepStatus.since > s.status.since ? keepStatus : s.status; applyTheme(); renderRail(); render(); });
api.onPing(({ id, ping }) => { const p = S.profiles.find((x) => x.id === id); if (p) p.ping = ping; pinging.delete(id); const el = document.querySelector(`[data-ping="${CSS.escape(id)}"]`); if (el) { el.textContent = pingText(ping); el.className = 'ping ' + pingClass(ping); } });
api.onLog((l) => { logs.push(l); if (logs.length > 1000) logs.shift(); if (page === 'logs') { const box = $('.logbox'); if (box) { const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30; renderLogLines(box); if (stick) box.scrollTop = box.scrollHeight; } } });
api.onDeepLink((url) => confirmDialog(t('confirm_sub_t'), url, async () => { const id = await run(() => api.addSub(url), t('refreshed')); if (id) { openGroups.add('sub:' + id); go('servers'); } }, t('add')));
setInterval(() => { if (page === 'home' && S.status.state === 'up') setText('timer', fmtDur(Date.now() - S.status.since)); }, 1000);
addEventListener('resize', () => { if (page === 'home' || page === 'stats') drawCharts(); });

// ---- boot ----------------------------------------------------------------------------------------
api.state().then((s) => { S = s; applyTheme(); renderRail(); render(); });
