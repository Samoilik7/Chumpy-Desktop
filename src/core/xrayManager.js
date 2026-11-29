'use strict';
// Owns the Xray child process: start/stop, log capture, stats polling, latency tests.

const { spawn, execFile } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const dnsP = require('dns').promises;
const X = require('./xrayConfig');
const { probe } = require('./socksProbe');

const EXE = process.platform === 'win32' ? 'xray.exe' : 'xray';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function waitPort(port, ms, aborted) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (aborted()) return resolve(false);
      const c = net.connect(port, '127.0.0.1');
      c.once('connect', () => { c.destroy(); resolve(true); });
      c.once('error', () => { c.destroy(); Date.now() - t0 > ms ? resolve(false) : setTimeout(tick, 150); });
    };
    tick();
  });
}

class XrayManager extends EventEmitter {
  /** @param {{coreDir:string, geoDir:string, workDir:string}} paths */
  constructor(paths) {
    super();
    Object.assign(this, paths);
    this.proc = null;
    this.running = false;
    this.lastTotals = null;
    this.eco = false;
    this.dnsCache = new Map();
  }

  get exe() { return path.join(this.coreDir, EXE); }
  hasCore() { return fs.existsSync(this.exe); }

  _env() {
    const env = { ...process.env, XRAY_LOCATION_ASSET: this.geoDir };
    // Go runtime knobs: collect garbage sooner and use fewer threads in low-power mode.
    if (this.eco) Object.assign(env, { GOGC: '25', GOMAXPROCS: '2', GOMEMLIMIT: '80MiB' });
    return env;
  }

  async start(config, readyPort) {
    if (!this.hasCore()) throw new Error(`Xray core not found at ${this.exe}. Run "npm run fetch-core" or put xray next to the app.`);
    await this.stop();
    fs.mkdirSync(this.workDir, { recursive: true });
    const file = path.join(this.workDir, 'config.json');
    fs.writeFileSync(file, JSON.stringify(config, null, 2));

    const proc = spawn(this.exe, ['run', '-c', file], { cwd: this.coreDir, env: this._env(), windowsHide: true });
    this.proc = proc;
    let exited = false, tail = [];
    const feed = (b) => b.toString().split(/\r?\n/).filter(Boolean).forEach((l) => {
      tail.push(l); if (tail.length > 20) tail.shift();
      this.emit('log', l);
    });
    proc.stdout.on('data', feed); proc.stderr.on('data', feed);
    proc.on('exit', (code) => {
      exited = true;
      const wasRunning = this.running && this.proc === proc;
      if (this.proc === proc) { this.proc = null; this.running = false; this.lastTotals = null; }
      if (wasRunning) this.emit('crashed', code, tail.join('\n'));
    });
    proc.on('error', (e) => { exited = true; this.emit('log', `spawn error: ${e.message}`); });

    const ok = await waitPort(readyPort, 6000, () => exited);
    if (!ok) {
      await this.stop();
      throw new Error(tail.length ? tail.slice(-4).join('\n') : 'The core did not start');
    }
    this.running = true;
    this.emit('started');
  }

  async stop() {
    const p = this.proc;
    this.running = false; this.lastTotals = null;
    if (!p) return;
    this.proc = null;
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 2500);
      p.once('exit', () => { clearTimeout(t); resolve(); });
      try { p.kill(); } catch { clearTimeout(t); resolve(); }
    });
    this.emit('stopped');
  }

  /** Cumulative bytes through the proxy / direct outbounds via the core's stats API. */
  stats(apiPort) {
    return new Promise((resolve) => {
      if (!this.running) return resolve(null);
      execFile(this.exe, ['api', 'statsquery', `--server=127.0.0.1:${apiPort}`, '-pattern', 'outbound>>>'],
        { env: this._env(), windowsHide: true, timeout: 3000 }, (err, stdout) => {
          if (err) return resolve(null);
          try {
            const t = { proxyUp: 0, proxyDown: 0, directUp: 0, directDown: 0 };
            for (const s of JSON.parse(stdout).stat || []) {
              const m = /^outbound>>>(\w+)>>>traffic>>>(uplink|downlink)$/.exec(s.name);
              if (!m || (m[1] !== 'proxy' && m[1] !== 'direct')) continue;
              t[m[1] + (m[2] === 'uplink' ? 'Up' : 'Down')] = Number(s.value) || 0;
            }
            resolve(t);
          } catch { resolve(null); }
        });
    });
  }

  /** One DNS lookup per host (cached) so hundreds of pings never choke libuv's 4-thread resolver pool. */
  async _resolve(host) {
    if (net.isIP(host)) return host;
    let hit = this.dnsCache.get(host);
    if (!hit || Date.now() - hit.t > 600000) {
      let ip = null;
      try { ip = (await dnsP.lookup(host, { family: 0 })).address; } catch { /* unresolved */ }
      hit = { ip, t: Date.now() }; this.dnsCache.set(host, hit);
    }
    return hit.ip;
  }

  /** Quick check: how long a TCP handshake to the server takes. -1 = unreachable. */
  async tcpPing(host, port, timeout = 3000) {
    const ip = await this._resolve(host);
    if (!ip) return -1;
    return new Promise((resolve) => {
      const t0 = process.hrtime.bigint();
      const c = net.connect({ host: ip, port, timeout });
      const done = (v) => { c.destroy(); resolve(v); };
      c.once('connect', () => done(Math.max(1, Number((process.hrtime.bigint() - t0) / 1000000n))));
      c.once('timeout', () => done(-1));
      c.once('error', () => done(-1));
    });
  }

  /** Runs `fn(socksPort)` against a temporary core with a single outbound. Returns null when the core can't start. */
  async withCore(profile, fn) {
    if (!this.hasCore()) return null;
    const port = await freePort();
    const file = path.join(this.workDir, `test-${port}.json`);
    fs.mkdirSync(this.workDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(X.buildTest(profile, port)));
    const proc = spawn(this.exe, ['run', '-c', file], { cwd: this.coreDir, env: this._env(), windowsHide: true });
    let dead = false; proc.on('exit', () => { dead = true; }); proc.on('error', () => { dead = true; });
    try {
      if (!(await waitPort(port, 3000, () => dead))) return null;
      return await fn(port);
    } finally {
      try { proc.kill(); } catch { /* gone */ }
      fs.rm(file, () => {});
    }
  }

  /** Real delay: time to first byte of `url` through a temporary core. -1 = failed. */
  async realDelay(profile, url = X.DEFAULT_TEST_URL, timeoutMs = 8000) {
    const r = await this.withCore(profile, (port) => probe(url, port, timeoutMs));
    return r && r.ok && r.status < 500 ? r.ttfbMs : -1;
  }
}

module.exports = { XrayManager, freePort, EXE };
