'use strict';
// Windows-only helpers: elevation, an "always run as administrator" shortcut, elevated autostart.

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const run = util.promisify(execFile);

const TASK = 'Chumpy';
const win = () => process.platform === 'win32';
const ps = (cmd) => run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { windowsHide: true });
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

/** What to launch to start this very app (packaged exe, portable exe, or `electron .` in dev). */
function launchSpec(app) {
  if (app.isPackaged) return { exe: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: [] };
  return { exe: process.execPath, args: [app.getAppPath()] };
}

async function isAdmin() {
  if (!win()) return false;
  try { const { stdout } = await run('whoami', ['/groups'], { windowsHide: true }); return /S-1-16-12288/.test(stdout); } // High integrity = elevated
  catch { return false; }
}

/**
 * Start an elevated copy of the app. Resolves once Windows has actually launched it (UAC accepted);
 * rejects with a readable reason when UAC is declined or the launch fails — so the caller keeps the
 * current instance alive instead of closing into nothing. The new copy waits for our pid to exit
 * (see --wait-pid in main.js) before it takes the single-instance lock.
 */
function relaunchElevated(app, extraArgs = []) {
  const { exe, args } = launchSpec(app);
  const all = [...args, ...extraArgs, `--wait-pid=${process.pid}`];
  const list = all.map((a) => q(a.includes(' ') ? `"${a}"` : a)).join(',');
  const script = `$ErrorActionPreference='Stop'; try { Start-Process -FilePath ${q(exe)} -ArgumentList ${list} -Verb RunAs; exit 0 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout: 180000 }, (err, _out, stderr) => {
      const msg = String(stderr || '').trim();
      try { fs.appendFileSync(path.join(app.getPath('userData'), 'elevate.log'), `${new Date().toISOString()} exe=${exe} args=${all.join(' ')} -> ${err ? 'FAIL ' + msg : 'ok'}\n`); } catch { /* log is best effort */ }
      if (!err) return resolve();
      reject(new Error(/canceled by the user|отменен|отклонен|1223/i.test(msg) ? 'UAC_DECLINED' : (msg || err.message)));
    });
  });
}

/** Creates .lnk files with the "Run as administrator" flag set (bit 0x20 of byte 0x15 in the link header). */
function createAdminShortcuts(app, shell) {
  if (!win()) throw new Error('Windows only');
  const { exe, args } = launchSpec(app);
  const targets = [path.join(app.getPath('desktop'), 'Chumpy (Admin).lnk'), path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Chumpy (Admin).lnk')];
  for (const lnk of targets) {
    shell.writeShortcutLink(lnk, 'create', { target: exe, args: args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' '), cwd: path.dirname(exe), icon: exe, iconIndex: 0, description: 'Chumpy — runs as administrator (needed for TUN)' });
    const buf = fs.readFileSync(lnk);
    if (buf.length > 0x15) { buf[0x15] |= 0x20; fs.writeFileSync(lnk, buf); }
  }
  return targets;
}

/** Scheduled task "at logon, highest privileges" — starts elevated with no prompt on every login. */
function taskXml(app) {
  const { exe, args } = launchSpec(app);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const a = [...args.map((x) => (x.includes(' ') ? `"${x}"` : x)), '--hidden'].join(' ');
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Chumpy autostart</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><Delay>PT8S</Delay></LogonTrigger></Triggers>
  <Principals><Principal id="A"><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><StartWhenAvailable>true</StartWhenAvailable><Enabled>true</Enabled></Settings>
  <Actions Context="A"><Exec><Command>${esc(exe)}</Command><Arguments>${esc(a)}</Arguments><WorkingDirectory>${esc(path.dirname(exe))}</WorkingDirectory></Exec></Actions>
</Task>`;
}

async function taskExists() {
  try { await run('schtasks', ['/Query', '/TN', TASK], { windowsHide: true }); return true; } catch { return false; }
}

/** Needs admin to create/delete the task; if we are not elevated, ask via UAC (one prompt). */
async function elevatedSchtasks(argString) {
  if (await isAdmin()) { await run('schtasks', argString.match(/"[^"]*"|\S+/g).map((x) => x.replace(/^"|"$/g, '')), { windowsHide: true }); return; }
  await ps(`Start-Process -FilePath schtasks.exe -ArgumentList ${q(argString)} -Verb RunAs -Wait -WindowStyle Hidden`);
}

async function setAutostart(app, enable) {
  if (!win()) { app.setLoginItemSettings({ openAtLogin: !!enable, args: ['--hidden'] }); return 'login-item'; }
  const { exe, args } = launchSpec(app);
  const loginItem = (on) => app.setLoginItemSettings({ openAtLogin: on, path: exe, args: [...args, '--hidden'] });
  if (enable) {
    const xmlPath = path.join(os.tmpdir(), 'chumpy-task.xml');
    fs.writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(app), 'utf16le')]));
    try { await elevatedSchtasks(`/Create /TN ${TASK} /XML "${xmlPath}" /F`); } catch { /* UAC declined or failed */ }
    fs.rm(xmlPath, () => {});
    if (await taskExists()) { loginItem(false); return 'task'; }
    loginItem(true); return 'login-item';
  }
  loginItem(false);
  if (await taskExists()) { try { await elevatedSchtasks(`/Delete /TN ${TASK} /F`); } catch { /* declined */ } }
  return 'off';
}

module.exports = { isAdmin, relaunchElevated, createAdminShortcuts, setAutostart, taskExists, launchSpec };
