'use strict';
// Subscription fetching + parsing. Mirrors what Chumpy (Android) reads: see SUBSCRIPTIONS.md.

const os = require('os');
const crypto = require('crypto');
const Links = require('./links');

const VERSION = '0.1.0';

function userAgent(happ) {
  const plat = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  return happ ? `Happ/3.0.0/${plat}/Chumpy/${VERSION}/desktop` : `Chumpy/${VERSION} (${plat}) v2rayNG/1.10`;
}

/** Plain text, URL-encoded text, or `base64:<utf8>`. */
function decodeText(v) {
  if (v == null) return '';
  let s = String(v).trim();
  if (s.toLowerCase().startsWith('base64:')) return Links.b64decode(s.slice(7)).trim();
  try { s = decodeURIComponent(s); } catch { /* keep as-is */ }
  return s.trim();
}

function parseUserInfo(v) {
  const out = {};
  for (const part of String(v || '').split(';')) {
    const [k, val] = part.split('=').map((x) => x && x.trim());
    if (k && val !== undefined && /^\d+$/.test(val)) out[k] = Number(val);
  }
  return out;
}

const httpUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; } };

/** `#key: value` lines in the body. Headers win when both are present. */
function bodyMeta(text) {
  const meta = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^#\s*([a-z-]+)\s*:\s*(.*)$/i.exec(line.trim());
    if (m) meta[m[1].toLowerCase()] = m[2];
  }
  return meta;
}

function parseBody(raw) {
  let text = String(raw || '').replace(/^\uFEFF/, '').trim();
  const profiles = [];
  // Whole body base64? Decode first so the `#key: value` lines inside are readable too.
  if (!text.includes('://') && !text.startsWith('[') && !text.startsWith('{') && Links.looksB64(text)) text = Links.b64decode(text).trim();
  const meta = bodyMeta(text);

  // 1) Xray JSON (a single config or an array of configs) — what Remnawave's "XRAY_JSON" emits.
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const j = JSON.parse(text);
      for (const cfg of Array.isArray(j) ? j : [j]) {
        const obs = (cfg.outbounds || []).filter((o) => !['freedom', 'blackhole', 'dns'].includes(o.protocol));
        const first = obs.find((o) => o.tag === 'proxy') || obs[0];
        const p = first && Links.fromXrayOutbound(first, cfg.remarks || cfg.name || '');
        if (p) profiles.push(p);
      }
      if (profiles.length) return { profiles, meta };
    } catch { /* fall through to links */ }
  }

  // 2) One share link per line.
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const p = Links.parse(line);
    if (p) profiles.push(p);
  }
  return { profiles, meta };
}

async function fetchSubscription(url, { happ = false, hwid = '', timeoutMs = 20000 } = {}) {
  const headers = { 'User-Agent': userAgent(happ), Accept: '*/*' };
  if (happ) {
    Object.assign(headers, {
      'x-hwid': hwid || crypto.createHash('sha1').update(os.hostname() + os.userInfo().username).digest('hex').slice(0, 16),
      'x-device-os': process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
      'x-ver-os': os.release(), 'x-device-model': os.hostname(), 'x-device-locale': (Intl.DateTimeFormat().resolvedOptions().locale || 'en').slice(0, 2),
    });
  }
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.text();
  const { profiles, meta } = parseBody(body);
  if (!profiles.length) throw new Error('No servers found in the subscription');

  const h = (k) => res.headers.get(k) || '';
  const pick = (k) => h(k) || meta[k] || '';
  const disposition = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(h('content-disposition'));
  const info = parseUserInfo(pick('subscription-userinfo'));
  return {
    profiles,
    info: {
      title: decodeText(pick('profile-title')) || (disposition ? decodeText(disposition[1]).replace(/\.[a-z0-9]+$/i, '') : ''),
      upload: info.upload || 0, download: info.download || 0, total: info.total || 0,
      expire: info.expire ? info.expire * 1000 : 0,
      updateIntervalHours: Number(pick('profile-update-interval')) || 0,
      logo: httpUrl(pick('profile-logo')),
      webPage: httpUrl(pick('profile-web-page-url')),
      support: httpUrl(pick('support-url')),
      announce: decodeText(pick('announce')),
    },
  };
}

/** chumpy://add/https://sub.example.com/token?format=xray  ->  the inner URL, or null. */
function fromDeepLink(link) {
  const m = /^chumpy:\/\/add\/(.+)$/i.exec(String(link || '').trim());
  return m ? httpUrl(m[1]) || null : null;
}

module.exports = { fetchSubscription, parseBody, parseUserInfo, decodeText, fromDeepLink, userAgent };
