'use strict';
// "Lazy mode": pick the best server from the pool (everything not crossed out) by itself.
//   1. TCP ping for the whole pool (cheap).
//   2. The N best by ping (default 10) each get a temporary core, and the user's chosen services
//      (YouTube, Telegram, ChatGPT…) are requested through it.
//   3. The ranking is remembered (a file on disk). On the next launch only the remembered servers are
//      re-checked, best first: the first one that still works well wins, no full scan needed.
//   4. Score = availability first (how many services answered), then latency. A server that opens
//      6 of 6 services at 300 ms beats one that opens 5 of 6 at 80 ms.

const { probe } = require('./socksProbe');

const DEFAULT_TOP = 10, SERVICE_TIMEOUT = 7000, PROBE_PARALLEL = 3;

async function pool(items, n, fn) {
  const q = [...items], out = [];
  await Promise.all(Array.from({ length: n }, async () => { for (let x; (x = q.shift());) out.push(await fn(x)); }));
  return out;
}
const median = (a) => { if (!a.length) return Infinity; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const okResult = (r) => r.ok && r.status < 500;

/** Request every url through a SOCKS5 port. */
async function probeAll(port, urls) {
  const per = await pool(urls, PROBE_PARALLEL, async (url) => {
    const r = await probe(url, port, SERVICE_TIMEOUT);
    return { url, ok: okResult(r), ms: okResult(r) ? r.ttfbMs : -1, status: r.status, error: r.error };
  });
  const oks = per.filter((x) => x.ok);
  return { ok: oks.length, total: urls.length, lat: median(oks.map((x) => x.ms)), per };
}

/** Lower is better. Missing services dominate; latency (server ping 30 %, service delay 70 %) decides among equals. */
function score({ ok, total, lat }, tcp) {
  const avail = total ? ok / total : 1;
  return (1 - avail) * 100000 + 0.3 * Math.max(0, tcp) + 0.7 * (Number.isFinite(lat) ? lat : 5000);
}

/**
 * @param {object[]} profiles  candidate pool (already filtered by the user's ✕)
 * @param {object} mgr         XrayManager
 * @param {{services?:string[], top?:number, testUrl?:string, skipId?:string, onProgress?:(phase,done,total)=>void}} o
 */
async function pickBest(profiles, mgr, o = {}) {
  const skip = new Set([...(o.skipIds || []), o.skipId].filter(Boolean));
  const cands = profiles.filter((p) => !skip.has(p.id));
  if (!cands.length) return null;
  const note = o.onProgress || (() => {});
  let done = 0;
  const tcp = await pool(cands, 24, async (p) => {
    const ms = await mgr.tcpPing(p.server, p.port, 2500);
    p.ping = ms; note('ping', ++done, cands.length);
    return { p, ms };
  });
  const alive = tcp.filter((x) => x.ms >= 0).sort((a, b) => a.ms - b.ms);
  if (!alive.length) return null;
  const fallbackTcp = { profile: alive[0].p, ms: alive[0].ms, tcp: alive[0].ms, ok: 0, total: 0, score: alive[0].ms, per: [] };
  fallbackTcp.ranked = [fallbackTcp];
  if (!mgr.hasCore()) return fallbackTcp;

  const top = alive.slice(0, o.top || DEFAULT_TOP);
  const services = (o.services || []).filter(Boolean);

  if (services.length) {
    done = 0;
    const rated = (await pool(top, 2, async ({ p, ms }) => {
      const res = await mgr.withCore(p, (port) => probeAll(port, services));
      note('services', ++done, top.length);
      if (!res) return null;                                              // core would not start with this profile
      return { profile: p, tcp: ms, ok: res.ok, total: res.total, ms: Number.isFinite(res.lat) ? Math.round(res.lat) : -1, per: res.per, score: score(res, ms) };
    })).filter(Boolean).sort((a, b) => a.score - b.score);
    if (rated.length && rated[0].ok > 0) return { ...rated[0], ranked: rated };                 // at least one service opened somewhere → trust the ranking
  }

  // No services chosen, or nothing opened anywhere: plain real delay of the best few.
  done = 0;
  const real = await pool(top.slice(0, 4), 2, async ({ p, ms }) => ({ profile: p, tcp: ms, ms: await mgr.realDelay(p, o.testUrl), ok: 0, total: 0, per: [] }));
  const ok = real.filter((x) => x.ms >= 0).sort((a, b) => a.ms - b.ms);
  if (!ok.length) return fallbackTcp;
  const ranked = ok.map((x) => ({ ...x, score: x.ms }));
  return { ...ranked[0], ranked };
}

// ---- long-term memory -----------------------------------------------------------------------------

const MEMORY_SIZE = 10, MEMORY_TTL_DAYS = 14, PASS_SHARE = 0.8;
const servicesKey = (urls) => [...(urls || [])].sort().join('|');

/** What gets written to disk: the servers that worked well, best first. */
function toMemory(ranked, services) {
  const good = (ranked || []).filter((r) => r.ok > 0 || r.total === 0).slice(0, MEMORY_SIZE);
  return {
    at: Date.now(), servicesKey: servicesKey(services),
    list: good.map((r) => ({ id: r.profile.id, server: r.profile.server, port: r.profile.port, name: r.profile.remarks || r.profile.server, ok: r.ok, total: r.total, ms: r.ms, tcp: r.tcp, score: Math.round(r.score) })),
  };
}

/** Remembered entries → live profiles from the current pool, best first. Empty when the memory is stale. */
function resolveMemory(memory, profiles, { services, ttlDays = MEMORY_TTL_DAYS, skipIds = [] } = {}) {
  if (!memory || !Array.isArray(memory.list) || !memory.list.length) return [];
  if (memory.servicesKey !== servicesKey(services)) return [];             // different yardstick → the ranking means nothing
  if (Date.now() - memory.at > ttlDays * 864e5) return [];
  const skip = new Set(skipIds), out = [];
  for (const e of memory.list) {
    const p = profiles.find((x) => x.id === e.id) || profiles.find((x) => x.server === e.server && x.port === e.port);
    if (p && !skip.has(p.id) && !out.some((o) => o.profile.id === p.id)) out.push({ entry: e, profile: p });
  }
  return out;
}

/** Re-check ONE server. "Works well" = reachable and (nearly) all chosen services still open. */
async function verify(profile, mgr, o = {}) {
  const services = (o.services || []).filter(Boolean);
  const tcp = await mgr.tcpPing(profile.server, profile.port, 2500);
  if (tcp < 0) return { pass: false, profile, tcp, ok: 0, total: services.length, ms: -1, per: [], reason: 'unreachable' };
  if (!mgr.hasCore()) return { pass: true, profile, tcp, ok: 0, total: 0, ms: tcp, score: tcp, per: [] };
  if (services.length) {
    const res = await mgr.withCore(profile, (port) => probeAll(port, services));
    if (!res) return { pass: false, profile, tcp, ok: 0, total: services.length, ms: -1, per: [], reason: 'core' };
    const ms = Number.isFinite(res.lat) ? Math.round(res.lat) : -1;
    return { pass: res.ok > 0 && res.ok / res.total >= (o.minShare || PASS_SHARE), profile, tcp, ok: res.ok, total: res.total, ms, per: res.per, score: score(res, tcp) };
  }
  const ms = await mgr.realDelay(profile, o.testUrl);
  return { pass: ms >= 0, profile, tcp, ok: 0, total: 0, ms, score: ms, per: [] };
}

/** Walk the remembered list best-first; the first server that still works well wins. */
async function pickFromMemory(items, mgr, o = {}) {
  for (let i = 0; i < items.length; i++) {
    if (o.onTry) o.onTry(i + 1, items.length);
    const v = await verify(items[i].profile, mgr, o);
    if (v.pass) return { ...v, rank: i + 1, entry: items[i].entry };
  }
  return null;
}

/** Measure the live connection the same way (through the app's own SOCKS inbound). */
async function evaluateLive(urls, socksPort) {
  const r = await probeAll(socksPort, urls);
  return { ok: r.ok, total: r.total, ms: Number.isFinite(r.lat) ? Math.round(r.lat) : -1 };
}

/** Should the running connection move to `best`? Needs a clear win, so it never flaps. */
function worthSwitching(cur, best) {
  if (cur.ok === 0 && cur.total > 0 && cur.ms < 0) return true;
  if (best.total && best.ok > cur.ok) return true;                      // opens more services
  if (best.total && best.ok < cur.ok) return false;
  const c = cur.ms < 0 ? Infinity : cur.ms, b = best.ms < 0 ? Infinity : best.ms;
  return b < c * 0.7 && c - b > 40;
}

module.exports = { pickBest, evaluateLive, worthSwitching, probeAll, score, verify, pickFromMemory, resolveMemory, toMemory, servicesKey, DEFAULT_TOP, MEMORY_SIZE };
