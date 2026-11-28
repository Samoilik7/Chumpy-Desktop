'use strict';
// Minimal "fetch through a local SOCKS5 proxy" — no curl, no child processes (cheap on CPU/RAM).
// Measures: SOCKS CONNECT, TLS handshake, time to first response byte, HTTP status.

const net = require('net');
const tls = require('tls');

function probe(urlStr, socksPort, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch { return resolve({ ok: false, error: 'bad url' }); }
    const isTls = u.protocol === 'https:';
    const port = Number(u.port) || (isTls ? 443 : 80);
    const t0 = Date.now();
    const r = { ok: false, status: 0, connectMs: 0, tlsMs: 0, ttfbMs: 0, totalMs: 0, error: '' };
    let done = false, sock = net.connect({ host: '127.0.0.1', port: socksPort });
    const finish = (err) => {
      if (done) return; done = true; clearTimeout(timer);
      if (err) r.error = err;
      r.totalMs = Date.now() - t0;
      try { sock.destroy(); } catch { /* closed */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    sock.once('error', (e) => finish(e.code || e.message));

    const sendRequest = (s) => {
      const tReq = Date.now();
      s.once('data', (d) => {
        r.ttfbMs = Date.now() - t0;
        const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(d.toString('latin1', 0, 32));
        if (!m) return finish('not http');
        r.status = Number(m[1]); r.ok = true; r.requestMs = Date.now() - tReq;
        finish();
      });
      s.write(`GET ${u.pathname || '/'}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUser-Agent: Chumpy/1\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    };

    sock.once('connect', () => {
      sock.write(Buffer.from([5, 1, 0]));                       // greeting: no auth
      sock.once('data', (g) => {
        if (g.length < 2 || g[0] !== 5 || g[1] !== 0) return finish('socks auth');
        const host = Buffer.from(u.hostname.replace(/^\[|\]$/g, ''));
        sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([port >> 8, port & 255])]));
        sock.once('data', (c) => {
          if (c.length < 2 || c[1] !== 0) return finish('socks refused (' + (c[1] ?? '?') + ')');
          r.connectMs = Date.now() - t0;
          if (!isTls) return sendRequest(sock);
          const t1 = Date.now();
          const ts = tls.connect({ socket: sock, servername: u.hostname });
          ts.once('secureConnect', () => { r.tlsMs = Date.now() - t1; sock = ts; sendRequest(ts); });
          ts.once('error', (e) => finish(e.code || e.message));
        });
      });
    });
  });
}

module.exports = { probe };
