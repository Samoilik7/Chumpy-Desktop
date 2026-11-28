'use strict';
// Checks GitHub Releases of the project and downloads the installer for this platform.

const fs = require('fs');
const path = require('path');
const https = require('https');

const REPO = 'Samoilik7/Chumpy-Desktop';
const ALLOWED_HOSTS = ['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];

function cmp(a, b) { // semver-ish: 1.2.3 vs v1.10.0 (pre-release suffixes sort before the release)
  const split = (v) => { const [core, pre] = String(v).replace(/^v/i, '').split('-'); return [core.split('.').map((x) => parseInt(x, 10) || 0), pre || '']; };
  const [A, ap] = split(a), [B, bp] = split(b);
  for (let i = 0; i < 3; i++) { const d = (A[i] || 0) - (B[i] || 0); if (d) return d < 0 ? -1 : 1; }
  if (ap === bp) return 0; if (!ap) return 1; if (!bp) return -1; return ap < bp ? -1 : 1;
}

function pickAsset(assets, { platform, arch, portable }) {
  const by = (re) => assets.find((a) => re.test(a.name));
  if (platform === 'win32') return (portable ? by(/portable.*\.exe$/i) : by(/setup.*\.exe$/i)) || by(/\.exe$/i);
  if (platform === 'darwin') {
    const dmgs = assets.filter((a) => /\.dmg$/i.test(a.name));
    const isArm = (a) => /arm64/i.test(a.name);
    return dmgs.find((a) => (arch === 'arm64') === isArm(a)) || dmgs[0];
  }
  return by(/\.AppImage$/i) || by(/\.deb$/i);
}

async function check(currentVersion, env) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { 'User-Agent': 'Chumpy-Desktop', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) return null;                 // no releases yet
  if (!res.ok) throw new Error('GitHub: HTTP ' + res.status);
  const rel = await res.json();
  if (rel.draft || rel.prerelease || !rel.tag_name) return null;
  if (cmp(rel.tag_name, currentVersion) <= 0) return null;
  const asset = pickAsset(rel.assets || [], env);
  return { version: rel.tag_name.replace(/^v/i, ''), notes: String(rel.body || '').slice(0, 1500), page: rel.html_url, asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size } : null };
}

function download(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch { return reject(new Error('bad url')); }
    if (u.protocol !== 'https:' || !ALLOWED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) return reject(new Error('Refusing to download from ' + u.hostname));
    https.get(u, { headers: { 'User-Agent': 'Chumpy-Desktop' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume(); if (redirects > 5) return reject(new Error('too many redirects'));
        return resolve(download(new URL(res.headers.location, u).href, dest, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const total = Number(res.headers['content-length']) || 0; let got = 0, last = 0;
      const tmp = dest + '.part'; const out = fs.createWriteStream(tmp);
      res.on('data', (c) => { got += c.length; if (onProgress && Date.now() - last > 200) { last = Date.now(); onProgress(total ? got / total : 0); } });
      res.pipe(out);
      out.on('finish', () => out.close(() => { try { fs.renameSync(tmp, dest); resolve(dest); } catch (e) { reject(e); } }));
      out.on('error', reject); res.on('error', reject);
    }).on('error', reject);
  });
}

module.exports = { check, download, cmp, pickAsset, REPO };
