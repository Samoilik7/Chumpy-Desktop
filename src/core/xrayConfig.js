'use strict';
// Profile -> Xray JSON. Port of Chumpy's OutboundBuilder.kt / XrayConfigBuilder.kt,
// reshaped for desktop: local SOCKS+HTTP inbounds, optional TUN, and a stats API inbound.

const PROXY = 'proxy', DIRECT = 'direct', BLOCK = 'block';
const DEFAULT_TEST_URL = 'https://www.gstatic.com/generate_204';

const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

function settings(p) {
  const base = { address: p.server, port: p.port, level: 8 };
  switch (p.type) {
    case 'vmess': return { ...base, id: p.password, security: p.method || 'auto' };
    case 'vless': return { ...base, id: p.password, encryption: p.method || 'none', ...(p.flow && { flow: p.flow }) };
    case 'trojan': return { ...base, password: p.password, ...(p.flow && { flow: p.flow }) };
    case 'shadowsocks': return { ...base, method: p.method, password: p.password };
    case 'socks': case 'http':
      return { ...base, ...(p.username && { user: p.username }), ...(p.password && { pass: p.password }) };
    case 'hysteria2': return { version: 2, address: p.server, port: p.port };
    default: throw new Error(`Unsupported protocol: ${p.type}`);
  }
}

function tlsSettings(p) {
  const s = {};
  if (p.sni) s.serverName = p.sni;
  if (p.allowInsecure) s.allowInsecure = true;
  if (p.fingerprint) s.fingerprint = p.fingerprint;
  let alpn = list(p.alpn);
  if (!alpn.length && p.type === 'hysteria2') alpn = ['h3'];
  if (alpn.length) s.alpn = alpn;
  return s;
}

function realitySettings(p) {
  const s = { publicKey: p.publicKey, show: false };
  if (p.sni) s.serverName = p.sni;
  if (p.fingerprint) s.fingerprint = p.fingerprint;
  if (p.shortId) s.shortId = p.shortId;
  if (p.spiderX) s.spiderX = p.spiderX;
  return s;
}

function transport(p) {
  const hosts = list(p.host);
  switch (p.network) {
    case 'tcp': case 'raw':
      if (p.headerType !== 'http') return null;
      return ['tcpSettings', { header: { type: 'http', request: {
        ...(hosts.length && { headers: { Host: hosts } }), path: [p.path || '/'] } } }];
    case 'kcp': case 'mkcp':
      return ['kcpSettings', { header: { type: p.headerType || 'none' }, ...(p.seed && { seed: p.seed }) }];
    case 'ws': case 'websocket':
      return ['wsSettings', { path: p.path, ...(p.host && { host: p.host }) }];
    case 'httpupgrade':
      return ['httpupgradeSettings', { path: p.path, ...(p.host && { host: p.host }) }];
    case 'grpc':
      return ['grpcSettings', { serviceName: p.serviceName, ...(p.authority && { authority: p.authority }),
        ...(p.mode === 'multi' && { multiMode: true }) }];
    case 'xhttp': case 'splithttp': {
      let extra; try { extra = p.xhttpExtra ? JSON.parse(p.xhttpExtra) : undefined; } catch { /* ignore bad blob */ }
      return ['xhttpSettings', { ...(p.host && { host: p.host }), path: p.path, mode: p.mode || 'auto', ...(extra && { extra }) }];
    }
    default: return null;
  }
}

function finalMask(p) {
  const udp = [];
  if (p.obfsPassword) udp.push({ type: 'salamander', settings: { password: p.obfsPassword } });
  if (p.portHopping) udp.push({ type: 'udphop', settings: { mode: 'intervalremote',
    interval: p.portHoppingInterval || '30', remotePorts: p.portHopping } });
  return udp.length ? { udp } : null;
}

function streamSettings(p) {
  const network = p.type === 'hysteria2' ? 'hysteria' : (p.network || 'tcp');
  const s = { network };
  if (p.security === 'tls') { s.security = 'tls'; s.tlsSettings = tlsSettings(p); }
  else if (p.security === 'reality') { s.security = 'reality'; s.realitySettings = realitySettings(p); }
  else if (p.type === 'hysteria2') { s.security = 'tls'; s.tlsSettings = tlsSettings(p); }
  const t = transport(p);
  if (t) s[t[0]] = t[1];
  if (p.type === 'hysteria2') {
    s.hysteriaSettings = { version: 2, auth: p.password };
    const fm = finalMask(p); if (fm) s.finalmask = fm;
  }
  return Object.keys(s).length > 1 || !['tcp', 'raw'].includes(network) ? s : null;
}

function buildOutbound(p, tag = PROXY) {
  if (p.rawOutbound) return { ...p.rawOutbound, tag }; // panel-supplied JSON outbound, kept verbatim
  const ob = { tag, protocol: p.type === 'hysteria2' ? 'hysteria' : p.type, settings: settings(p) };
  const ss = streamSettings(p);
  if (ss) ob.streamSettings = ss;
  ob.mux = { enabled: false };
  return ob;
}

// ---- routing -----------------------------------------------------------------------------

// One bypass region = its sites and addresses go direct, the rest rides the proxy.
const REGIONS = {
  ru: { name: 'Russia', geoip: ['ru'], tld: ['ru', 'su', 'xn--p1ai', 'xn--p1acf'], geosite: ['category-ru'] },
  cn: { name: 'China', geoip: ['cn'], tld: ['cn'], geosite: ['cn'] },
  ir: { name: 'Iran', geoip: ['ir'], tld: ['ir'], geosite: ['category-ir'] },
  af: { name: 'Afghanistan', geoip: [], tld: ['af'], geosite: [] },
  id: { name: 'Indonesia', geoip: [], tld: ['id'], geosite: [] },
  tr: { name: 'Türkiye', geoip: [], tld: ['tr'], geosite: [] },
  br: { name: 'Brazil', geoip: [], tld: ['br'], geosite: [] },
};

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
const IPV6 = /^[0-9A-Fa-f:.]+(\/\d{1,3})?$/;
const isIp = (e) => IPV4.test(e) || (e.includes(':') && IPV6.test(e));

/** User's list entries -> {domain:[], ip:[]} in the core's own spellings. */
function splitEntries(entries) {
  const domain = [], ip = [];
  for (const raw of entries || []) {
    const e = String(raw).trim(); if (!e) continue;
    const l = e.toLowerCase();
    if (l.startsWith('geoip:')) ip.push(e);
    else if (l.startsWith('geosite:')) domain.push(e);
    else if (l.startsWith('ext:')) (l.split(':')[1] || '').includes('geoip') ? ip.push(e) : domain.push(e);
    else if (/^(domain|full|regexp|keyword|dotless):/.test(l)) domain.push(e);
    else if (isIp(e)) ip.push(e);
    else domain.push(`domain:${e}`);
  }
  return { domain: [...new Set(domain)], ip: [...new Set(ip)] };
}

function customRules(custom, opts, rules) {
  const out = [];
  for (const [key, outboundTag] of [['block', BLOCK], ['direct', DIRECT], ['proxy', PROXY]]) {
    const { domain, ip } = splitEntries(custom && custom[key]);
    if (domain.length) out.push({ type: 'field', domain, outboundTag });
    if (ip.length) out.push({ type: 'field', ip, outboundTag });
  }
  // Per-process rules (Windows/Linux builds of the core): { process: ['chrome.exe'], action: 'direct'|'proxy'|'block' }
  // Needs a core that may look up process names: on Windows only when elevated (otherwise it logs
  // "Unables to find local process name: Access is denied" for every connection), so the caller opts in.
  for (const r of (opts && opts.processRules ? (custom && custom.apps) || [] : [])) {
    if (r.process && r.action) out.push({ type: 'field', process: [r.process], outboundTag: r.action === 'block' ? BLOCK : r.action });
  }
  return out.concat(rules || []);
}

function routing(mode, custom, opts) {
  const rules = [];
  rules.push({ type: 'field', inboundTag: ['api'], outboundTag: 'api' });
  rules.push({ type: 'field', protocol: ['bittorrent'], outboundTag: opts.blockTorrent ? BLOCK : PROXY });
  rules.push(...customRules(custom, opts));
  if (opts.bypassLan !== false) {
    rules.push({ type: 'field', ip: ['geoip:private'], outboundTag: DIRECT });
    rules.push({ type: 'field', domain: ['full:localhost', 'domain:local', 'domain:lan'], outboundTag: DIRECT });
  }
  const region = REGIONS[mode];
  if (region) {
    const domain = [...region.geosite.map((g) => `geosite:${g}`), ...region.tld.map((t) => `regexp:.*\\.${t}$`)];
    rules.push({ type: 'field', domain, outboundTag: DIRECT });
    if (region.geoip.length) rules.push({ type: 'field', ip: region.geoip.map((g) => `geoip:${g}`), outboundTag: DIRECT });
  }
  rules.push({ type: 'field', network: 'tcp,udp', outboundTag: PROXY });
  return { domainStrategy: region ? 'IPIfNonMatch' : 'AsIs', rules };
}

const sniffing = { enabled: true, destOverride: ['http', 'tls', 'quic'] };

/**
 * @param {object} profile
 * @param {object} o { mode, tun, socksPort, httpPort, apiPort, custom, dns, bypassLan, blockTorrent, logLevel, tunName }
 */
function buildFull(profile, o = {}) {
  const socksPort = o.socksPort || 10808, httpPort = o.httpPort || 10809, apiPort = o.apiPort || 10813;
  const listen = o.allowLan ? '0.0.0.0' : '127.0.0.1';
  const inbounds = [
    { tag: 'socks', listen, port: socksPort, protocol: 'socks',
      settings: { auth: 'noauth', udp: true, userLevel: 8 }, sniffing },
    { tag: 'http', listen, port: httpPort, protocol: 'http', settings: { userLevel: 8 }, sniffing },
    { tag: 'api', listen: '127.0.0.1', port: apiPort, protocol: 'dokodemo-door', settings: { address: '127.0.0.1' } },
  ];
  if (o.tun) {
    inbounds.push({ tag: 'tun', port: 0, protocol: 'tun',
      settings: { name: o.tunName || 'chumpy0', MTU: 1500, userLevel: 8 }, sniffing });
  }
  const dns = (o.dns && o.dns.length ? o.dns : ['1.1.1.1', '8.8.8.8']);
  const outbounds = [
    buildOutbound(profile, PROXY),
    { tag: DIRECT, protocol: 'freedom', settings: { domainStrategy: 'UseIP' } },
    { tag: BLOCK, protocol: 'blackhole', settings: { response: { type: 'http' } } },
  ];
  // TUN: the core's own sockets (to the server, and "direct" traffic) must leave through the
  // physical NIC, or they would loop back into the tunnel.
  if (o.tun && o.bindInterface) {
    for (const ob of outbounds.slice(0, 2)) {
      ob.streamSettings = { ...(ob.streamSettings || {}), sockopt: { interface: o.bindInterface } };
    }
  }
  return {
    stats: {},
    api: { tag: 'api', services: ['StatsService'] },
    log: { access: 'none', loglevel: o.logLevel || 'warning' },
    policy: {
      levels: { 8: { handshake: 4, connIdle: 300, uplinkOnly: 1, downlinkOnly: 1, statsUserUplink: true, statsUserDownlink: true } },
      system: { statsOutboundUplink: true, statsOutboundDownlink: true },
    },
    inbounds,
    outbounds,
    routing: routing(o.mode || 'global', o.custom, o),
    dns: { servers: ['localhost', ...dns] },
  };
}

/** Bare one-outbound document for a real-delay test through a temporary core. */
function buildTest(profile, socksPort) {
  return {
    log: { loglevel: 'warning' },
    inbounds: [{ tag: 'in', listen: '127.0.0.1', port: socksPort, protocol: 'socks', settings: { auth: 'noauth', udp: false } }],
    outbounds: [buildOutbound(profile, PROXY)],
    routing: { domainStrategy: 'AsIs', rules: [{ type: 'field', inboundTag: ['in'], outboundTag: PROXY }] },
  };
}

module.exports = { buildFull, buildTest, buildOutbound, REGIONS, splitEntries, DEFAULT_TEST_URL };
