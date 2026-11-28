'use strict';
// "Lazy mode": choose the best server from the pool (everything not crossed out) by itself.
// Cheap TCP pings for all, then a real delay through a temporary core for the few best ones.

const REAL_CANDIDATES = 4;

async function pool(items, n, fn) {
  const q = [...items], out = [];
  await Promise.all(Array.from({ length: n }, async () => { for (let x; (x = q.shift());) out.push(await fn(x)); }));
  return out;
}

/**
 * @param {object[]} profiles  candidate pool (already filtered by the user's ✕)
 * @param {object} mgr         XrayManager
 * @param {{testUrl?:string, onProgress?:Function, skipId?:string}} o
 * @returns {Promise<{profile:object, ms:number, tcp:number}|null>}
 */
async function pickBest(profiles, mgr, o = {}) {
  const cands = profiles.filter((p) => p.id !== o.skipId);
  if (!cands.length) return null;
  let done = 0;
  const tcp = await pool(cands, 24, async (p) => {
    const ms = await mgr.tcpPing(p.server, p.port, 2500);
    p.ping = ms; done++;
    if (o.onProgress) o.onProgress(done, cands.length, p);
    return { p, ms };
  });
  const alive = tcp.filter((x) => x.ms >= 0).sort((a, b) => a.ms - b.ms);
  if (!alive.length) return null;
  if (!mgr.hasCore()) return { profile: alive[0].p, ms: alive[0].ms, tcp: alive[0].ms };

  const top = alive.slice(0, REAL_CANDIDATES);
  const real = await pool(top, 2, async ({ p, ms }) => ({ p, tcp: ms, ms: await mgr.realDelay(p, o.testUrl) }));
  const ok = real.filter((x) => x.ms >= 0).sort((a, b) => a.ms - b.ms);
  if (ok.length) return { profile: ok[0].p, ms: ok[0].ms, tcp: ok[0].tcp };
  return { profile: alive[0].p, ms: alive[0].ms, tcp: alive[0].ms }; // tunnel tests failed, fall back to TCP order
}

/** Should a running connection move to `best`? Avoid flapping: need a clear win. */
function worthSwitching(currentMs, bestMs) {
  if (currentMs < 0) return true;
  return bestMs < currentMs * 0.7 && currentMs - bestMs > 40;
}

module.exports = { pickBest, worthSwitching };
