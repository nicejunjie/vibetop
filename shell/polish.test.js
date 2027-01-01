const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Five visual fixes from the 2026-11-27 design review (Claude + Codex + Qwen
// Flash-Next, working from the same screenshots). Each one is a regression that
// is invisible to behaviour tests, so each is pinned at its source.
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const shell = read('shell/desktop.html');

test('the coach tip is a quiet capped pill, not a full-width blue bar', () => {
  const coach = read('shell/coach.js');
  assert.match(coach, /max-width:540px;margin:0 auto;/);
  assert.match(coach, /background:#1c2938;/);
  assert.doesNotMatch(coach, /background:#0a84ff/);
});

test('every app page sits on the shell background', () => {
  // Notes, Terminals, Config, Update and the Office editor were purple-navy
  // (#1a1a2e) against a #0e1117 shell, so switching apps shifted the hue.
  for (const p of ['apps/everyday/notes/notes.html', 'apps/everyday/terminal/terminals.html',
                   'apps/system/config/config.html', 'apps/system/update/update.html',
                   'apps/everyday/office/office-editor.html', 'apps/everyday/video/video.html',
                   'shell/desktop.html']) {
    assert.doesNotMatch(read(p), /#1a1a2e/i, p + ' still uses the old purple-navy');
  }
  assert.match(read('apps/everyday/notes/notes.html'), /body \{[^}]*background: #0e1117;/);
});

test('the Start menu dims what is behind it, harder on a phone, without blur', () => {
  const scrim = shell.match(/#menu-scrim \{[^}]*\}/g) || [];
  assert.equal(scrim.length, 2, 'base rule plus the phone rule');
  assert.match(scrim[0], /background: rgba\(6,9,14,0\.22\)/);
  assert.match(scrim[1], /background: rgba\(6,9,14,0\.62\)/);
  assert.doesNotMatch(scrim.join(''), /backdrop-filter/, 'the layer under it is live terminal frames');
});

test('Monitor keeps the load average and the CPU average apart', () => {
  const mon = read('apps/utilities/monitor/monitor.html');
  // Right floats sit in reverse source order: the gap goes on the RIGHT of the
  // second span. margin-left there produced "4.132.1% avg".
  assert.match(mon, /\.card-title \.avg \+ \.avg \{ margin-right: 16px; \}/);
  assert.doesNotMatch(mon, /id="load-avg" style="margin-left/);
  const txt = mon.match(/\.metric-bar-text \{[^}]*\}/);
  assert.ok(txt && /background: rgba\(13,17,23,0\.78\)/.test(txt[0]), 'bar labels carry their own backing');
});

test('on a phone only the app in front keeps its taskbar name, and stays in view', () => {
  const narrow = shell.match(/=== Narrow screens: scrollable taskbar[\s\S]*?\n  \}/);
  assert.ok(narrow);
  // The name AND the close button go: an icon with a × pressed against it made
  // switching apps close them. Only the app in front can be closed from the bar.
  assert.match(narrow[0], /\.task-app:not\(\.active\) \.name, \.task-app:not\(\.active\) \.close \{ display: none; \}/);
  const sq = narrow[0].match(/\.task-app:not\(\.active\) \{ width: (\d+)px;/);
  assert.ok(sq && +sq[1] >= 40, 'a background app is a tap target of at least 40px');
  const x = narrow[0].match(/\.task-app\.active \.close \{ width: (\d+)px; height: (\d+)px;/);
  assert.ok(x && +x[1] >= 28 && +x[2] >= 28, 'the close button on the app in front is at least 28px');
  assert.equal((shell.match(/revealActiveTask\(\);/g) || []).length, 3, 'both render paths and a turned phone reveal the active button');
});

// iOS enlarges some text on a phone on its side unless the page says no.
test('every page keeps its text size when a phone is turned', () => {
  const pages = fs.readdirSync(__dirname).filter((f) => f.endsWith('.html')).map((f) => path.join(__dirname, f));
  for (const s of fs.readdirSync(path.join(root, 'apps'))) {
    for (const a of fs.readdirSync(path.join(root, 'apps', s))) {
      const d = path.join(root, 'apps', s, a);
      if (!fs.statSync(d).isDirectory()) continue;
      for (const f of fs.readdirSync(d)) if (f.endsWith('.html') && !/proxy-launcher/.test(f)) pages.push(path.join(d, f));
    }
  }
  assert.ok(pages.length > 20);
  for (const p of pages) {
    const src = fs.readFileSync(p, 'utf8');
    if (src.includes('<style')) assert.match(src, /text-size-adjust: ?100%/, path.relative(root, p));
  }
});

test('turning a phone puts a scrolled-up desktop back, but never while a keyboard is up', () => {
  const src = shell.slice(shell.indexOf('  var turnedW ='), shell.indexOf('  var terminalCount = 0;'));
  const run = (vvH, off) => {
    const on = {}, calls = [];
    const w = { innerWidth: 956, pageYOffset: off, visualViewport: { height: vvH, scale: 1 },
      addEventListener: (t, f) => { on[t] = f; }, scrollTo: (x, y) => { calls.push(y); w.pageYOffset = 0; } };
    new Function('window', 'document', 'setTimeout', 'revealActiveTask', src)(
      w, { documentElement: { clientHeight: 894 } }, (f) => f(), () => {});
    on.resize(); assert.equal(calls.length, 0, 'same width: not a turn');
    w.innerWidth = 440; on.resize();
    return calls;
  };
  assert.deepEqual(run(894, 62), [0]);
  assert.deepEqual(run(894, 0), []);
  assert.deepEqual(run(520, 62), []);
});

test('a held finger never selects text in a game', () => {
  for (const g of ['circuit', 'game2048', 'minesweeper', 'solitaire', 'tetris']) {
    const src = fs.readFileSync(path.join(__dirname, '../apps/games', g, g + '.html'), 'utf8');
    const body = /\n  body \{[\s\S]*?\n  \}/.exec(src)[0];
    assert.match(body, /-webkit-user-select: none; -webkit-touch-callout: none/, g);
  }
});

test('Files: names are typed as they are, and a tap that closes a menu does only that', () => {
  const src = fs.readFileSync(path.join(__dirname, '../apps/everyday/files/filesx.html'), 'utf8');
  assert.equal((src.match(/= nameInput\(/g) || []).length, 3);
  assert.equal((src.match(/el\('input', 'edit'\)/g) || []).length, 1, 'only nameInput makes one');
  assert.match(src, /'autocapitalize', 'off'\); input\.setAttribute\('autocorrect', 'off'/);
  assert.match(src, /tapPointer === 'touch' && ev\.target\.closest\('\.main'\)/);
});

test('a low phone on its side: the text slides over tabs and bars, and nothing is resized', () => {
  const src = shell.slice(shell.indexOf('    var raised = 0;'), shell.indexOf('    function applyLift(px) {'));
  const el = { style: {} };
  const low = (h, w, win) => new Function('baseH', 'baseW', 'windowModeOn', 'framesEl', 'frameOf', src + '; return [lowPhone(), raise];')(h, w, () => win, el, () => null);
  assert.equal(low(375, 667, false)[0], true);
  assert.equal(low(894, 440, false)[0], false);
  assert.equal(low(800, 1200, false)[0], false);
  assert.equal(low(375, 667, true)[0], false);
  const raise = low(375, 667, false)[1];
  raise(25); assert.equal(el.style.transform, 'translateY(-25px)');
  raise(0); assert.equal(el.style.transform, '');
  assert.match(shell, /raise\(0\); setCover\(false\);\n\s+applyLift\(0\);/, 'undone when the keyboard goes');
});

test('a touched × on a terminal tab asks first; a mouse closes at once', () => {
  const src = read('apps/everyday/terminal/terminals.html');
  assert.match(src, /coarse = e\.pointerType === 'touch'/);
  assert.match(src, /if \(!coarse \|\| !window\.vibeConfirm\) \{ removeTab\(n\); return; \}/);
  assert.match(src, /then\(function\(ok\) \{ if \(ok\) removeTab\(n\); \}\)/);
  assert.match(src, /<script src="\/vibe-modal\.js"><\/script>/);
});

test('a phone turned with the keyboard up still knows the keyboard is up', () => {
  const src = shell.slice(shell.indexOf('      if (w !== baseW) {'), shell.indexOf('      // Typing while the keyboard is still rising'));
  const store = { 874: 154 };                       // learned wrong by an older version
  const turn = new Function('w', 'curH', 'document', 'store', `var baseW = 402, baseH = 812;
    function capBase(h) { return h; }
    function priorsLoad() { baseH = Math.max(baseH, store[baseW] || 0); } function priorsSaveBase() { store[baseW] = baseH; }
    ${src}; return baseH;`);
  assert.equal(turn(874, () => 154, { documentElement: { clientHeight: 402 } }, store), 402);
  assert.equal(store[874], 402);
  assert.match(shell, /    priorsLoad\(\);\n    priorsSaveBase\(\);/, 'the height at launch is remembered');
});
