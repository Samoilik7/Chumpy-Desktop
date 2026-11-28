#!/usr/bin/env node
'use strict';
// Downloads the latest Xray-core release for this OS/arch into resources/core.
//   node scripts/fetch-xray.js [--tag v25.x.x] [--os windows|linux|macos] [--arch 64|arm64-v8a]

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const osName = arg('os', { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]);
const arch = arg('arch', process.arch === 'arm64' ? 'arm64-v8a' : '64');
const out = path.join(__dirname, '..', 'resources', 'core');
const tag = arg('tag', '');

(async () => {
  const api = `https://api.github.com/repos/XTLS/Xray-core/releases/${tag ? 'tags/' + tag : 'latest'}`;
  const rel = await (await fetch(api, { headers: { 'User-Agent': 'chumpy-desktop' } })).json();
  if (!rel.assets) throw new Error('GitHub API: ' + (rel.message || 'no assets'));
  const name = `Xray-${osName}-${arch}.zip`;
  const asset = rel.assets.find((a) => a.name === name);
  if (!asset) throw new Error(`No asset ${name} in ${rel.tag_name}. Available: ${rel.assets.map((a) => a.name).join(', ')}`);

  console.log(`Xray ${rel.tag_name} → ${name}`);
  fs.mkdirSync(out, { recursive: true });
  const zip = path.join(out, name);
  fs.writeFileSync(zip, Buffer.from(await (await fetch(asset.browser_download_url)).arrayBuffer()));

  if (process.platform === 'win32') execFileSync('tar', ['-xf', zip, '-C', out]); // bsdtar ships with Windows 10+
  else execFileSync('unzip', ['-o', zip, '-d', out]);
  fs.rmSync(zip);
  // Chumpy brings its own geo files (resources/*.dat) — drop the core's copies so they never shadow them.
  for (const f of ['geoip.dat', 'geosite.dat']) fs.rmSync(path.join(out, f), { force: true });
  if (osName !== 'windows') fs.chmodSync(path.join(out, 'xray'), 0o755);
  if (osName === 'windows' && !fs.existsSync(path.join(out, 'wintun.dll'))) {
    console.warn('\n! wintun.dll is not in the archive. TUN mode needs it next to xray.exe — get it from https://www.wintun.net');
  }
  console.log('Done →', out);
})().catch((e) => { console.error(e.message); process.exit(1); });
