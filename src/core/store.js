'use strict';
// Tiny JSON persistence in the user-data dir. Writes are atomic (tmp file + rename).

const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  // interface
  theme: 'system', accent: 'sky', customColor: '#6FACED', wallpaper: 'aurora', wallpaperImage: '', wallpaperDim: 0.35, wallpaperBlur: 24,
  font: 'Inter', language: 'auto', compact: false, maskAddresses: false, reduceMotion: false,
  // connection
  mode: 'proxy',                 // 'proxy' (system proxy) | 'tun' | 'manual' (just run the core)
  routing: 'global',             // global | ru | cn | ir | af | id | tr | br
  socksPort: 10808, httpPort: 10809, apiPort: 10813, allowLan: false,
  dns: ['1.1.1.1', '8.8.8.8'], bypassLan: true, blockTorrent: false,
  testUrl: 'https://www.gstatic.com/generate_204', logLevel: 'warning',
  happCompat: false, autoUpdateSubs: true,
  // lazy mode, low power, updates, lists
  autoSelect: false, autoTop: 10, autoInterval: 10,
  autoServices: ['https://www.youtube.com/generate_204', 'https://www.google.com/generate_204', 'https://web.telegram.org/', 'https://discord.com/api/v9/gateway', 'https://chatgpt.com/', 'https://www.instagram.com/'], autoFailover: true, eco: false, autoCheckUpdates: true, skippedVersion: '',
  sortKey: 'default', sortDir: 'asc', customTests: [],
  // desktop
  autoStart: false, startMinimized: false, autoConnect: false, closeToTray: true, hotkey: 'CommandOrControl+Shift+C',
};

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'chumpy.json');
    this.data = { profiles: [], subscriptions: [], selected: null, autoMemory: null, settings: {}, custom: { direct: [], proxy: [], block: [], apps: [] }, traffic: {} };
    try { Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch { /* first run */ }
    this.data.settings = { ...DEFAULT_SETTINGS, ...this.data.settings };
    this.data.custom = { direct: [], proxy: [], block: [], apps: [], ...this.data.custom };
    this._t = null;
  }
  get settings() { return this.data.settings; }
  save() { // debounced
    clearTimeout(this._t);
    this._t = setTimeout(() => this.flush(), 300);
  }
  flush() {
    clearTimeout(this._t);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('store flush failed', e); }
  }
  addTraffic(up, down) {
    const day = new Date().toISOString().slice(0, 10);
    const t = this.data.traffic[day] || (this.data.traffic[day] = { up: 0, down: 0 });
    t.up += up; t.down += down;
    const keys = Object.keys(this.data.traffic).sort();
    while (keys.length > 90) delete this.data.traffic[keys.shift()];
    this.save();
  }
}

module.exports = { Store, DEFAULT_SETTINGS };
