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
test('auto select: skips excluded/dead, prefers best real delay, avoids flapping', async () => {
  const mk = (id, tcp, real) => ({ id, server: id, port: 1, _tcp: tcp, _real: real });
  const mgr = { hasCore: () => true, tcpPing: async (h) => profiles.find((p) => p.id === h)._tcp, realDelay: async (p) => p._real };
  const profiles = [mk('a', 20, 900), mk('b', 30, 200), mk('c', -1, 50), mk('d', 40, -1)];
  const best = await A.pickBest(profiles, mgr, {});
  assert.equal(best.profile.id, 'b');                                  // c is dead, a is fast by TCP but slow in the tunnel
  assert.equal((await A.pickBest(profiles, mgr, { skipId: 'b' })).profile.id, 'a');
  assert.equal(await A.pickBest([], mgr, {}), null);
  assert.equal(A.worthSwitching(200, 190), false); assert.equal(A.worthSwitching(300, 100), true); assert.equal(A.worthSwitching(-1, 500), true);
});
