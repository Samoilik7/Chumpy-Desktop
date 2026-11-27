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
