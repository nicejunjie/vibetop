// The Work Board page, driven through its REAL inline script (no DOM: the
// script publishes its pure pieces on window.vtBoard and stops there when the
// page's elements are absent).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, 'board.html'), 'utf8');
const SRC = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  .sort((a, b) => b.length - a.length)[0];

function load() {
  const sandbox = { document: { getElementById: () => null }, Date, Math, Number, String, Array };
  sandbox.window = sandbox;
  vm.runInNewContext(SRC, sandbox, { filename: 'board.html' });
  return sandbox.vtBoard;
}
const NOW = 1_800_000_000;
const item = (o) => Object.assign({ n: 1, name: null, cwd: null, cmd: null, agent: false, quiet: null, since: null, state: 'idle' }, o);

test('durations read as the two units that matter', () => {
  const b = load();
  assert.deepStrictEqual([5, 59, 60, 725, 3600, 3 * 3600 + 5 * 60, 2 * 86400 + 4 * 3600, -3, 'x'].map(b.dur),
    ['5s', '59s', '1m', '12m', '1h 00m', '3h 05m', '2d 4h', '0s', '0s']);
});

test('terminals are grouped by what you would do about them, waiting first', () => {
  const b = load();
  const out = b.html({ now: NOW, items: [
    item({ n: 1, state: 'idle', quiet: 400 }),
    item({ n: 2, state: 'running', cmd: 'make -j8', since: NOW - 725 }),
    item({ n: 3, state: 'waiting', cmd: 'claude', agent: true, quiet: 300 }),
    item({ n: 4, state: 'waiting', cmd: 'codex', agent: true, quiet: 1900 }),
    item({ n: 5, state: 'working', cmd: 'claude', agent: true, since: NOW - 86400 * 18 }),
    item({ n: 6, state: 'stopped', cmd: 'claude --resume abc' }),
    item({ n: 7, state: 'unknown' }),
  ] });
  const heads = [...out.matchAll(/<h2>([^<]+)<span class="n">(\d+)/g)].map((m) => m[1] + ':' + m[2]);
  assert.deepStrictEqual(heads, ['Needs you:2', 'Busy:2', 'Idle:1', 'Other:2']);
  const order = [...out.matchAll(/data-n="(\d+)"/g)].map((m) => +m[1]);
  assert.deepStrictEqual(order, [4, 3, 2, 5, 1, 6, 7], 'the longest-silent session leads');
  assert.match(out, /Waiting for you<\/span><span class="cmd">codex<\/span>[\s\S]*?silent 31m/);
  assert.match(out, /Running<\/span><span class="cmd">make -j8<\/span>[\s\S]*?for 12m/);
  assert.match(out, /class="cmd none">At the prompt<[\s\S]*?quiet 6m/);
  assert.match(out, /class="cmd none">Saved — resumes claude --resume abc when you open it</);
  assert.ok(!/for 18d/.test(out), 'an agent session\'s age is not shown as work time');
  assert.match(out, /its state could not be read/);
});

test('a duration is only shown where it means something', () => {
  const b = load();
  assert.strictEqual(b.when(item({ state: 'running', cmd: 'x', since: null, quiet: 9000 }), NOW), '');
  assert.strictEqual(b.when(item({ state: 'working', cmd: 'x', since: NOW - 500 }), NOW), '');
  assert.strictEqual(b.when(item({ state: 'running', cmd: 'x', since: NOW - 500 }), NOW), 'for 8m');
  assert.strictEqual(b.when(item({ state: 'idle', quiet: 20 }), NOW), '', 'a prompt used seconds ago is just idle');
});

test('an empty section is not drawn, and no terminals at all gets an invitation', () => {
  const b = load();
  const one = b.html({ now: NOW, items: [item({ state: 'idle' })] });
  assert.deepStrictEqual([...one.matchAll(/<h2>([^<]+)</g)].map((m) => m[1]), ['Idle']);
  for (const data of [{ now: NOW, items: [] }, {}, null, { items: 'nope' }]) {
    const out = b.html(data);
    assert.match(out, /No terminals are open/);
    assert.match(out, /data-open="1"/);
  }
});

test('names, commands and folders from the server are escaped', () => {
  const b = load();
  const out = b.html({ now: NOW, items: [item({
    n: 3, state: 'running', name: '<img src=x onerror=alert(1)>',
    cmd: 'echo "</span><script>alert(2)</script>"', cwd: "~/a'b<c>",
  })] });
  assert.ok(!/<img|<script|onerror=alert\(1\)>/.test(out), out);
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;<span class="num">T3<\/span>/);
  assert.match(out, /&lt;script&gt;alert\(2\)/);
  assert.match(out, /~\/a&#39;b&lt;c&gt;/);
  // A state the page has never heard of cannot inject a class either.
  const odd = b.html({ now: NOW, items: [item({ state: 'x" onclick="y' })] });
  assert.strictEqual(odd, '', 'an unknown state belongs to no section');
});

test('the header says how many need you', () => {
  const b = load();
  const s = (states) => b.summary({ items: states.map((st, i) => item({ n: i + 1, state: st })) });
  assert.strictEqual(s(['waiting', 'waiting', 'running', 'idle']), '2 waiting for you · 1 busy');
  assert.strictEqual(s(['working']), '1 busy');
  assert.strictEqual(s(['idle', 'stopped']), 'nothing running');
  assert.strictEqual(s([]), '');
});

test('the page is wired to the shell: Start-menu entry, tab hand-off, tab activation', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const reg = fs.readFileSync(path.join(root, 'shell', 'appreg.js'), 'utf8');
  assert.match(reg, /board:\s+\{ label: 'Work Board', icon: '[^']+', src: '\/board\.html'/);
  assert.match(HTML, /postMessage\(\{ type: 'open-terminal', n: n \|\| null \}, location\.origin\)/);
  const shell = fs.readFileSync(path.join(root, 'shell', 'desktop.html'), 'utf8');
  assert.match(shell, /postMessage\(\{ type: 'terminal-activate', n: tn \}, location\.origin\)/);
  const term = fs.readFileSync(path.join(root, 'apps', 'everyday', 'terminal', 'terminals.html'), 'utf8');
  const h = term.match(/if \(e\.data\.type === 'terminal-activate'\) \{[\s\S]*?\n    \}/);
  assert.ok(h, 'the Terminals page handles terminal-activate');
  assert.match(h[0], /tabs\.querySelector\('\.tab\[data-n="' \+ want \+ '"\]'\)\) activate\(want\)/,
    'only a tab that exists is activated');
  assert.match(term, /if \(e\.origin !== location\.origin\) return;/);
});

const screen = (o) => Object.assign({ id: 'abc', lines: ['All <done>.'], kind: 'input', options: [], at: null, draft: '' }, o);
const waiting = (s) => ({ now: NOW, items: [item({ n: 3, name: 'x', state: 'waiting', cmd: 'claude', agent: true, quiet: 90, screen: s })] });

test('a waiting agent shows what it said and a reply box', () => {
  const out = load().html(waiting(screen({ draft: 'half "typed"' })), { 3: { draft: 'my "words"' } });
  assert.match(out, /data-ask="3" data-screen="abc"/);
  assert.match(out, /All &lt;done&gt;\./);
  assert.match(out, /<input[^>]* value="my &quot;words&quot;"/);
  assert.match(out, /Unsent text in its box: “half &quot;typed&quot;”/);
  assert.doesNotMatch(out, /data-key|data-option/);
});

test('a menu becomes one button per choice, and no text box', () => {
  const out = load().html(waiting(screen({ kind: 'menu', options: ['No', 'Yes, delete <it>'], at: 0 })));
  assert.match(out, /Asking you/);
  assert.match(out, /data-option="0"><b>❯<\/b>No</);
  assert.match(out, /data-option="1"><b><\/b>Yes, delete &lt;it&gt;</);
  assert.match(out, /data-key="esc"/);
  assert.doesNotMatch(out, /<input/);
});

test('a screen nobody recognised offers only to open the terminal', () => {
  const out = load().html(waiting(screen({ kind: 'other' })));
  assert.match(out, /Open to answer/);
  assert.doesNotMatch(out, /<input|data-key|data-option/);
});

test('while an answer is on its way nothing can be pressed again', () => {
  const out = load().html(waiting(screen({ kind: 'menu', options: ['No', 'Yes'], at: 0 })), { 3: { busy: true } });
  assert.strictEqual((out.match(/ disabled/g) || []).length, 4);
  assert.match(out, /Sending…/);
});

test('a terminal that needs nothing still shows its last lines, and no way to type', () => {
  const lines = ['0', '1', '2', '3', '4', '5', '6 <b>', '7', '8', '9', '10', '11', '12', '13', '14'];
  const out = load().html({ now: NOW, items: [
    item({ n: 1, state: 'working', cmd: 'claude', agent: true, tail: lines }),
    item({ n: 2, state: 'idle', tail: ['$ ls'] }), item({ n: 3, state: 'idle' })] });
  assert.match(out, /<span class="tail"><span>1<\/span>/);          // the newest 14; the page shows what fits
  assert.match(out, /6 &lt;b&gt;/);
  assert.match(out, /<span class="tail mono"><span>\$ ls<\/span>/);
  assert.strictEqual((out.match(/class="tail/g) || []).length, 2);
  assert.doesNotMatch(out, /<input|data-key/);
});

// -- plan(): columns and preview lines for a window ------------------------
// A model of the page: every section is rows of cards, 90px plus 17.5 a line.
const model = (height, ...counts) => (cols, lines) =>
  counts.reduce((h, n) => h + 40 + Math.ceil(n / cols) * (98 + lines * 17.5), 0) <= height;

test('one terminal gets the full preview and no more, however big the window', () => {
  const p = load().plan(2500, 1, model(1300, 1));
  assert.deepStrictEqual([p.cols, p.lines, p.fit], [1, 14, true]);
});

test('a bigger window means bigger previews, never smaller ones', () => {
  const b = load();
  let last = 0;
  for (const [w, h] of [[1000, 600], [1200, 700], [1440, 800], [1900, 1000], [2560, 1300]]) {
    const p = b.plan(w, 3, model(h, 3, 3)), area = p.lines * Math.min(640, (w - 8 * (p.cols - 1)) / p.cols);
    assert.ok(area >= last, `${w}x${h}: ${area} after ${last}`);
    assert.ok(p.cols === 1 || (w - 8 * (p.cols - 1)) / p.cols >= 330, 'columns stay readable');
    last = area;
  }
});

test('a phone with many terminals scrolls one column of moderate previews', () => {
  const p = load().plan(369, 3, model(600, 3, 3));
  assert.deepStrictEqual([p.cols, p.lines, p.fit], [1, 6, false]);
});

test('equal previews fill the row rather than leave a hole', () => {
  assert.strictEqual(load().plan(2500, 3, model(1300, 3, 3)).cols, 3);
});
