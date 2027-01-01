'use strict';
// Per-user Browser Lite preferences, stored beside the cookie jar. Small and
// extensible; today it holds the ad-blocker toggle (on by default) and which engine
// the door runs. The UI also keeps a device copy, and this copy follows the user to
// any device, just like the saved tabs and shortcuts do.
const fs = require('node:fs');
// The engine names are the switch's own vocabulary (`engine-choice.cjs`), which is
// safe to require here: it loads no engine, only the builders that do. Naming them
// again in a settings file is how a saved value and the env var drift apart.
const {CHOICES} = require('./engine-choice.cjs');
const MAX_BYTES = 4 * 1024;
// This file is read at the door's boot, so a default is what every user who never touches the switch gets.
const DEFAULTS = { adblock: true, engine: 'native' };
// Every save writes every key. Before format 2 the default was `hammerhead`, so a file that says it may only
// mean that somebody once turned the ad blocker off: there it counts as no choice. From 2 on it is one.
const FORMAT = 2;

function clean(input, previous = DEFAULTS) {
  const source = input && typeof input === 'object' && !Array.isArray(input)
    ? (input.prefs && typeof input.prefs === 'object' ? input.prefs : input) : null;
  if (!source) throw new Error('Invalid browser prefs');
  // A key the caller left out keeps the value already stored rather than falling back
  // to the default: this UI saves one switch at a time (`{adblock}` alone today), and a
  // settings file where flipping one control silently resets another is the bug the
  // user finds later — an engine flip at the next restart, with nothing on screen to
  // explain it. `load()` passes no `previous`, so a missing file still means defaults.
  const before = { ...DEFAULTS, ...(previous && typeof previous === 'object' ? previous : {}) };
  // An unknown engine is refused, not defaulted: a typo saved through the UI would
  // otherwise sit in the file silently, and the door would boot the other engine on
  // every later start with nothing to show for it.
  const engine = source.engine === undefined ? before.engine : String(source.engine);
  if (!CHOICES.includes(engine)) throw new Error('Unknown browser engine "' + engine + '"');
  const prefs = { adblock: source.adblock === undefined ? before.adblock : !!source.adblock, engine };
  const saved = { format: FORMAT, prefs, saved: Date.now() };
  if (Buffer.byteLength(JSON.stringify(saved)) > MAX_BYTES) throw new Error('Browser prefs too large');
  return saved;
}

class PrefsStore {
  constructor(file) { this.file = file; }
  // Always returns a concrete settings object (defaults when nothing is saved),
  // so callers never special-case a missing file.
  load() {
    if (!this.file) return { ...DEFAULTS };
    try {
      const held = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!held.format && held.prefs && held.prefs.engine === 'hammerhead') delete held.prefs.engine;
      return clean(held).prefs;
    } catch { return { ...DEFAULTS }; }
  }
  save(input) {
    if (!this.file) return null;
    const saved = clean(input, this.load()), temporary = this.file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(saved), { mode: 0o600 }); fs.renameSync(temporary, this.file);
    return saved.prefs;
  }
}

module.exports = { PrefsStore, clean, DEFAULTS };
