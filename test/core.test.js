'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/core/links');
const X = require('../src/core/xrayConfig');
const S = require('../src/core/subscription');

const b64 = (s) => Buffer.from(s).toString('base64');

test('vless reality link', () => {
  const p = L.parse('vless://uuid@example.com:443?type=tcp&security=reality&pbk=K&sid=ab&sni=x.com&fp=chrome&flow=xtls-rprx-vision#My%20Node');
  assert.equal(p.type, 'vless'); assert.equal(p.remarks, 'My Node'); assert.equal(p.security, 'reality');
  const ob = X.buildOutbound(p);
  assert.equal(ob.streamSettings.realitySettings.publicKey, 'K');
  assert.equal(ob.settings.flow, 'xtls-rprx-vision');
});
test('vmess json link + ws transport', () => {
  const p = L.parse('vmess://' + b64(JSON.stringify({ add: 'a.com', port: '443', id: 'u', net: 'ws', tls: 'tls', path: '/p', ps: 'v' })));
  assert.equal(p.network, 'ws');
  assert.equal(X.buildOutbound(p).streamSettings.wsSettings.path, '/p');
});
test('shadowsocks SIP002 and legacy', () => {
  assert.equal(L.parse('ss://' + b64('aes-256-gcm:pw') + '@1.2.3.4:8388#a').method, 'aes-256-gcm');
  assert.equal(L.parse('ss://' + b64('chacha20-ietf-poly1305:pw@1.2.3.4:8388')).server, '1.2.3.4');
});
test('trojan defaults to tls; hysteria2 carries obfs', () => {
  assert.equal(L.parse('trojan://pw@h.com:443').security, 'tls');
  const h = L.parse('hy2://pw@h.com:8443?sni=h.com&obfs-password=x');
  assert.equal(X.buildOutbound(h).streamSettings.finalmask.udp[0].type, 'salamander');
});
test('garbage and incomplete links are rejected', () => {
  for (const bad of ['', 'hello', 'vless://@:443', 'vless://u@host:99999', 'ss://x', 'http://x.com']) assert.equal(L.parse(bad), null, bad);
});
test('subscription body: base64 with #meta lines, plain, JSON', () => {
  const body = b64('#profile-title: base64:' + b64('Тест') + '\nvless://u@a.com:443?security=tls#A\ntrojan://pw@b.com:443#B');
  const r = S.parseBody(body);
  assert.equal(r.profiles.length, 2); assert.equal(S.decodeText(r.meta['profile-title']), 'Тест');
  const j = S.parseBody(JSON.stringify([{ remarks: 'J', outbounds: [{ tag: 'proxy', protocol: 'vless', settings: { vnext: [{ address: 'z.com', port: 443, users: [{ id: 'u' }] }] } }, { protocol: 'freedom' }] }]));
  assert.equal(j.profiles[0].server, 'z.com');
  assert.equal(X.buildOutbound(j.profiles[0]).tag, 'proxy');
});
test('userinfo header and deep link', () => {
  assert.deepEqual(S.parseUserInfo('upload=1; download=2; total=3; expire=4'), { upload: 1, download: 2, total: 3, expire: 4 });
  assert.equal(S.fromDeepLink('chumpy://add/https://s.example.com/t?format=xray'), 'https://s.example.com/t?format=xray');
  assert.equal(S.fromDeepLink('chumpy://add/javascript:alert(1)'), null);
});
test('full config: inbounds, routing order, region bypass, custom rules, TUN binding', () => {
  const p = L.parse('vless://u@example.com:443?security=tls#n');
  const c = X.buildFull(p, { mode: 'ru', tun: true, bindInterface: 'Ethernet', custom: { direct: ['example.org'], block: ['geosite:ads'] } });
  assert.deepEqual(c.inbounds.map((i) => i.tag), ['socks', 'http', 'api', 'tun']);
  assert.equal(c.routing.rules[0].outboundTag, 'api');
  assert.equal(c.routing.rules.at(-1).outboundTag, 'proxy');
  assert.ok(c.routing.rules.some((r) => (r.ip || []).includes('geoip:ru') && r.outboundTag === 'direct'));
  assert.ok(c.routing.rules.some((r) => (r.domain || []).includes('domain:example.org')));
  assert.equal(c.outbounds[1].streamSettings.sockopt.interface, 'Ethernet');
  const plain = X.buildFull(p, {});
  assert.ok(!plain.inbounds.some((i) => i.tag === 'tun'));
  assert.equal(plain.inbounds[0].listen, '127.0.0.1');
});

// ---- socks probe against a fake SOCKS5 server --------------------------------------------------
const net = require('net');
const http = require('http');
const { probe } = require('../src/core/socksProbe');
const U = require('../src/core/updater');
const A = require('../src/core/autoSelect');

function fakeSocks(onTarget) {
  return net.createServer((c) => {
    c.once('data', () => {
      c.write(Buffer.from([5, 0]));
      c.once('data', (d) => {
        const hl = d[4], host = d.toString('utf8', 5, 5 + hl), port = d.readUInt16BE(5 + hl);
        onTarget(host, port);
        const up = net.connect(port, '127.0.0.1', () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
        up.on('error', () => c.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
      });
    });
    c.on('error', () => {});
  });
}
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

test('probe: reachable site through SOCKS5 reports status and timings', async () => {
  const web = http.createServer((_q, res) => { setTimeout(() => res.end('hi'), 30); });
  let seen = null; const socks = fakeSocks((h, p) => { seen = [h, p]; });
  const wp = await listen(web), sp = await listen(socks);
  const r = await probe(`http://localhost:${wp}/x`, sp, 3000);
  assert.equal(r.ok, true); assert.equal(r.status, 200); assert.ok(r.ttfbMs >= 25, 'ttfb ' + r.ttfbMs);
  assert.deepEqual(seen, ['localhost', wp]);   // domain is sent to the proxy, not resolved locally
  web.close(); socks.close();
});
test('probe: unreachable target and dead proxy fail cleanly', async () => {
  const socks = fakeSocks(() => {}); const sp = await listen(socks);
  const bad = await probe('http://localhost:1/', sp, 2000);
  assert.equal(bad.ok, false); socks.close();
  const dead = await probe('http://localhost:1/', 1, 1000);
  assert.equal(dead.ok, false);
});
test('updater: version compare and asset choice', () => {
  assert.equal(U.cmp('v0.10.0', '0.9.9'), 1); assert.equal(U.cmp('0.2.0', '0.2.0'), 0); assert.equal(U.cmp('0.2.0-beta', '0.2.0'), -1);
  const assets = [{ name: 'Chumpy-Portable-0.3.0.exe' }, { name: 'Chumpy-Setup-0.3.0.exe' }, { name: 'Chumpy-0.3.0.AppImage' }, { name: 'Chumpy-0.3.0-arm64.dmg' }, { name: 'Chumpy-0.3.0.dmg' }];
  assert.equal(U.pickAsset(assets, { platform: 'win32' }).name, 'Chumpy-Setup-0.3.0.exe');
  assert.equal(U.pickAsset(assets, { platform: 'win32', portable: true }).name, 'Chumpy-Portable-0.3.0.exe');
  assert.equal(U.pickAsset(assets, { platform: 'linux' }).name, 'Chumpy-0.3.0.AppImage');
  assert.equal(U.pickAsset(assets, { platform: 'darwin', arch: 'arm64' }).name, 'Chumpy-0.3.0-arm64.dmg');
  assert.equal(U.pickAsset(assets, { platform: 'darwin', arch: 'x64' }).name, 'Chumpy-0.3.0.dmg');
});

// ---- auto select + long-term memory, against fake SOCKS5 servers that block chosen "services" ----------
function socksDeny(deny) {
  return net.createServer((c) => {
    c.once('data', () => {
      c.write(Buffer.from([5, 0]));
      c.once('data', (d) => {
        const hl = d[4], port = d.readUInt16BE(5 + hl);
        if (deny.has(port)) return c.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
        const up = net.connect(port, '127.0.0.1', () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
        up.on('error', () => c.end());
      });
    });
    c.on('error', () => {});
  });
}
async function harness() {
  const wa = http.createServer((_q, r) => r.end('a')), wb = http.createServer((_q, r) => r.end('b'));
  const pa = await listen(wa), pb = await listen(wb);
  const urls = [`http://localhost:${pa}/`, `http://localhost:${pb}/`];
  const stats = { tcp: [], cores: [] };
  const mgr = {
    profiles: [],
    hasCore: () => true,
    tcpPing: async (host) => { stats.tcp.push(host); return mgr.profiles.find((p) => p.server === host)._tcp; },
    withCore: async (p, fn) => { const srv = socksDeny(new Set((p._deny || []).map((i) => [pa, pb][i]))); const port = await listen(srv); stats.cores.push(p.id); try { return await fn(port); } finally { srv.close(); } },
    realDelay: async () => 100,
  };
  const mk = (id, tcp, deny = []) => { const p = { id, server: id, port: 443, remarks: id.toUpperCase(), _tcp: tcp, _deny: deny }; mgr.profiles.push(p); return p; };
  return { mgr, urls, stats, mk, close: () => { wa.close(); wb.close(); } };
}

test('auto select: availability beats raw ping; dead servers and skipped ids are ignored', async () => {
  const h = await harness();
  h.mk('a', 20, [1]); h.mk('b', 60); h.mk('c', -1); h.mk('d', 30, [0, 1]);
  const best = await A.pickBest(h.mgr.profiles, h.mgr, { services: h.urls, top: 10 });
  assert.equal(best.profile.id, 'b');                                     // 2/2 services at 60 ms beats 1/2 at 20 ms
  assert.deepEqual(best.ranked.map((r) => r.profile.id), ['b', 'a', 'd']);
  assert.equal(best.ok, 2); assert.equal(best.total, 2);
  assert.ok(!h.stats.cores.includes('c'), 'dead server never gets a core');
  assert.equal((await A.pickBest(h.mgr.profiles, h.mgr, { services: h.urls, skipIds: ['b'] })).profile.id, 'a');
  assert.equal(await A.pickBest([], h.mgr, {}), null);
  h.close();
});
test('auto select: top-N limits how many servers get a full service check', async () => {
  const h = await harness();
  h.mk('a', 10); h.mk('b', 20); h.mk('c', 30); h.mk('d', 40);
  await A.pickBest(h.mgr.profiles, h.mgr, { services: h.urls, top: 2 });
  assert.deepEqual([...h.stats.cores].sort(), ['a', 'b']);
  h.close();
});
test('memory: stored list is best-first, only well-working servers', async () => {
  const h = await harness();
  h.mk('a', 20, [1]); h.mk('b', 60); h.mk('d', 30, [0, 1]);
  const best = await A.pickBest(h.mgr.profiles, h.mgr, { services: h.urls });
  const mem = A.toMemory(best.ranked, h.urls);
  assert.deepEqual(mem.list.map((e) => e.id), ['b', 'a']);               // d opened nothing → not remembered
  assert.equal(mem.servicesKey, A.servicesKey(h.urls));
  h.close();
});
test('memory: next launch re-checks only the remembered best; falls to #2, #3 … and finally gives up', async () => {
  const h = await harness();
  const [a, b, c] = [h.mk('a', 20), h.mk('b', 40), h.mk('c', 60)];
  const mem = A.toMemory([a, b, c].map((p, i) => ({ profile: p, ok: 2, total: 2, ms: 100 + i, tcp: p._tcp, score: 50 + i })), h.urls);
  const items = () => A.resolveMemory(mem, h.mgr.profiles, { services: h.urls });
  // 1) the best still works → only it is checked, nothing else is touched
  let r = await A.pickFromMemory(items(), h.mgr, { services: h.urls });
  assert.equal(r.profile.id, 'a'); assert.equal(r.rank, 1); assert.deepEqual(h.stats.cores, ['a']); assert.deepEqual(h.stats.tcp, ['a']);
  // 2) #1 lost most services → #2 is taken
  a._deny = [0, 1]; h.stats.cores.length = 0;
  r = await A.pickFromMemory(items(), h.mgr, { services: h.urls });
  assert.equal(r.profile.id, 'b'); assert.equal(r.rank, 2); assert.deepEqual(h.stats.cores, ['a', 'b']);
  // 3) #1 unreachable, #2 half-broken (1/2 < 80 %) → #3
  a._tcp = -1; b._deny = [1];
  r = await A.pickFromMemory(items(), h.mgr, { services: h.urls });
  assert.equal(r.profile.id, 'c'); assert.equal(r.rank, 3);
  // 4) everything broke → null (the caller does a full scan)
  c._tcp = -1; b._tcp = -1;
  assert.equal(await A.pickFromMemory(items(), h.mgr, { services: h.urls }), null);
  h.close();
});
test('memory: stale, different services, excluded servers and changed ids', () => {
  const urls = ['http://x/'], p = (id, server) => ({ id, server, port: 443 });
  const mem = { at: Date.now(), servicesKey: A.servicesKey(urls), list: [{ id: 'old-id', server: 's1', port: 443 }, { id: 'p2', server: 's2', port: 443 }, { id: 'p3', server: 's3', port: 443 }] };
  const live = [p('new-id', 's1'), p('p2', 's2')];                       // s3 was excluded by the user, s1 got a new id
  assert.deepEqual(A.resolveMemory(mem, live, { services: urls }).map((x) => x.profile.id), ['new-id', 'p2']);
  assert.deepEqual(A.resolveMemory(mem, live, { services: urls, skipIds: ['new-id'] }).map((x) => x.profile.id), ['p2']);
  assert.deepEqual(A.resolveMemory(mem, live, { services: ['http://other/'] }), []);                     // other yardstick
  assert.deepEqual(A.resolveMemory({ ...mem, at: Date.now() - 15 * 864e5 }, live, { services: urls }), []); // older than 14 days
  assert.deepEqual(A.resolveMemory(null, live, { services: urls }), []);
});
test('worthSwitching: more services wins, otherwise needs a clear latency gain', () => {
  const c = (ok, ms) => ({ ok, total: 6, ms });
  assert.equal(A.worthSwitching(c(5, 200), c(6, 400)), true);            // opens one more service
  assert.equal(A.worthSwitching(c(6, 200), c(5, 50)), false);            // never trade availability for speed
  assert.equal(A.worthSwitching(c(6, 200), c(6, 190)), false);           // no flapping on noise
  assert.equal(A.worthSwitching(c(6, 300), c(6, 100)), true);
  assert.equal(A.worthSwitching(c(0, -1), c(2, 900)), true);             // current is dead
});
test('process rules only reach the core when allowed (avoids "Unables to find local process name")', () => {
  const p = L.parse('vless://u@example.com:443?security=tls#n');
  const custom = { apps: [{ process: 'chrome.exe', action: 'direct' }] };
  const has = (c) => c.routing.rules.some((r) => r.process);
  assert.equal(has(X.buildFull(p, { custom })), false);
  assert.equal(has(X.buildFull(p, { custom, processRules: true })), true);
});
