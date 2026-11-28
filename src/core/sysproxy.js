'use strict';
// System proxy toggling per OS. Windows: HKCU Internet Settings (no admin). macOS: networksetup. Linux: gsettings (GNOME) / kwriteconfig5 (KDE).

const { execFile } = require('child_process');
const util = require('util');
const run = util.promisify(execFile);

const BYPASS_WIN = 'localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.2*;172.30.*;172.31.*;192.168.*;<local>';

async function winRefresh() {
  // Tell WinINet that the settings changed so browsers pick them up without restart.
  const ps = `$s='[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int l);';
$t=Add-Type -MemberDefinition $s -Name W -Namespace N -PassThru;
$t::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0)|Out-Null;$t::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0)|Out-Null`;
  await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]).catch(() => {});
}

async function macServices() {
  const { stdout } = await run('networksetup', ['-listallnetworkservices']);
  return stdout.split('\n').slice(1).map((s) => s.trim()).filter((s) => s && !s.startsWith('*'));
}

async function set(httpPort, socksPort) {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  if (process.platform === 'win32') {
    const server = `http=127.0.0.1:${httpPort};https=127.0.0.1:${httpPort};socks=127.0.0.1:${socksPort}`;
    await run('reg', ['add', key, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', server, '/f']);
    await run('reg', ['add', key, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', BYPASS_WIN, '/f']);
    await run('reg', ['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f']);
    await winRefresh();
  } else if (process.platform === 'darwin') {
    for (const s of await macServices()) {
      await run('networksetup', ['-setwebproxy', s, '127.0.0.1', String(httpPort)]);
      await run('networksetup', ['-setsecurewebproxy', s, '127.0.0.1', String(httpPort)]);
      await run('networksetup', ['-setsocksfirewallproxy', s, '127.0.0.1', String(socksPort)]);
    }
  } else {
    const g = (a) => run('gsettings', ['set', ...a]).catch(() => {});
    await g(['org.gnome.system.proxy', 'mode', 'manual']);
    await g(['org.gnome.system.proxy.http', 'host', '127.0.0.1']); await g(['org.gnome.system.proxy.http', 'port', String(httpPort)]);
    await g(['org.gnome.system.proxy.https', 'host', '127.0.0.1']); await g(['org.gnome.system.proxy.https', 'port', String(httpPort)]);
    await g(['org.gnome.system.proxy.socks', 'host', '127.0.0.1']); await g(['org.gnome.system.proxy.socks', 'port', String(socksPort)]);
  }
}

async function clear() {
  if (process.platform === 'win32') {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    await run('reg', ['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f']).catch(() => {});
    await winRefresh();
  } else if (process.platform === 'darwin') {
    for (const s of await macServices().catch(() => [])) {
      await run('networksetup', ['-setwebproxystate', s, 'off']).catch(() => {});
      await run('networksetup', ['-setsecurewebproxystate', s, 'off']).catch(() => {});
      await run('networksetup', ['-setsocksfirewallproxystate', s, 'off']).catch(() => {});
    }
  } else {
    await run('gsettings', ['set', 'org.gnome.system.proxy', 'mode', 'none']).catch(() => {});
  }
}

module.exports = { set, clear };
