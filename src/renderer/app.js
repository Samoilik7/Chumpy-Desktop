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
let serverFilter = '', countryFilter = '';
let flagsOpen = false, autoAdvOpen = false;
let autoProgress = null, pingProgress = null, testResults = {}, resortTimer = null;
const openGroups = new Set(['manual']);
let groupsSeeded = false;
let logs = [], logFilter = 'all';

const NAV = [['home', 'home', 'nav_home'], ['servers', 'servers', 'nav_servers'], ['stats', 'stats', 'nav_stats'], ['routing', 'explore', 'nav_routing'], ['tests', 'leak-add', 'nav_tests'], ['logs', 'database', 'nav_logs'], ['settings', 'settings', 'nav_settings']];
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
const flagCode = (s) => { const m = FLAG_RE.exec(s || ''); return m ? [...m[0]].map((c) => String.fromCharCode(c.codePointAt(0) - 0x1F1E6 + 65)).join('') : ''; };
const flagEmoji = (c) => String.fromCodePoint(...[...c].map((x) => 0x1F1E6 + x.charCodeAt(0) - 65));
let _dn = null, _dnLang = '';
const countryName = (c) => { try { if (_dnLang !== LANG) { _dn = new Intl.DisplayNames([LANG], { type: 'region' }); _dnLang = LANG; } return _dn.of(c) || c; } catch { return c; } };
const poolCount = () => S.profiles.filter((p) => !p.autoExcluded).length;
function friendly(e) { const m = (e && e.message) || String(e); return m === 'NO_POOL' ? t('no_pool') : m === 'NO_ALIVE' ? t('no_alive') : m === 'UAC_DECLINED' ? t('uac_declined') : m; }
const autoText = (p) => (!p ? t('st_' + S.status.state) : p.phase === 'memory' ? t('auto_mem_check', { d: p.done, t: p.total }) : p.phase === 'services' ? t('auto_checking', { d: p.done, t: p.total }) : t('auto_picking', { d: p.done, t: p.total }));
const pickMsg = (r) => (!r.total ? t('auto_picked', { n: r.name, ms: r.ms }) : r.source === 'memory' ? t('auto_picked_mem', { n: r.name, r: r.rank, ok: r.ok, t: r.total, ms: r.ms }) : t('auto_picked_scan', { n: r.name, ok: r.ok, t: r.total, ms: r.ms }));
/** Dead / untested servers always sink to the bottom, whatever the direction. */
function sortProfiles(list) {
  const { sortKey: k, sortDir: d } = S.settings; if (k === 'default') return list;
  const dir = d === 'desc' ? -1 : 1, nm = (p) => cleanName(p).toLowerCase(), cmpName = (a, b) => nm(a).localeCompare(nm(b), LANG, { numeric: true });
  const pv = (p) => (p.ping == null || p.ping < 0 ? Infinity : p.ping);
  return [...list].sort((a, b) => {
    if (k === 'ping') { const x = pv(a), y = pv(b); if (x === y) return cmpName(a, b); if (x === Infinity) return 1; if (y === Infinity) return -1; return (x - y) * dir; }
    if (k === 'country') { const ca = flagCode(a.remarks), cb = flagCode(b.remarks); if (!ca !== !cb) return ca ? -1 : 1; const r = ca ? countryName(ca).localeCompare(countryName(cb), LANG) * dir : 0; return r || cmpName(a, b); }
    return cmpName(a, b) * dir;
  });
}
function toast(msg, err) { const el = h('div', { class: 'toast' + (err ? ' err' : '') }, msg); $('#toasts').append(el); setTimeout(() => el.remove(), err ? 6000 : 2800); }
async function run(fn, okMsg) { try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r; } catch (e) { toast(friendly(e), true); } }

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
  root.dataset.eco = s.eco ? 'on' : 'off'; document.body.classList.toggle('auto-on', !!s.autoSelect);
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
  const fn = { home: pageHome, servers: pageServers, stats: pageStats, routing: pageRouting, tests: pageTests, logs: pageLogs, settings: pageSettings }[page];
  v.replaceChildren(fn()); afterRender();
}
function afterRender() { if (page === 'home' || page === 'stats') drawCharts(); if (page === 'logs') { const b = $('.logbox'); if (b) b.scrollTop = b.scrollHeight; } }

// ---- reusable controls --------------------------------------------------------------------------
const toggle = (on, cb) => { const el = h('button', { class: 'sw' + (on ? ' on' : ''), role: 'switch', 'aria-checked': !!on, onclick: () => { const v = !el.classList.contains('on'); el.classList.toggle('on', v); cb(v); } }); return el; };
const seg = (opts, cur, cb, cls = '') => h('div', { class: 'seg ' + cls }, opts.map(([v, label, disabled]) => h('button', { class: v === cur ? 'on' : '', disabled, onclick: () => cb(v) }, label)));
const setting = (title, desc, control) => h('div', { class: 'setting' }, h('div', { class: 'grow' }, h('div', { class: 't' }, title), desc && h('div', { class: 'd' }, desc)), control);
const setS = (patch) => run(() => api.setSettings(patch));
const numInput = (key, min = 1024, max = 65535) => h('input', { class: 'num', type: 'number', min, max, value: S.settings[key], onchange: (e) => { const n = Math.min(max, Math.max(min, parseInt(e.target.value, 10) || S.settings[key])); e.target.value = n; setS({ [key]: n }); } });

// ---- HOME --------------------------------------------------------------------------------------
function cookiePath(lobes = 12, amp = .075, R = 45, steps = 360) {
  let d = '';
  for (let i = 0; i <= steps; i++) { const a = (i / steps) * Math.PI * 2, r = R * (1 + amp * Math.cos(lobes * a)); d += (i ? 'L' : 'M') + (50 + r * Math.cos(a)).toFixed(2) + ' ' + (50 + r * Math.sin(a)).toFixed(2); }
  return d + 'Z';
}
async function connectFlow() {
  try { await api.connect(); } catch (e) { if (e.message === 'NEED_ADMIN') adminDialog(); else if (!['NO_POOL', 'NO_ALIVE'].includes(e.message)) toast(friendly(e), true); }
}
function pageHome() {
  const st = S.status.state, s = S.settings, p = sel(), busy = st === 'connecting' || st === 'disconnecting';
  const shape = document.createElementNS(NS, 'svg'); shape.setAttribute('viewBox', '0 0 100 100'); shape.setAttribute('class', 'shape');
  const path = document.createElementNS(NS, 'path'); path.setAttribute('d', cookiePath()); shape.append(path);
  const power = h('div', { class: 'power' }, icon('power', 84));
  const orb = h('button', { class: 'orb', 'aria-label': st === 'up' ? t('disconnect') : t('connect'), disabled: busy, onclick: () => (st === 'up' ? api.disconnect().catch((e) => toast(e.message, true)) : (p || s.autoSelect) ? connectFlow() : go('servers')) }, shape, power);
  const eco = h('button', { class: 'eco-btn' + (s.eco ? ' on' : ''), title: t('eco_title'), 'aria-label': t('eco_title'), 'aria-pressed': !!s.eco, onclick: () => toggleEco(!s.eco) }, icon('eco', 24));
  const [dv, du] = fmtRate(speed.down), [uv, uu] = fmtRate(speed.up);
  const today = S.traffic[new Date().toISOString().slice(0, 10)] || { up: 0, down: 0 };
  const modeHint = { proxy: t('mode_hint_proxy'), tun: t('mode_hint_tun'), manual: t('mode_hint_manual') }[s.mode];
  const err = S.status.error;
  const stateText = autoText(autoProgress);

  return h('div', { class: 'page' },
    !S.env.hasCore && h('div', { class: 'banner err' }, icon('error'), h('div', null, t('no_core'))),
    err === 'NEED_ADMIN' && h('div', { class: 'banner err' }, icon('error'), h('div', { class: 'grow' }, h('b', null, t('admin_title')), h('div', { class: 'small', style: { margin: '4px 0 10px' } }, t('admin_body')),
      h('div', { class: 'row gap wrap' }, h('button', { class: 'btn sm', onclick: () => run(() => api.relaunchAdmin()) }, t('admin_restart')), h('button', { class: 'btn tonal sm', onclick: () => run(() => api.createShortcut(), t('admin_shortcut_done')) }, t('admin_shortcut'))))),
    err && err !== 'NEED_ADMIN' && h('div', { class: 'banner err' }, icon('error'), h('div', null, h('b', null, t('conn_failed')), h('pre', { class: 'sel' }, ['NO_POOL', 'NO_ALIVE'].includes(err) ? friendly({ message: err }) : err))),
    h('div', { class: 'home-grid' },
      h('div', { class: 'col' },
        h('div', { class: 'hero' },
          h('div', { class: 'orb-wrap ' + (st === 'up' ? 'up' : busy ? 'busy' : '') }, orb, eco),
          h('div', { class: 'state', id: 'state-text' }, stateText),
          h('div', { class: 'timer', id: 'timer' }, st === 'up' ? fmtDur(Date.now() - S.status.since) : '')),
        h('div', { class: 'card', style: { marginTop: '14px' } },
          h('div', { style: { fontWeight: 600 } }, t('mode')), h('div', { class: 'small muted', style: { margin: '2px 0 10px' } }, modeHint),
          seg([['proxy', t('mode_proxy')], ['tun', t('mode_tun'), !S.env.tunSupported], ['manual', t('mode_manual')]], s.mode, (m) => setS({ mode: m }), 'full')),
        h('div', { class: 'card autocard', style: { marginTop: '12px' } }, h('div', { class: 'row' },
          h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, t('auto_title')), h('div', { class: 'small muted' }, t('auto_pool', { n: poolCount(), m: S.profiles.length }))),
          toggle(s.autoSelect, (v) => setS({ autoSelect: v }))))),
      h('div', { class: 'col' },
        h('div', { class: 'tiles' },
          h('div', { class: 'tile act', onclick: () => go('servers') }, h('div', { class: 'lab' }, icon('servers', 16), t('server'), s.autoSelect && h('span', { class: 'chip on', style: { height: '20px', marginLeft: 'auto', padding: '0 8px' } }, t('on_badge'))),
            p ? h('div', { class: 'row', style: { gap: '10px' } }, h('div', { class: 'flag' }, flagOf(p.remarks) || icon('public', 20)), h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 700, fontSize: '17px' } }, cleanName(p)), h('div', { class: 'small muted ell addr' }, `${p.type.toUpperCase()} · ${p.server}`)))
              : h('div', { class: 'val', style: { fontSize: '17px' } }, s.autoSelect ? t('on_badge') : t('pick_server'))),
          h('div', { class: 'tile act', onclick: () => go('routing') }, h('div', { class: 'lab' }, icon('explore', 16), t('routing')), h('div', { class: 'val', style: { fontSize: '17px' } }, t('r_' + s.routing)),
            h('div', { class: 'small muted' }, `${t('today')}: ↓ ${fmtBytes(today.down)} · ↑ ${fmtBytes(today.up)}`)),
          h('div', { class: 'tile' }, h('div', { class: 'lab' }, icon('speed-normal', 16), t('download')), h('div', { class: 'val' }, h('span', { id: 'sp-down' }, dv), ' ', h('small', { id: 'sp-down-u' }, du))),
          h('div', { class: 'tile' }, h('div', { class: 'lab' }, icon('speed-2', 16), t('upload')), h('div', { class: 'val' }, h('span', { id: 'sp-up' }, uv), ' ', h('small', { id: 'sp-up-u' }, uu)))),
        h('div', { class: 'card', style: { marginTop: '12px', paddingBottom: '8px' } }, h('canvas', { class: 'chart', id: 'live-chart', style: { height: '190px' } })))));
}

// ---- SERVERS -----------------------------------------------------------------------------------
function srvRow(p) {
  const on = p.id === S.selected, off = !!p.autoExcluded;
  return h('div', { class: 'srv' + (on ? ' on' : '') + (off ? ' off' : ''), 'data-id': p.id, onclick: () => run(() => api.select(p.id)) },
    h('div', { class: 'flag' }, flagOf(p.remarks) || icon('public', 20)),
    h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 600 } }, cleanName(p)), h('div', { class: 'small ell addr', style: { opacity: .75 } }, `${p.server}:${p.port}`)),
    h('span', { class: 'chip' }, p.type === 'hysteria2' ? 'HY2' : p.type.toUpperCase()), p.security === 'reality' && h('span', { class: 'chip' }, 'Reality'),
    p.network && !['tcp', 'hysteria'].includes(p.network) && h('span', { class: 'chip' }, p.network),
    h('div', { class: 'ping ' + pingClass(p.ping), 'data-ping': p.id }, pingText(p.ping)),
    h('button', { class: 'icon-btn sm x' + (off ? ' is-off' : ''), title: off ? t('incl_tip') : t('excl_tip'), onclick: (e) => { e.stopPropagation(); run(() => api.setExcluded([p.id], !off)); } }, icon(off ? 'add' : 'close', 18)),
    h('div', { class: 'acts' },
      p.sourceLink && h('button', { class: 'icon-btn sm', title: t('copy_link'), onclick: (e) => { e.stopPropagation(); run(() => api.copyLink(p.id), t('copied')); } }, icon('content-copy', 18)),
      !p.subscriptionId && h('button', { class: 'icon-btn sm', title: t('delete'), onclick: (e) => { e.stopPropagation(); run(() => api.removeProfile(p.id)); } }, icon('delete', 18))));
}
function groupCard(key, titleText, logoEl, profiles, sub) {
  const filtering = !!(serverFilter || countryFilter), open = openGroups.has(key) || filtering, info = (sub && sub.info) || {};
  const list = sortProfiles(profiles.filter((p) => (!serverFilter || (p.remarks + p.server + p.type).toLowerCase().includes(serverFilter)) && (!countryFilter || flagCode(p.remarks) === countryFilter)));
  if (filtering && !list.length) return null;
  const pct = info.total ? Math.min(100, ((info.upload + info.download) / info.total) * 100) : 0;
  const allOff = profiles.length && profiles.every((p) => p.autoExcluded), autoOn = S.settings.autoSelect;
  return h('div', { class: 'group' + (open ? ' open' : '') },
    h('div', { class: 'group-h', onclick: () => { openGroups.has(key) ? openGroups.delete(key) : openGroups.add(key); render(); } },
      h('div', { class: 'logo' }, logoEl), h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 700, fontSize: '16px' } }, titleText), h('div', { class: 'small muted' }, t('servers_n', { n: profiles.length }) + (sub ? ' · ' + t('updated_at', { t: fmtAgo(sub.updatedAt) }) : ''))),
      info.total ? h('span', { class: 'chip' }, t('used_of', { u: fmtBytes(info.upload + info.download), t: fmtBytes(info.total, 0) })) : null,
      info.expire ? h('span', { class: 'chip' }, t('expires', { d: new Date(info.expire).toLocaleDateString() })) : null,
      autoOn && h('button', { class: 'icon-btn sm', title: allOff ? t('auto_incl_all') : t('auto_excl_all'), onclick: (e) => { e.stopPropagation(); run(() => api.setExcluded(profiles.map((p) => p.id), !allOff)); } }, icon(allOff ? 'check' : 'block', 20)),
      sub && h('button', { class: 'icon-btn sm', title: t('refreshed'), onclick: (e) => { e.stopPropagation(); run(() => api.refreshSub(sub.id), t('refreshed')); } }, icon('renew', 20)),
      sub && h('button', { class: 'icon-btn sm', title: t('delete'), onclick: (e) => { e.stopPropagation(); confirmDialog(t('delete'), t('confirm_del', { n: titleText }), () => run(() => api.removeSub(sub.id))); } }, icon('delete', 20)),
      h('span', { class: 'chev' }, icon('chevron-right', 24))),
    sub && h('div', { class: 'group-meta' },
      info.total ? h('div', { class: 'bar' }, h('i', { style: { width: pct + '%' } })) : null,
      sub.error && h('div', { class: 'chip bad' }, sub.error),
      info.announce && h('div', { class: 'small' }, info.announce),
      h('div', { class: 'row gap' }, info.support && h('button', { class: 'btn text sm', onclick: () => api.openExternal(info.support) }, t('support')), info.webPage && h('button', { class: 'btn text sm', onclick: () => api.openExternal(info.webPage) }, t('website')))),
    h('div', { class: 'group-list', style: { paddingBottom: '6px', display: open ? 'block' : 'none' } }, list.map(srvRow)));
}
function autoPanel() {
  const s = S.settings, n = poolCount(), mem = S.memory;
  const card = h('div', { class: 'card autocard', style: { marginBottom: '14px' } },
    h('div', { class: 'row' }, h('div', { style: { color: 'var(--primary)' } }, icon('renew', 28)),
      h('div', { class: 'grow' }, h('div', { style: { fontWeight: 700, fontSize: '16px' } }, t('auto_title')), h('div', { class: 'small muted' }, t('auto_desc'))),
      toggle(s.autoSelect, (v) => setS({ autoSelect: v }))));
  if (!s.autoSelect) return card;
  const dead = S.profiles.filter((p) => p.ping != null && p.ping < 0 && !p.autoExcluded);
  const services = allServices(), chosen = new Set(s.autoServices || []);
  card.append(
    h('div', { class: 'chips' }, h('span', { class: 'chip on' }, t('auto_pool', { n, m: S.profiles.length })),
      h('button', { class: 'btn sm', onclick: () => run(() => api.autoPickNow(false), pickMsg) }, icon('speed-normal', 18), t('auto_now')),
      h('button', { class: 'btn tonal sm', onclick: () => run(() => api.autoPickNow(true), pickMsg) }, icon('renew', 18), t('auto_rescan')),
      dead.length > 0 && h('button', { class: 'btn tonal sm', onclick: () => run(() => api.setExcluded(dead.map((p) => p.id), true)) }, t('auto_excl_dead') + ` (${dead.length})`),
      h('button', { class: 'btn tonal sm', onclick: () => run(() => api.setExcluded(S.profiles.map((p) => p.id), false)) }, t('auto_incl_all')),
      h('button', { class: 'btn tonal sm', onclick: () => run(() => api.setExcluded(S.profiles.map((p) => p.id), true)) }, t('auto_excl_all'))),
    h('div', { class: 'memline' + (mem && mem.stale ? ' warn' : '') }, icon('database', 18),
      h('span', { class: 'grow' }, !mem ? t('auto_mem_none', { n: 10 }) : mem.stale ? t('auto_mem_stale') : t('auto_mem', { n: mem.count, top: mem.top[0], ago: fmtAgo(mem.at) })),
      mem && h('button', { class: 'btn text sm', onclick: () => run(() => api.autoForget()) }, t('auto_forget'))),
    h('div', { class: 'row', style: { marginTop: '6px' } }, h('button', { class: 'btn text sm', 'aria-expanded': autoAdvOpen, onclick: () => { autoAdvOpen = !autoAdvOpen; render(); } }, t('auto_params'), h('span', { class: 'chev-s', style: { transform: autoAdvOpen ? 'rotate(90deg)' : '' } }, icon('chevron-right', 18)))),
    h('div', { class: 'collapse' + (autoAdvOpen ? ' open' : '') }, h('div', { class: 'inner' },
    h('div', { class: 'setting', style: { marginTop: '8px', display: 'block' } }, h('div', { class: 't' }, t('auto_services')), h('div', { class: 'd', style: { marginBottom: '8px' } }, t('auto_services_d')),
      h('div', { class: 'flags', style: { marginBottom: 0 } }, services.map((svc) => h('button', { class: 'fchip' + (chosen.has(svc.url) ? ' on' : ''), style: { paddingLeft: '12px' },
        onclick: () => setS({ autoServices: chosen.has(svc.url) ? [...chosen].filter((u) => u !== svc.url) : [...chosen, svc.url] }) }, svc.name)))),
    h('div', { class: 'setting' }, h('div', { class: 'grow t' }, t('auto_top')), seg([[5, '5'], [10, '10'], [20, '20']], s.autoTop, (v) => setS({ autoTop: v }))),
    h('div', { class: 'setting' }, h('div', { class: 'grow t' }, t('auto_interval')),
      seg([[0, t('auto_never')], [5, t('auto_min', { n: 5 })], [10, t('auto_min', { n: 10 })], [30, t('auto_min', { n: 30 })]], s.autoInterval, (v) => setS({ autoInterval: v }))),
    setting(t('auto_failover'), t('auto_failover_d'), toggle(s.autoFailover, (v) => setS({ autoFailover: v }))))));
  return card;
}
function countryCounts() {
  const m = new Map();
  for (const p of S.profiles) { const c = flagCode(p.remarks); if (c) m.set(c, (m.get(c) || 0) + 1); }
  return m;
}
/** One compact button instead of a wall of flags; the list slides out only when asked for. */
function countryButton() {
  const m = countryCounts(); if (m.size < 2) return null;
  return h('div', { class: 'row gap' },
    countryFilter && h('button', { class: 'icon-btn sm', title: t('all'), onclick: () => { countryFilter = ''; render(); } }, icon('close', 18)),
    h('button', { class: 'btn tonal sm', 'aria-expanded': flagsOpen, onclick: () => { flagsOpen = !flagsOpen; render(); } },
      countryFilter ? [h('span', { class: 'f' }, flagEmoji(countryFilter)), countryName(countryFilter)] : [icon('public', 18), t('countries') + ` (${m.size})`],
      h('span', { class: 'chev-s', style: { transform: flagsOpen ? 'rotate(90deg)' : '' } }, icon('chevron-right', 18))));
}
function countryPanel() {
  const m = countryCounts(); if (m.size < 2) return null;
  const list = [...m].sort((a, b) => countryName(a[0]).localeCompare(countryName(b[0]), LANG));
  const pick = (c) => { countryFilter = c; flagsOpen = false; render(); };
  return h('div', { class: 'collapse' + (flagsOpen ? ' open' : '') }, h('div', { class: 'inner' }, h('div', { class: 'flags' },
    h('button', { class: 'fchip' + (!countryFilter ? ' on' : ''), onclick: () => pick('') }, t('all')),
    list.map(([c, n]) => h('button', { class: 'fchip' + (countryFilter === c ? ' on' : ''), onclick: () => pick(countryFilter === c ? '' : c) }, h('span', { class: 'f' }, flagEmoji(c)), countryName(c), ' ', n)))));
}
function pageServers() {
  if (!groupsSeeded) { groupsSeeded = true; const cur = sel(); openGroups.add(cur && cur.subscriptionId ? 'sub:' + cur.subscriptionId : 'manual'); }
  const s = S.settings, subs = S.subscriptions, manual = S.profiles.filter((p) => !p.subscriptionId);
  const blocks = subs.map((sb) => {
    const logo = sb.info && sb.info.logo ? h('img', { src: sb.info.logo, referrerpolicy: 'no-referrer', onerror: (e) => e.target.replaceWith((sb.title || '?')[0].toUpperCase()) }) : (sb.title || '?')[0].toUpperCase();
    return groupCard('sub:' + sb.id, sb.title || sb.url, logo, S.profiles.filter((p) => p.subscriptionId === sb.id), sb);
  });
  if (manual.length) blocks.push(groupCard('manual', t('manual'), icon('keep', 22), manual, null));
  const shown = blocks.filter(Boolean);
  return h('div', { class: 'page' }, h('h1', null, t('servers')), autoPanel(),
    h('div', { class: 'toolbar' },
      h('label', { class: 'field' }, icon('search', 20), h('input', { placeholder: t('search_servers'), value: serverFilter, oninput: (e) => { serverFilter = e.target.value.toLowerCase(); const pos = e.target.selectionStart; render(); const i = $('.field input'); i.focus(); i.setSelectionRange(pos, pos); } })),
      h('button', { class: 'btn', onclick: () => addSubDialog() }, icon('add', 20), t('add_sub')),
      h('button', { class: 'btn tonal', onclick: pasteImport }, icon('content-paste', 20), t('paste')),
      h('button', { class: 'icon-btn', title: t('import_file'), onclick: () => run(() => api.importFile(), (r) => r && t('imported', { n: r.added })) }, icon('upload-file')),
      h('button', { class: 'icon-btn', title: t('ping_tcp'), onclick: () => pingAll('tcp') }, icon('speed-normal')),
      h('button', { class: 'icon-btn', title: t('ping_real'), onclick: () => pingAll('real') }, icon('speed-2')),
      h('button', { class: 'icon-btn', title: t('refresh_all'), onclick: () => run(() => api.refreshAll(), t('refreshed')) }, icon('renew')),
      h('div', { class: 'progress-chip', id: 'ping-prog', style: { display: pingProgress ? 'inline-flex' : 'none' } }, h('span', { id: 'ping-prog-t' }, pingProgress ? t('testing_n', { d: pingProgress.done, t: pingProgress.total }) : ''),
        h('button', { class: 'icon-btn sm', title: t('stop'), onclick: () => api.cancelPing() }, icon('close', 18)))),
    h('div', { class: 'row wrap gap', style: { marginBottom: '12px' } }, h('span', { class: 'small muted', style: { fontWeight: 700 } }, t('srt_label')),
      seg([['default', t('srt_default')], ['ping', t('srt_ping')], ['name', t('srt_name')], ['country', t('srt_country')]], s.sortKey, (k) => setS({ sortKey: k })),
      s.sortKey !== 'default' && h('button', { class: 'icon-btn sm', style: { transform: s.sortDir === 'desc' ? 'scaleY(-1)' : '' }, title: s.sortDir === 'desc' ? 'Z → A' : 'A → Z', onclick: () => setS({ sortDir: s.sortDir === 'asc' ? 'desc' : 'asc' }) }, icon('sort', 20)), h('span', { class: 'grow' }), countryButton()),
    countryPanel(),
    shown.length ? shown : h('div', { class: 'empty' }, icon('servers'), h('div', { style: { fontWeight: 700, fontSize: '18px' } }, t('no_servers')), h('div', null, t('no_servers_hint'))));
}
async function pasteImport() { const r = await run(() => api.importClipboard()); if (r) r.total ? toast(t('imported', { n: r.added })) : toast(t('nothing_found'), true); }
async function pingAll(kind) { if (pingProgress) return; pingProgress = { done: 0, total: S.profiles.length }; const el = $('#ping-prog'); if (el) el.style.display = 'inline-flex'; await run(() => api.ping(null, kind)); }
/** Re-order the existing rows in place (no re-render) — used while results stream in. */
function resortDom() {
  if (page !== 'servers' || S.settings.sortKey === 'default') return;
  const idx = new Map(S.profiles.map((p) => [p.id, p]));
  document.querySelectorAll('.group-list').forEach((box) => {
    const rows = [...box.children], byId = new Map(rows.map((r) => [r.dataset.id, r]));
    sortProfiles(rows.map((r) => idx.get(r.dataset.id)).filter(Boolean)).forEach((p) => box.append(byId.get(p.id)));
  });
}

// ---- TESTS -------------------------------------------------------------------------------------
const SERVICES = [
  ['YouTube', 'https://www.youtube.com/generate_204', '#E8112D'], ['Google', 'https://www.google.com/generate_204', '#4285F4'], ['Telegram', 'https://web.telegram.org/', '#27A7E7'],
  ['Discord', 'https://discord.com/api/v9/gateway', '#5865F2'], ['ChatGPT', 'https://chatgpt.com/', '#10A37F'], ['Claude', 'https://claude.ai/', '#D97757'],
  ['Instagram', 'https://www.instagram.com/', '#D6249F'], ['WhatsApp', 'https://web.whatsapp.com/', '#25A244'], ['Netflix', 'https://www.netflix.com/', '#C8102E'],
  ['Spotify', 'https://open.spotify.com/', '#1AA34A'], ['Twitch', 'https://www.twitch.tv/', '#9146FF'], ['GitHub', 'https://github.com/', '#586069'],
  ['Steam', 'https://store.steampowered.com/', '#2A6FA8'], ['X', 'https://x.com/', '#4B5563'], ['TikTok', 'https://www.tiktok.com/', '#E11D48'], ['Cloudflare', 'https://www.cloudflare.com/cdn-cgi/trace', '#F38020'],
];
const allServices = () => [...SERVICES.map(([n, u, c]) => ({ name: n, url: u, color: c })), ...(S.settings.customTests || []).map((c) => ({ ...c, color: '#6B7280', custom: true }))];
const rate = (r) => (!r.ok || r.status >= 500 ? 'fail' : r.ttfbMs < 500 ? 'fast' : r.ttfbMs < 1200 ? 'mid' : 'bad');
function qNode(url) {
  const r = testResults[url];
  if (!r) return h('span', { class: 'q' }, t('q_idle'));
  if (r.busy) return h('span', { class: 'q busy' }, h('i', { class: 'dot' }), '…');
  const q = rate(r), tip = q === 'fail' ? t('tip_fail', { e: r.error || 'HTTP ' + r.status }) : `${t('tip_delay', { ms: r.ttfbMs })}\n${t('tip_detail', { c: r.connectMs + ' ' + t('ms'), t: r.tlsMs ? r.tlsMs + ' ' + t('ms') : '–', s: r.status })}`;
  return h('span', { class: 'q tip ' + q, 'data-tip': tip }, h('i', { class: 'dot' }), t('q_' + q));
}
function paintTest(url) { document.querySelectorAll('.test').forEach((c) => { if (c.dataset.url === url) { const old = c.querySelector('.q'); if (old) old.replaceWith(qNode(url)); } }); }
async function runTest(svc) {
  if (S.status.state !== 'up') return toast(t('tests_need'), true);
  testResults[svc.url] = { busy: true }; paintTest(svc.url);
  try { testResults[svc.url] = await api.testService(svc.url); }
  catch (e) { if (e.message === 'NOT_CONNECTED') { delete testResults[svc.url]; toast(t('tests_need'), true); } else testResults[svc.url] = { ok: false, error: e.message }; }
  paintTest(svc.url);
}
async function testAll() { const q = [...allServices()]; await Promise.all(Array.from({ length: 4 }, async () => { for (let x; (x = q.shift());) await runTest(x); })); }
function pageTests() {
  const up = S.status.state === 'up', list = allServices();
  const nameIn = h('input', { class: 'sel', placeholder: t('site_name') }), urlIn = h('input', { class: 'sel', placeholder: 'https://…' });
  const addSite = () => { const name = nameIn.value.trim(); let url = urlIn.value.trim(); if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url; try { new URL(url); } catch { return toast('URL?', true); } setS({ customTests: [...(S.settings.customTests || []), { name: name || new URL(url).hostname, url }] }); };
  return h('div', { class: 'page' }, h('h1', null, t('tests_title'), h('span', { class: 'sp' }), h('button', { class: 'btn', disabled: !up, onclick: testAll }, icon('speed-normal', 20), t('tests_all'))),
    h('div', { class: 'small muted', style: { margin: '-8px 4px 14px' } }, t('tests_hint')),
    !up && h('div', { class: 'banner' }, icon('info'), h('div', null, t('tests_need'))),
    h('div', { class: 'tgrid' }, list.map((svc) => h('button', { class: 'test', 'data-url': svc.url, disabled: !up, onclick: () => runTest(svc) },
      h('div', { class: 'av', style: { background: svc.color } }, svc.name[0].toUpperCase()),
      h('div', { class: 'grow' }, h('div', { class: 'ell', style: { fontWeight: 700 } }, svc.name), qNode(svc.url)),
      svc.custom && h('span', { class: 'icon-btn sm del', role: 'button', title: t('delete'), onclick: (e) => { e.stopPropagation(); setS({ customTests: S.settings.customTests.filter((c) => c.url !== svc.url) }); } }, icon('close', 16))))),
    h('h2', null, t('custom_site')),
    h('div', { class: 'row gap wrap' }, h('label', { class: 'field', style: { width: '200px' } }, nameIn), h('label', { class: 'field grow' }, urlIn), h('button', { class: 'btn', onclick: addSite }, icon('add', 20), t('add_site'))),
    h('div', { class: 'small muted', style: { margin: '16px 4px 0' } }, t('tests_note')));
}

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
    S.env.platform === 'win32' && !S.env.processRules && apps.length > 0 && h('div', { class: 'banner' }, icon('info'), h('div', { class: 'grow' }, t('apps_need_admin'), h('div', { class: 'row gap', style: { marginTop: '10px' } }, h('button', { class: 'btn sm', onclick: () => run(() => api.relaunchAdmin()) }, t('admin_restart'))))),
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
      setting(t('eco_title'), t('eco_desc'), toggle(s.eco, toggleEco)),
      setting(t('autostart'), S.env.platform === 'win32' ? t('autostart_d') : null, toggle(s.autoStart, async (v) => { const r = await setS({ autoStart: v }); if (r && r.autostart) toast(t(r.autostart === 'task' ? 'autostart_task' : r.autostart === 'login-item' ? 'autostart_item' : 'autostart_off')); })),
      S.env.platform === 'win32' && setting(t('admin_row'), (S.env.isAdmin ? t('admin_now') : t('admin_not')) + '. ' + t('admin_row_d'), h('div', { class: 'row gap wrap', style: { justifyContent: 'flex-end' } },
        !S.env.isAdmin && h('button', { class: 'btn tonal sm', onclick: () => run(() => api.relaunchAdmin()) }, t('admin_restart')),
        h('button', { class: 'btn tonal sm', onclick: () => run(() => api.createShortcut(), t('admin_shortcut_done')) }, t('admin_shortcut')))),
      setting(t('upd_auto'), t('upd_auto_d'), toggle(s.autoCheckUpdates, (v) => setS({ autoCheckUpdates: v }))),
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
      h('button', { class: 'btn tonal', onclick: () => run(async () => { const r = await api.checkUpdate(); if (!r) toast(t('upd_latest')); }) }, icon('renew', 20), t('upd_check')),
      h('button', { class: 'btn tonal', onclick: () => api.openExternal('https://github.com/Samoilik7/Chumpy-Desktop') }, t('open_gh'))));
}

// ---- dialogs / palette -------------------------------------------------------------------------
function modal(node, dismiss = true) { const root = $('#modal-root'); const close = () => root.replaceChildren(); const scrim = h('div', { class: 'scrim', onmousedown: (e) => { if (dismiss && e.target === scrim) close(); } }, node); root.replaceChildren(scrim); return close; }
function confirmDialog(title, body, onYes, yesLabel) {
  const close = modal(h('div', { class: 'dialog' }, h('h3', null, title), h('p', { class: 'muted sel' }, body), h('div', { class: 'acts' }, h('button', { class: 'btn text', onclick: () => close() }, t('cancel')), h('button', { class: 'btn', onclick: () => { close(); onYes(); } }, yesLabel || 'OK'))));
}
function adminDialog() {
  const close = modal(h('div', { class: 'dialog' }, h('h3', null, t('admin_title')), h('p', { class: 'muted' }, t('admin_body')),
    h('div', { class: 'acts', style: { flexWrap: 'wrap' } }, h('button', { class: 'btn text', onclick: () => close() }, t('not_now')),
      h('button', { class: 'btn tonal', onclick: () => run(() => api.createShortcut(), t('admin_shortcut_done')) }, t('admin_shortcut')),
      h('button', { class: 'btn', onclick: () => { close(); run(() => api.relaunchAdmin()); } }, t('admin_restart')))));
}
function updateDialog(u) {
  const body = h('div', null, h('p', { class: 'muted' }, t('upd_body', { v: u.version, c: S.env.version })), u.notes && h('pre', { class: 'notes sel' }, u.notes));
  const acts = h('div', { class: 'acts', style: { flexWrap: 'wrap' } });
  const close = modal(h('div', { class: 'dialog' }, h('h3', null, t('upd_title')), body, acts));
  const install = async () => {
    acts.replaceChildren(); body.append(h('div', { class: 'bar' }, h('i', { id: 'upd-bar', style: { width: '0%' } })), h('div', { class: 'small muted', id: 'upd-pct', style: { marginTop: '6px' } }, t('upd_dl', { p: 0 })));
    const r = await run(() => api.installUpdate());
    if (r) toast(t({ installer: 'upd_installer', folder: 'upd_folder', dmg: 'upd_folder', page: 'upd_page' }[r.opened] || 'upd_folder'));
    close();
  };
  acts.append(h('button', { class: 'btn text', onclick: () => { close(); run(() => api.skipVersion(u.version)); } }, t('upd_skip')), h('button', { class: 'btn text', onclick: () => close() }, t('upd_no')), h('button', { class: 'btn', onclick: install }, t('upd_yes')));
}
async function toggleEco(v) {
  await setS({ eco: v }); toast(t(v ? 'eco_on' : 'eco_off'));
  S = await api.state(); applyTheme(); render();
  if (S.env.restartForEco) confirmDialog(t('eco_restart_t'), t('eco_restart_b'), () => run(() => api.restart()), t('restart_now'));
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
    { label: t('eco_title'), ic: 'eco', run: () => toggleEco(!S.settings.eco) },
    { label: t('auto_title'), ic: 'renew', run: () => setS({ autoSelect: !S.settings.autoSelect }) },
    { label: t('tests_all'), ic: 'leak-add', run: () => { go('tests'); testAll(); } },
    { label: t('upd_check'), ic: 'download', run: () => run(async () => { const r = await api.checkUpdate(); if (!r) toast(t('upd_latest')); }) },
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
  else if (e.altKey && /^[1-7]$/.test(e.key)) { e.preventDefault(); go(NAV[+e.key - 1][0]); }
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
  if (st.state === 'up' && was !== 'up') { session = { up: 0, down: 0 }; history.length = 0; testResults = {}; }
  if (st.state !== 'connecting') autoProgress = null;
  if (st.state === 'down') speed = { up: 0, down: 0 };
  if (page === 'home' || page === 'tests') render();
});
api.onState((s) => { const keepStatus = S.status; S = s; S.status = keepStatus.since > s.status.since ? keepStatus : s.status; applyTheme(); renderRail(); render(); });
api.onPingBatch((batch) => {
  const idx = new Map(S.profiles.map((p) => [p.id, p]));
  for (const [id, ms] of batch) {
    const p = idx.get(id); if (p) p.ping = ms;
    if (page === 'servers') { const el = document.querySelector(`[data-ping="${CSS.escape(id)}"]`); if (el) { el.textContent = pingText(ms); el.className = 'ping ' + pingClass(ms); } }
  }
  if (S.settings.sortKey === 'ping' && !resortTimer) resortTimer = setTimeout(() => { resortTimer = null; resortDom(); }, 1500);   // live re-order, throttled
});
api.onPingProgress((p) => {
  pingProgress = p; const el = $('#ping-prog');
  if (el) { el.style.display = p ? 'inline-flex' : 'none'; if (p) setText('ping-prog-t', t('testing_n', { d: p.done, t: p.total })); }
  if (!p) { clearTimeout(resortTimer); resortTimer = null; resortDom(); if (page === 'servers') render(); }
});
api.onAutoProgress((p) => { autoProgress = p; if (page === 'home') setText('state-text', autoText(p)); });
api.onAutoSwitched((e) => { testResults = {}; toast(t('auto_switched', { to: e.to, r: t('r_' + e.reason) })); });
api.onUpdate((u) => updateDialog(u));
api.onUpdateProgress((f) => { const b = document.getElementById('upd-bar'); if (b) b.style.width = Math.round(f * 100) + '%'; setText('upd-pct', t('upd_dl', { p: Math.round(f * 100) })); });
api.onLog((l) => { logs.push(l); if (logs.length > 1000) logs.shift(); if (page === 'logs') { const box = $('.logbox'); if (box) { const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30; renderLogLines(box); if (stick) box.scrollTop = box.scrollHeight; } } });
api.onDeepLink((url) => confirmDialog(t('confirm_sub_t'), url, async () => { const id = await run(() => api.addSub(url), t('refreshed')); if (id) { openGroups.add('sub:' + id); go('servers'); } }, t('add')));
setInterval(() => { if (page === 'home' && S.status.state === 'up') setText('timer', fmtDur(Date.now() - S.status.since)); }, 1000);
addEventListener('resize', () => { if (page === 'home' || page === 'stats') drawCharts(); });

// ---- boot ----------------------------------------------------------------------------------------
api.state().then((s) => { S = s; applyTheme(); renderRail(); render(); });
