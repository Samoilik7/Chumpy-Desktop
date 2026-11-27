'use strict';
// Share-link parsers: vmess:// vless:// trojan:// ss:// socks:// hysteria2://
// Port of Chumpy (Android) LinkParsers.kt, itself derived from v2rayNG's fmt/ package (Apache-2.0).

const crypto = require('crypto');

const blank = (type) => ({
  id: '', subscriptionId: null, type, remarks: '', server: '', port: 0,
  password: '', method: '', username: '', flow: '',
  network: 'tcp', headerType: '', host: '', path: '', seed: '', mode: '',
  serviceName: '', authority: '', xhttpExtra: '',
  security: '', sni: '', alpn: '', fingerprint: '', allowInsecure: false,
  publicKey: '', shortId: '', spiderX: '',
  obfsPassword: '', portHopping: '', portHoppingInterval: '',
  sourceLink: '', rawOutbound: null,
});

function b64decode(s) {
  if (!s) return '';
  let t = s.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  while (t.length % 4) t += '=';
  try { return Buffer.from(t, 'base64').toString('utf8'); } catch { return ''; }
}
const looksB64 = (s) => /^[A-Za-z0-9+/_=\-\s]+$/.test(s) && s.length >= 8;

function dec(s) { try { return decodeURIComponent((s || '').replace(/\+/g, '%20')); } catch { return s || ''; } }
function parsePort(p) { const n = parseInt(p, 10); return n >= 1 && n <= 65535 ? n : 0; }

/** URL parsing that tolerates what panels emit (IPv6, empty userinfo, odd fragments). */
function parseUri(raw) {
  const m = /^([a-z0-9+.-]+):\/\/(?:([^@/?#]*)@)?(\[[^\]]+\]|[^:/?#]*)(?::(\d+))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(raw);
  if (!m) return null;
  const query = {};
  (m[6] || '').split('&').forEach((kv) => {
    if (!kv) return;
    const i = kv.indexOf('=');
    const k = dec(i < 0 ? kv : kv.slice(0, i));
    if (!(k in query)) query[k] = i < 0 ? '' : dec(kv.slice(i + 1));
  });
  return {
    scheme: m[1].toLowerCase(), userinfo: m[2] != null ? dec(m[2]) : '', rawUserinfo: m[2] || '',
    host: (m[3] || '').replace(/^\[|\]$/g, ''), port: parsePort(m[4]), path: m[5] || '',
    query, fragment: m[7] != null ? dec(m[7]) : '',
  };
}

function applyQuery(p, q) {
  p.network = q.type || 'tcp';
  p.headerType = q.headerType || '';
  p.host = q.host || '';
  p.path = q.path || '';
  p.seed = q.seed || '';
  p.mode = q.mode || '';
  p.serviceName = q.serviceName || '';
  p.authority = q.authority || '';
  p.xhttpExtra = q.extra || '';
  p.security = q.security === 'tls' || q.security === 'reality' ? q.security : '';
  p.allowInsecure = ['insecure', 'allowInsecure', 'allow_insecure'].some((k) => q[k] === '1');
  p.sni = q.sni || '';
  p.fingerprint = q.fp || '';
  p.alpn = q.alpn || '';
  p.publicKey = q.pbk || '';
  p.shortId = q.sid || '';
  p.spiderX = q.spx || '';
  p.flow = q.flow || '';
  return p;
}

function parseVmess(str) {
  const body = str.slice('vmess://'.length);
  if (body.split('#')[0].includes('@')) {
    const u = parseUri(str);
    if (!u) return null;
    const p = blank('vmess');
    Object.assign(p, { remarks: u.fragment, server: u.host, port: u.port, password: u.userinfo, method: 'auto' });
    return applyQuery(p, u.query);
  }
  let j;
  try { j = JSON.parse(b64decode(body.split('#')[0])); } catch { return null; }
  const f = (k) => (j[k] == null ? '' : String(j[k]));
  if (!f('add') || !f('id')) return null;
  const p = blank('vmess');
  Object.assign(p, {
    remarks: f('ps'), server: f('add'), port: parsePort(f('port')), password: f('id'),
    method: f('scy') || 'auto', network: f('net') || 'tcp', headerType: f('type'),
    host: f('host'), path: f('path'), security: f('tls') === 'tls' ? 'tls' : '',
    sni: f('sni'), alpn: f('alpn'), fingerprint: f('fp'), allowInsecure: f('insecure') === '1',
  });
  if (p.network === 'kcp' || p.network === 'mkcp') p.seed = f('path');
  if (p.network === 'grpc') Object.assign(p, { mode: f('type'), serviceName: f('path'), authority: f('host') });
  return p;
}

function parseVless(str) {
  const u = parseUri(str);
  if (!u) return null;
  const p = blank('vless');
  Object.assign(p, { remarks: u.fragment, server: u.host, port: u.port, password: u.userinfo, method: u.query.encryption || 'none' });
  return applyQuery(p, u.query);
}

function parseTrojan(str) {
  const u = parseUri(str);
  if (!u) return null;
  const p = blank('trojan');
  Object.assign(p, { remarks: u.fragment, server: u.host, port: u.port, password: u.userinfo });
  applyQuery(p, u.query);
  if (!p.security) p.security = 'tls'; // trojan is TLS unless told otherwise
  return p;
}

function parseShadowsocks(str) {
  let rest = str.slice('ss://'.length);
  let remarks = '';
  const hash = rest.indexOf('#');
  if (hash >= 0) { remarks = dec(rest.slice(hash + 1)); rest = rest.slice(0, hash); }
  const qm = rest.indexOf('?');
  if (qm >= 0) rest = rest.slice(0, qm);
  let method, password, host, port;
  if (rest.includes('@')) { // SIP002: base64(method:pass)@host:port  or  method:pass@host:port
    const at = rest.lastIndexOf('@');
    let info = rest.slice(0, at);
    const hp = rest.slice(at + 1);
    info = info.includes(':') ? dec(info) : b64decode(info);
    const c = info.indexOf(':');
    method = info.slice(0, c); password = info.slice(c + 1);
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)/.exec(hp.replace(/\/$/, ''));
    if (!m) return null;
    host = m[1].replace(/^\[|\]$/g, ''); port = parsePort(m[2]);
  } else { // legacy: base64(method:pass@host:port)
    const d = b64decode(rest.replace(/\/$/, ''));
    const m = /^([^:]+):(.*)@(\[[^\]]+\]|[^:@]+):(\d+)$/s.exec(d);
    if (!m) return null;
    method = m[1]; password = m[2]; host = m[3].replace(/^\[|\]$/g, ''); port = parsePort(m[4]);
  }
  const p = blank('shadowsocks');
  Object.assign(p, { remarks, server: host, port, method, password });
  return p;
}

function parseSocks(str) {
  const u = parseUri(str.replace(/^socks:\/\//i, 'socks5://'));
  if (!u) return null;
  const p = blank('socks');
  let user = '', pass = '';
  if (u.rawUserinfo) {
    if (u.rawUserinfo.includes(':')) { const c = u.userinfo.indexOf(':'); user = u.userinfo.slice(0, c); pass = u.userinfo.slice(c + 1); }
    else { const d = b64decode(u.rawUserinfo); const c = d.indexOf(':'); if (c > 0) { user = d.slice(0, c); pass = d.slice(c + 1); } }
  }
  Object.assign(p, { remarks: u.fragment, server: u.host, port: u.port, username: user, password: pass });
  return p;
}

function parseHysteria2(str) {
  const u = parseUri(str.replace(/^hy2:\/\//i, 'hysteria2://'));
  if (!u) return null;
  const p = blank('hysteria2');
  Object.assign(p, {
    remarks: u.fragment, server: u.host, port: u.port || 443, password: u.userinfo,
    network: 'hysteria', security: 'tls', sni: u.query.sni || '', alpn: u.query.alpn || 'h3',
    allowInsecure: u.query.insecure === '1', obfsPassword: u.query['obfs-password'] || '',
    portHopping: u.query.mport || '',
  });
  return p;
}

/** Returns a draft profile (no id) or null when the line is not a link of ours. */
function parse(link) {
  const raw = String(link || '').replace(/^\uFEFF/, '').trim();
  const i = raw.indexOf('://');
  if (i <= 0) return null;
  const s = raw.slice(0, i).toLowerCase();
  const norm = s + raw.slice(i);
  let p = null;
  try {
    if (s === 'vmess') p = parseVmess(norm);
    else if (s === 'vless') p = parseVless(norm);
    else if (s === 'trojan') p = parseTrojan(norm);
    else if (s === 'ss') p = parseShadowsocks(norm);
    else if (s === 'socks' || s === 'socks5') p = parseSocks(norm);
    else if (s === 'hy2' || s === 'hysteria2') p = parseHysteria2(norm);
  } catch { return null; }
  if (!p || !p.server || !(p.port >= 1 && p.port <= 65535)) return null;
  if (['vmess', 'vless', 'trojan'].includes(p.type) && !p.password) return null;
  if (p.type === 'shadowsocks' && (!p.method || !p.password)) return null;
  p.sourceLink = raw;
  return p;
}

/** Wrap an Xray JSON outbound (from a panel's JSON subscription) as a profile. */
function fromXrayOutbound(ob, remarks) {
  const s = ob.settings || {};
  const vnext = s.vnext && s.vnext[0];
  const srv = s.servers && s.servers[0];
  const server = (vnext && vnext.address) || s.address || (srv && srv.address) || '';
  const port = (vnext && vnext.port) || s.port || (srv && srv.port) || 0;
  if (!server) return null;
  const known = ['vmess', 'vless', 'trojan', 'shadowsocks', 'socks', 'hysteria'];
  if (!known.includes(ob.protocol)) return null;
  const p = blank(ob.protocol === 'hysteria' ? 'hysteria2' : ob.protocol);
  Object.assign(p, { remarks: remarks || '', server, port, rawOutbound: ob });
  return p;
}

const stableId = (p) => crypto.createHash('sha1')
  .update([p.type, p.server, p.port, p.password, p.network, p.path, p.sni, p.publicKey, p.serviceName].join('|'))
  .digest('hex').slice(0, 16);

module.exports = { parse, parseUri, blank, b64decode, looksB64, fromXrayOutbound, stableId };
