'use strict';
// TUN mode plumbing. Xray's `tun` inbound only creates the adapter — addressing, routes and DNS
// are the OS's business, so we set them up here. Windows only for now (needs administrator
// and wintun.dll next to xray.exe). EXPERIMENTAL: written against Xray's documented behavior.

const { execFile } = require('child_process');
const dns = require('dns').promises;
const util = require('util');
const run = util.promisify(execFile);

const TUN_IP = '10.77.0.2', TUN_GW = '10.77.0.1';
let state = null; // { hostRoutes:[], ifIndex }

const ps = (cmd) => run('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true }).then((r) => r.stdout.trim());

const supported = () => process.platform === 'win32';

async function isAdmin() {
  if (!supported()) return false;
  try { await run('net', ['session'], { windowsHide: true }); return true; } catch { return false; }
}

/** The physical default route: gateway, interface alias (for sockopt binding). */
async function defaultRoute() {
  const out = await ps("$r=Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Where-Object {$_.NextHop -ne '0.0.0.0'} | Sort-Object {$_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4).InterfaceMetric} | Select-Object -First 1; \"$($r.NextHop)|$($r.InterfaceAlias)\"");
  const [gateway, alias] = out.split('|');
  if (!gateway) throw new Error('No default gateway found');
  return { gateway, alias };
}

async function resolveV4(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return [host];
  try { return (await dns.resolve4(host)); } catch { return []; }
}

/** Bring routes up once the core has created the adapter. */
async function up({ tunName, serverHost, dnsServers }) {
  if (!supported()) throw new Error('TUN mode is Windows-only for now');
  if (!(await isAdmin())) throw new Error('TUN mode needs administrator rights — restart Chumpy as administrator');
  const { gateway } = await defaultRoute();
  let ifIndex = '';
  for (let i = 0; i < 20 && !ifIndex; i++) { // adapter appears shortly after the core starts
    ifIndex = await ps(`(Get-NetAdapter -Name '${tunName}' -ErrorAction SilentlyContinue).ifIndex`).catch(() => '');
    if (!ifIndex) await new Promise((r) => setTimeout(r, 300));
  }
  if (!ifIndex) throw new Error(`Adapter "${tunName}" did not appear — is wintun.dll next to xray.exe?`);

  await run('netsh', ['interface', 'ipv4', 'set', 'address', `name=${tunName}`, 'source=static', `address=${TUN_IP}`, 'mask=255.255.255.0'], { windowsHide: true });
  await run('netsh', ['interface', 'ipv4', 'set', 'dnsservers', `name=${tunName}`, 'static', (dnsServers && dnsServers[0]) || '1.1.1.1', 'primary', 'validate=no'], { windowsHide: true }).catch(() => {});

  const hostRoutes = [];
  for (const ip of await resolveV4(serverHost)) { // keep the uplink out of the tunnel
    await run('route', ['add', ip, 'mask', '255.255.255.255', gateway, 'metric', '5'], { windowsHide: true }).catch(() => {});
    hostRoutes.push(ip);
  }
  for (const net of ['0.0.0.0', '128.0.0.0']) { // two /1 routes beat the default /0 without deleting it
    await run('route', ['add', net, 'mask', '128.0.0.0', TUN_GW, 'metric', '6', 'if', ifIndex], { windowsHide: true });
  }
  state = { hostRoutes, ifIndex };
}

async function down() {
  if (!state) return;
  const s = state; state = null;
  for (const net of ['0.0.0.0', '128.0.0.0']) await run('route', ['delete', net, 'mask', '128.0.0.0', TUN_GW], { windowsHide: true }).catch(() => {});
  for (const ip of s.hostRoutes) await run('route', ['delete', ip, 'mask', '255.255.255.255'], { windowsHide: true }).catch(() => {});
}

module.exports = { supported, isAdmin, defaultRoute, up, down };
