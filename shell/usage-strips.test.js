const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The strips moved to usage-strips.js in v1.19.273; the build-check block did
// not — it is still inline in desktop.html. Read each from where it lives.
const src = fs.readFileSync(path.join(__dirname, 'usage-strips.js'), 'utf8');
const shell = fs.readFileSync(path.join(__dirname, 'desktop.html'), 'utf8');

test('every reset text carries its shorter forms, countdown last to go', () => {
  // One renderer for both strips (v1.38.183): the fit step picks among these,
  // and the tightest one is still the countdown, never the clock time.
  assert.match(src, /data-full="' \+ full \+ '" data-mid="' \+ mid \+\s*'" data-min="' \+ min/);
  assert.match(src, /min = rin\.replace\(\/ \/g, ''\)/);
  assert.equal((src.match(/vtUsageSeg\('5h'/g) || []).length, 2, 'Claude and the display strips share the renderer');
  assert.equal((src.match(/vtUsageSeg\('wk'/g) || []).length, 2);
});

test('desktop independently checks the deployed build and cache-busts reloads', () => {
  assert.match(shell, /fetch\('\/api\/update\?build=1', \{ cache: 'no-store' \}\)/);
  assert.match(shell, /searchParams\.set\('vtbuild', Date\.now\(\)\)/);
});

test('the reauth landing does not reload for ever (2026-09-12)', () => {
  // 1) vtreauth is stripped on load, like vtbuild: leaving it in the URL keeps
  //    the shell network-only under the SW, so a freshly deployed version is
  //    never re-cached and a post-re-login version mismatch reloads endlessly.
  assert.match(shell, /\['vtbuild', 'vtreauth'\]\.forEach/,
    'both vtbuild and vtreauth must be cleaned from the URL on load');
  // 2) the no-op-reload circuit breaker must gate the actual reload, not just
  //    the build poll — otherwise the SSE `hello` and SW `controllerchange`
  //    paths (both ungated) loop for ever against a stale cached shell.
  const doReload = shell.match(/function doReload\(\) \{[\s\S]*?\n  \}/);
  assert.ok(doReload, 'doReload() must be present');
  assert.match(doReload[0], /if \(pollRefreshBlocked\) \{[\s\S]*?return;/,
    'doReload must bail out once the breaker has tripped, so no trigger can loop');
});

test('the two strips sit in one wrapper that shares columns on a phone', () => {
  assert.match(shell, /<div class="cu-strips" id="cu-strips" hidden>\s*<div class="cu-strip" id="cu-strip" hidden><\/div>\s*<div class="cu-strip" id="cx-strip" hidden><\/div>\s*<div class="cu-strip" id="ag-strip" hidden><\/div>\s*<\/div>/);
  const narrow = shell.match(/@media \(max-width: 680px\)[^{]*\{\s*\.cu-strips \{[\s\S]*?\n  \}/);
  assert.ok(narrow, 'the phone rule for the strips must be present');
  assert.match(narrow[0], /grid-template-columns: subgrid; grid-column: 1 \/ -1;/);
  assert.match(narrow[0], /\.cu-strip \.cu-seg \{ display: contents; \}/);
  // A gap on the strip itself is carved out of the borrowed tracks (the bars
  // rendered 8px wide in a 14px-minimum track); it belongs on the wrapper.
  assert.match(narrow[0], /\.cu-strips \{\s*display: grid; align-items: stretch; column-gap: 6px;/);
  assert.match(narrow[0], /gap: normal;/);
  // Immersive apps hide the wrapper, or its background stays as a dark band.
  assert.match(shell, /body\.immersive \.cu-strips,/);
});

// -- behaviour, driven through the REAL module in a vm sandbox --------------
//
// Same approach as coach.test.js: no jsdom, just enough DOM for the module to
// load, so the assertions run against the shipped source rather than a copy of
// its logic. The point of this block is the seam — these strips talk to the main
// shell script only through window globals, and that seam was silently broken.

const vm = require('node:vm');

// Comments are prose: "the `pushDesktop()` call" and "window.pushDesktop = ..."
// both look like code to a regex. Strip them before any structural analysis.
// …and string literals are prose too ("Turn off Claude Limit (all devices)").
const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')
                .replace(/([^:])\/\/.*$/gm, '$1')
                .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
                .replace(/"(?:[^"\\\n]|\\.)*"/g, '""');

function el(id) {
  const node = {
    id, innerHTML: '', style: { setProperty(name, value) { this[name] = value; } }, onclick: null, dataset: {},
    _classes: new Set(),
    get className() { return [...node._classes].join(' '); },
    set className(value) { node._classes = new Set(String(value).split(/\s+/)); },
    // Start-menu rows carry a `.sm-desc` line ("On — plan usage strip" / "Off");
    // it is the only place either strip can say anything to the user, so the
    // stub has to hand one back rather than null.
    querySelector: (sel) => (String(sel).indexOf('sm-desc') >= 0
      ? (node._desc || (node._desc = el(id + '-desc'))) : null),
    querySelectorAll: () => [],
    addEventListener() {}, getBoundingClientRect: () => ({ width: 360, height: 20 }),
    appendChild() {}, removeChild() {}, remove() {},
  };
  node.classList = {
    add: (c) => node._classes.add(c),
    remove: (c) => node._classes.delete(c),
    toggle: (c, on) => (on === undefined ? (node._classes.has(c) ? node._classes.delete(c) : node._classes.add(c))
                                         : (on ? node._classes.add(c) : node._classes.delete(c))),
    contains: (c) => node._classes.has(c),
  };
  return node;
}

function load(source, opts) {
  const reply = (opts && opts.reply) || { ok: true, status: 200 };
  const nodes = {
    'cu-strip': el('cu-strip'), 'cx-strip': el('cx-strip'), 'ag-strip': el('ag-strip'),
    'cu-x': el('cu-x'), 'cx-x': el('cx-x'), 'ag-x': el('ag-x'), 'sm-util-parent': el('sm-util-parent'),
  };
  const rows = { planlimits: el('row-plans') };
  const plan = (id) => sandbox.vtPlans.find((p) => p.id === id);
  const posted = [];
  const document = {
    getElementById: (id) => nodes[id] || null,
    querySelector: (sel) => {
      const m = sel.match(/data-id="([a-z]+)"/);
      return m && !sel.includes('.cu-on') ? rows[m[1]] || null : null;
    },
    querySelectorAll: () => [],
    addEventListener() {}, createElement: () => el('new'),
    body: el('body'), documentElement: el('html'), hidden: false,
  };
  const sandbox = {
    document, console, Date, Math, JSON, String, Number, Object, Array,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    // fetch RESOLVES on a 403 — that is the whole point of the refusal tests
    // below, so the stub must be able to answer with one.
    fetch: (url, opt) => { posted.push({ url, opt }); return Promise.resolve(
      Object.assign({ json: () => Promise.resolve({}) }, reply)); },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.matchMedia = () => ({ matches: false, addEventListener() {} });
  sandbox.addEventListener = () => {};
  sandbox.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  vm.runInNewContext(source, sandbox, { filename: 'usage-strips.js' });
  return { sandbox, nodes, rows, posted, plan };
}

test('loading the module defines all four shell callbacks and throws nothing', () => {
  const { sandbox } = load(src);
  for (const fn of ['applyServerClaudeUsage', 'toggleClaudeUsage',
                    'applyServerCodexUsage', 'toggleCodexUsage']) {
    assert.equal(typeof sandbox[fn], 'function', `${fn} must be published on window`);
  }
});

test('Claude discards expired cached percentages and recovers on a new reading', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerClaudeUsage(true, {
    enabled: true, stale: true, ageSec: 400000,
    session: { pct: 0, reset: now - 300000 },
    weekly: { pct: 0.81, reset: now - 1 },
  });
  assert.equal(nodes['cu-strip'].hidden, false);
  assert.doesNotMatch(nodes['cu-strip'].innerHTML, /cu-pct|cu-bar|resets/);
  assert.match(nodes['cu-strip'].innerHTML, /usage unavailable/);
  sandbox.applyServerClaudeUsage(true, {
    enabled: true, session: { pct: 0.12, reset: now + 3600 },
  });
  assert.match(nodes['cu-strip'].innerHTML, /12%/);
  assert.doesNotMatch(nodes['cu-strip'].innerHTML, /usage unavailable/);
});

test('Claude can show a current weekly reading after the session expires', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerClaudeUsage(true, {
    enabled: true, stale: true,
    session: { pct: 0.42, reset: now },
    weekly: { pct: 0.81, reset: now + 86400 },
  });
  assert.doesNotMatch(nodes['cu-strip'].innerHTML, /42%/);
  assert.match(nodes['cu-strip'].innerHTML, /81%/);
});

test('Claude hides stale readings with no reset time', () => {
  const { sandbox, nodes } = load(src);
  sandbox.applyServerClaudeUsage(true, {
    enabled: true, stale: true, session: { pct: 0.42 },
  });
  assert.doesNotMatch(nodes['cu-strip'].innerHTML, /cu-pct/);
  assert.match(nodes['cu-strip'].innerHTML, /usage unavailable/);
});

test('Codex discards expired cached percentages and recovers on a new reading', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, {
    enabled: true, stale: true, ageSec: 400000,
    session: { pct: 0, reset: now - 300000 },
    weekly: { pct: 0.81, reset: now - 1 },
  });
  assert.equal(nodes['cx-strip'].hidden, false);
  assert.doesNotMatch(nodes['cx-strip'].innerHTML, /cu-pct|cu-bar|resets/);
  assert.match(nodes['cx-strip'].innerHTML, /usage unavailable/);
  sandbox.applyServerCodexUsage(true, {
    enabled: true, session: { pct: 0.12, reset: now + 3600 },
  });
  assert.match(nodes['cx-strip'].innerHTML, /12%/);
  assert.doesNotMatch(nodes['cx-strip'].innerHTML, /usage unavailable/);
});

test('Codex can show a current weekly reading after the session expires', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, {
    enabled: true, stale: true,
    session: { pct: 0.42, reset: now },
    weekly: { pct: 0.81, reset: now + 86400 },
  });
  assert.doesNotMatch(nodes['cx-strip'].innerHTML, /42%/);
  assert.match(nodes['cx-strip'].innerHTML, /81%/);
});

test('Codex hides stale readings with no reset time', () => {
  const { sandbox, nodes } = load(src);
  sandbox.applyServerCodexUsage(true, {
    enabled: true, stale: true, session: { pct: 0.42 },
  });
  assert.doesNotMatch(nodes['cx-strip'].innerHTML, /cu-pct/);
  assert.match(nodes['cx-strip'].innerHTML, /usage unavailable/);
});

test('the server state drives the strip and the Start-menu row accent', () => {
  const { sandbox, nodes, rows } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerClaudeUsage(true, {
    enabled: true, session: { pct: .42, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 },
  });
  assert.ok(rows.planlimits.classList.contains('cu-on'), 'the menu row must show a plan is on');
  assert.equal(rows.planlimits.querySelector('.sm-desc').textContent, '1 on', 'and count it');
  assert.match(nodes['cu-strip'].innerHTML, /42/, 'the session percentage must render');
  sandbox.applyServerClaudeUsage(false, { enabled: false });
  assert.ok(!rows.planlimits.classList.contains('cu-on'), 'turning it off must clear the accent');
  assert.equal(rows.planlimits.querySelector('.sm-desc').textContent, 'Off');
});

// THE REGRESSION TEST — and note what it does NOT do. The original defect was a
// bare `pushDesktop()` call to a function that lived inside desktop.html's main
// IIFE and was never published, so it threw a ReferenceError into the .catch on
// the same line. That is invisible at runtime BY CONSTRUCTION: the catch cleared
// the same state the success path cleared, and the 5s heartbeat then pushed
// anyway. A sandbox test cannot see it either — defining `pushDesktop` in the
// sandbox makes the bare call work, which is precisely the fixed condition.
//
// So this checks the defect's SIGNATURE instead: a cross-file call written as a
// bare identifier. Both sides are derived (the module's own definitions vs. the
// names it calls), so it fails on the pre-fix source and needs no edit when the
// module changes. Verified red against the bare-call version.
test('the module never calls a shell function by bare name — only through window', () => {
  const defined = new Set([...code.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
  for (const m of code.matchAll(/var\s+([A-Za-z_$][\w$]*)\s*=\s*function/g)) defined.add(m[1]);
  const BUILTIN = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'typeof',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'parseInt', 'parseFloat',
    'isNaN', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Date', 'Math', 'JSON', 'RegExp',
    'Promise', 'fetch', 'encodeURIComponent', 'decodeURIComponent', 'requestAnimationFrame',
    'document', 'window', 'else', 'do', 'try', 'new', 'delete', 'void', 'in', 'of']);
  const bare = new Set();
  for (const m of code.matchAll(/(^|[^\w$.])([A-Za-z_$][\w$]*)\s*\(/gm)) {
    const name = m[2];
    if (defined.has(name) || BUILTIN.has(name)) continue;
    bare.add(name);
  }
  assert.deepEqual([...bare], [],
    `these are called by bare name but defined nowhere in this file: ${[...bare].join(', ')} — ` +
    `a cross-file call must be written window.<name>(...) or it is a ReferenceError ` +
    `that the surrounding .catch will swallow (see the header comment).`);
});

// The call itself must still happen: the whole point of the toggle pushing is that
// the OTHER devices update now rather than up to 5s later.
for (const [name, toggle, endpoint] of [
  ['Claude', 'toggleClaudeUsage', '/api/claude/usage'],
  ['Codex', 'toggleCodexUsage', '/api/desktop/ui'],
  ['Antigravity', 'toggleAgyUsage', '/api/desktop/ui'],
]) {
  test(`toggling the ${name} strip POSTs, then pushes the new state immediately`, async () => {
    const { sandbox, posted } = load(src);
    let pushed = 0;
    sandbox.pushDesktop = () => { pushed++; };
    sandbox[toggle]();
    assert.ok(posted.some((p) => p.url === endpoint), `expected a POST to ${endpoint}`);
    await new Promise((r) => setTimeout(r, 10));      // let the promise chain settle
    assert.equal(pushed, 1,
      'the toggle must push the new state at once, not wait up to 5s for the heartbeat');
  });
}

// The other half of the contract lives in desktop.html: usage-strips.js calls
// window.pushDesktop, so the shell must publish it. Derived from the module, so
// adding another cross-file call here fails until the shell publishes that too.
test('every window.* function the module calls is published by the shell', () => {
  const called = new Set([...code.matchAll(/window\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
  const selfPublished = new Set([...code.matchAll(/window\.([A-Za-z_$][\w$]*)\s*=/g)].map((m) => m[1]));
  const DOM = new Set(['matchMedia', 'addEventListener', 'removeEventListener', 'setTimeout',
                       'clearTimeout', 'fetch', 'getComputedStyle', 'requestAnimationFrame']);
  const needed = [...called].filter((n) => !selfPublished.has(n) && !DOM.has(n));
  assert.ok(needed.length, 'expected at least one cross-file call (window.pushDesktop)');
  for (const n of needed) {
    assert.match(shell, new RegExp(`window\\.${n}\\s*=`),
      `usage-strips.js calls window.${n}() but shell/desktop.html never publishes it — ` +
      `the call would be a silent no-op.`);
  }
});

// A REFUSED toggle must not read as a flaky one. Claude-usage is operator-only
// (`_is_admin()`), so a 403 is the ORDINARY reply for every non-admin who clicks
// that row — and `fetch` resolves on it. With no `r.ok` the refusal ran the
// success path: the guard window was cleared, the optimistic ON state stayed up,
// and the next 5s heartbeat carried the server's unchanged value and flipped the
// row back OFF. The user saw a switch that does not stick; the reason was in the
// status code the code never read.
for (const [name, toggle, rowId] of [
  ['Claude', 'toggleClaudeUsage', 'claude'],
  ['Codex', 'toggleCodexUsage', 'codex'],
  ['Agy', 'toggleAgyUsage', 'agy'],
]) {
  test(`a refused ${name} toggle reverts at once and says why`, async () => {
    const { sandbox, plan } = load(src, { reply: { ok: false, status: 403 } });
    sandbox.pushDesktop = () => {};
    sandbox[`applyServer${name}Usage`](false, { enabled: false });   // starts OFF
    assert.equal(plan(rowId).isOn(), false);

    plan(rowId).toggle();                                            // the panel's switch
    assert.equal(plan(rowId).isOn(), true, 'optimistic while in flight');
    assert.equal(plan(rowId).note, '');
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(plan(rowId).isOn(), false,
      'the server refused, so the switch must go back NOW — not silently 5s later ' +
      'when a heartbeat happens to contradict it');
    assert.match(plan(rowId).note, /admin only/i,
      'and a 403 must be reported as what it is: this plan is admin-only');
    assert.equal(typeof sandbox[toggle], 'function');
  });

  test(`an unreachable server also reverts the ${name} toggle`, async () => {
    const { sandbox, plan } = load(src, { reply: { ok: false, status: 500 } });
    sandbox.pushDesktop = () => {};
    sandbox[`applyServer${name}Usage`](false, { enabled: false });
    sandbox[toggle]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(plan(rowId).isOn(), false, 'a 500 is not a yes');
    assert.match(plan(rowId).note, /Could not change \(500\)/,
      'and it must say something rather than leave the switch looking idle');
  });
}

test('the strips survive a shell that never published pushDesktop', () => {
  const { sandbox } = load(src);
  assert.doesNotThrow(() => sandbox.toggleClaudeUsage(), 'must not require pushDesktop to exist');
});

// A five-day-old Codex reading rendered as "8121m ago" — minutes stayed the unit
// long past the point where anyone counts in them.
test('the reading age is shown in the unit a person would use', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  const base = { enabled: true, session: { pct: .4, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } };
  sandbox.applyServerCodexUsage(true, Object.assign({}, base, { ageSec: 8121 * 60 }));
  assert.match(nodes['cx-strip'].innerHTML, /5d ago/);
  assert.doesNotMatch(nodes['cx-strip'].innerHTML, /8121m/);
  sandbox.applyServerCodexUsage(true, Object.assign({}, base, { ageSec: 3 * 3600 + 20 }));
  assert.match(nodes['cx-strip'].innerHTML, /3h ago/);
  sandbox.applyServerCodexUsage(true, Object.assign({}, base, { ageSec: 7 * 60 }));
  assert.match(nodes['cx-strip'].innerHTML, /7m ago/);
  sandbox.applyServerClaudeUsage(true, Object.assign({}, base, { ageSec: 2 * 86400 + 3600 }));
  assert.match(nodes['cu-strip'].innerHTML, /2d ago/);
});

// When the account cannot be asked, the server says so in `note`; the strip
// shows it, beside the log-based numbers when there are any and instead of the
// "waiting" text when there are none.
test('a weekly-only Codex reading keeps the session slot so week stays aligned', () => {
  const { sandbox, nodes } = load(src);
  sandbox.applyServerCodexUsage(true, { enabled: true, session: null,
    weekly: { pct: .13, reset: Math.floor(Date.now() / 1000) + 86400 },
    note: 'account unreachable' });
  const html = nodes['cx-strip'].innerHTML;
  assert.match(html, /cu-lbl">wk</);
  assert.match(html, /13%/);
  assert.match(html, /resets in/);
  assert.match(html, /account unreachable/);
  assert.match(html, /cu-lbl">5h<.*cu-pct">—<.*cu-lbl">wk</);
  assert.doesNotMatch(html, /waiting for first/);
  assert.equal((html.match(/class="cu-seg"/g) || []).length, 2);
});

test('the Codex strip surfaces the server note', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, { enabled: true, note: 'Codex login expired — run codex to refresh',
    session: { pct: .4, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } });
  assert.match(nodes['cx-strip'].innerHTML, /login expired/);
  assert.match(nodes['cx-strip'].innerHTML, /40%/, 'the last numbers still show');
  sandbox.applyServerCodexUsage(true, { enabled: true, note: 'account unreachable' });
  assert.match(nodes['cx-strip'].innerHTML, /account unreachable/);
  assert.doesNotMatch(nodes['cx-strip'].innerHTML, /waiting for first/);
});

test('the strip ✕ is on the LEFT, the opposite side from every window close (2026-09-13)', () => {
  // Floating windows close at their top-RIGHT. The usage strip is full-width
  // and sits directly above them, so a ✕ in ITS top-right read as one of
  // theirs — except that it turns the feature off on every device the user
  // owns, not just this window. Opposite corner, opposite meaning.
  const x = shell.match(/\.cu-strip \.cu-x \{[^}]*\}/);
  assert.ok(x, '.cu-strip .cu-x rule must be present');
  assert.match(x[0], /\bleft:\s*\d/, 'the strip ✕ must be pinned to the left');
  assert.doesNotMatch(x[0], /\bright:\s*\d/, 'and never to the right');

  // The window close button it must not be confused with is still on the right:
  // it is the LAST control in a flex titlebar whose name flexes to fill.
  assert.match(shell, /\.win-titlebar \.wt-name \{ flex: 1 1 auto;/);
  assert.match(shell, /wt-min[\s\S]{0,80}wt-max[\s\S]{0,80}wt-close/,
    'close stays last in the titlebar control order (i.e. rightmost)');
});

test('the ✕ gutter is reserved on the side the ✕ is actually on', () => {
  // The ✕ is out of flow, so without padding on its own side the brand text
  // slides under it. Both paddings are checked because they were swapped as a
  // pair — 40px total either way, so no metric column moves.
  const base = shell.match(/\.cu-strip \{[^}]*\}/);
  assert.ok(base, '.cu-strip rule must be present');
  const pad = base[0].match(/padding:\s*(\d+)px\s+(\d+)px\s+(\d+)px\s+(\d+)px/);
  assert.ok(pad, '.cu-strip must set a four-value padding');
  assert.ok(+pad[4] >= 26, `left gutter must seat the ✕, got ${pad[4]}px`);
  assert.ok(+pad[2] <= 12, `right side no longer reserves a gutter, got ${pad[2]}px`);

  // ...and the phone rule must not claw that gutter back.
  const narrow = shell.match(/@media \(max-width: 680px\)[^{]*\{\s*\.cu-strips \{[\s\S]*?\n  \}/);
  assert.ok(narrow, 'the phone media query must be present');
  const npad = narrow[0].match(/\.cu-strip \{[^}]*padding:\s*\d+px\s+\d+px\s+\d+px\s+(\d+)px/);
  assert.ok(npad && +npad[1] >= 26, 'a phone still seats the ✕ in a left gutter');
});

// Both strips are rows of ONE grid on a phone, so they must emit the same cells
// in the same order whatever they have to say. Claude used to drop an expired
// session window altogether, which would now put "wk" in the "5h" column.
test('both strips emit the same cells, placeholders included', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  const cells = (html) => (html.match(/class="(cu-brand|cu-lbl|cu-bar|cu-pct|cu-dim|cu-asof[^"]*)"/g) || [])
    .map((c) => c.replace(/class="|"/g, '').split(' ')[0]);
  const ROW = ['cu-brand', 'cu-lbl', 'cu-bar', 'cu-pct', 'cu-dim', 'cu-lbl', 'cu-bar', 'cu-pct', 'cu-dim'];
  sandbox.applyServerClaudeUsage(true, { enabled: true, ageSec: 300,
    session: { pct: .42, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } });
  assert.deepEqual(cells(nodes['cu-strip'].innerHTML), ROW);
  sandbox.applyServerClaudeUsage(true, { enabled: true,                 // fresh, session expired
    session: { pct: .42, reset: now - 5 }, weekly: { pct: .1, reset: now + 86400 } });
  assert.deepEqual(cells(nodes['cu-strip'].innerHTML), ROW);
  assert.match(nodes['cu-strip'].innerHTML, /cu-lbl">5h<.*cu-pct">—<.*cu-lbl">wk</);
  sandbox.applyServerCodexUsage(true, { enabled: true, session: null,
    weekly: { pct: .13, reset: now + 86400 } });
  assert.deepEqual(cells(nodes['cx-strip'].innerHTML), ROW);
});

// Antigravity (v1.38.184) is the third row. It is the same implementation as
// Codex with different names, so what is pinned here is what differs: its own
// POST field, the group named in the tooltip, and the short phone name.
test('the Antigravity strip renders the same row and names its quota group', () => {
  const { sandbox, nodes, rows, posted } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerAgyUsage(true, { enabled: true, ageSec: 30,
    session: { pct: .25, reset: now + 3600, group: 'Claude and GPT models' },
    weekly: { pct: .6, reset: now + 3 * 86400, group: 'Gemini Models' } });
  const html = nodes['ag-strip'].innerHTML;
  assert.equal(nodes['ag-strip'].hidden, false);
  assert.ok(rows.planlimits.classList.contains('cu-on'));
  assert.match(html, /cu-long">Antigravity<\/span><span class="cu-short">Agy</);
  assert.match(html, /title="session \(5h\), Claude and GPT models 25%/);
  assert.match(html, /title="week \(7d\), Gemini Models 60%/);
  assert.match(html, /cu-lbl">5h<.*25%.*cu-lbl">wk<.*60%/);
  // An untouched bucket has no window running: a number, no countdown, and it
  // must not be mistaken for an expired reading.
  sandbox.applyServerAgyUsage(true, { enabled: true, ageSec: 30,
    session: { pct: 0, reset: null, group: 'Claude and GPT models' },
    weekly: { pct: 0, reset: now + 7 * 86400, group: 'Gemini Models' } });
  assert.match(nodes['ag-strip'].innerHTML, /cu-lbl">5h<.*cu-pct">0%<\/span><span class="cu-dim"><\/span>/);
  sandbox.applyServerAgyUsage(true, { enabled: true, note: 'signed out — run agy to sign in' });
  assert.match(nodes['ag-strip'].innerHTML, /signed out/);
  sandbox.toggleAgyUsage();
  assert.equal(JSON.parse(posted[0].opt.body).agyUsage, false);
  assert.equal(nodes['ag-strip'].hidden, true);
});

test('the weekly limit sits in the weekly column, whichever pool it belongs to', () => {
  // v1.38.186 labelled the halves by pool, which put Gemini's WEEKLY limit in
  // the first column, under Claude's and Codex's "5h" (user, 2026-11-27). The
  // columns are windows again; the pool is in the tooltip, and an idle 5h limit
  // from another pool is a dash, not a 0%.
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerAgyUsage(true, { enabled: true, ageSec: 30, session: null,
    weekly: { pct: .8, reset: now + 6 * 86400, group: 'Gemini Models' } });
  const html = nodes['ag-strip'].innerHTML;
  assert.match(html, /cu-lbl">5h<\/span><span class="cu-bar"><\/span><span class="cu-pct">—<.*cu-lbl">wk<.*80%/);
  assert.match(html, /title="week \(7d\), Gemini Models 80%/);
  assert.doesNotMatch(src, /segs/);
});

test('each row carries its product mark inside the name cell', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  const d = { enabled: true, session: { pct: .1, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } };
  sandbox.applyServerClaudeUsage(true, d);
  sandbox.applyServerCodexUsage(true, d);
  sandbox.applyServerAgyUsage(true, d);
  const fills = ['cu-strip', 'cx-strip', 'ag-strip'].map((id) => {
    const m = nodes[id].innerHTML.match(/^<span class="cu-brand"[^>]*><svg class="cu-logo" viewBox="[\d ]+" aria-hidden="true"><path fill="(#[0-9a-f]{6})"/);
    assert.ok(m, id + ' must start with a logo inside its name cell');
    return m[1];
  });
  assert.equal(new Set(fills).size, 3, 'three different marks');
});

test('the shell wires the Antigravity toggle end to end', () => {
  const appreg = fs.readFileSync(path.join(__dirname, 'appreg.js'), 'utf8');
  assert.ok(!/agyusage|codexusage|claudeusage/.test(appreg + shell), 'the per-plan Start-menu entries are gone');
  assert.match(shell, /window\.applyServerAgyUsage\(d\.agy_usage, d\.agy\)/);
});

test('on a desktop each provider is its own pill (2026-11-26)', () => {
  // Three providers on one line read as one run of twelve numbers.
  const wide = shell.match(/@media \(min-width: 681px\) \{\s*\.cu-strips \{[\s\S]*?\n  \}/);
  assert.ok(wide, 'the desktop pill rule must be present');
  assert.match(wide[0], /\.cu-strip \{[^}]*border: 1px solid[^}]*border-radius: 8px;/);
  assert.match(wide[0], /\.cu-strips \{ gap: 4px 10px;/, 'a real gap between providers');
  assert.match(wide[0], /\.cu-strip \.cu-seg ~ \.cu-seg \{ margin-left: 8px; \}/, '5h and wk stand apart');
  // The pill must not take the phone's shared grid with it.
  assert.doesNotMatch(wide[0], /subgrid/);
});

// The fit step, against a fake wrapper whose width is its text. What matters is
// the ORDER things are given up in, and that a reset text is emptied rather than
// removed — on a phone it is a grid cell.
function fitHarness(narrow, room) {
  const mk = (data, text) => ({ dataset: data, textContent: text, hidden: false });
  const dims = [
    mk({ full: '2h 10m (2:30 PM)', mid: '2h 10m', min: '2h10m', at: '2:30 PM' }, ''),
    mk({ full: '3d 4h (Thu 10 AM)', mid: '3d 4h', min: '3d4h', at: 'Thu 10 AM' }, ''),
  ];
  const ages = [];                                 // the age text is gone (v1.38.188)
  const strips = [{ offsetTop: 0 }, { offsetTop: 0 }];
  const classes = new Set();
  const len = () => dims.concat(ages).reduce((n, d) => n + d.textContent.length, 0);
  const wrap = {
    hidden: false, clientWidth: room,
    get scrollWidth() { return len(); },
    classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
    querySelector: () => strips[0],
    querySelectorAll: (sel) => {
      if (sel.indexOf('cu-dim') >= 0) return dims;
      if (sel.indexOf('cu-asof') >= 0) return ages;
      strips[1].offsetTop = len() > room ? 24 : 0;       // desktop: too long = wrapped
      return strips;
    },
    addEventListener(type, fn) { wrap['on' + type] = fn; },
  };
  const { sandbox } = load(src);
  sandbox.document.getElementById = (id) => (id === 'cu-strips' ? wrap : null);
  sandbox.matchMedia = () => ({ matches: narrow });
  return { sandbox, wrap, dims, ages, classes, text: () => dims.map((d) => d.textContent) };
}

test('a phone keeps the countdown as long as it can, then empties it', () => {
  let h = fitHarness(true, 100);
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h 10m', '3d 4h']);
  assert.ok(!h.classes.has('tight'));
  h = fitHarness(true, 9);                        // "2h 10m" + "3d 4h" is 11
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h10m', '3d4h']);
  h = fitHarness(true, 4);
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['', '']);
  assert.ok(h.classes.has('tight'));
  assert.ok(h.dims.every((d) => d.hidden === false), 'emptied, never hidden: the cell must stay');
});

test('a tablet only chooses text: the stylesheet gives every plan the same width', () => {
  const h = fitHarness(false, 5);
  h.sandbox.matchMedia = (q) => ({ matches: q === h.sandbox.VT_TABLET_MQ });
  h.sandbox.document.body = { classList: { contains: (c) => c === 'is-touch' } };
  const rows = [{ scrollWidth: 50, clientWidth: 50 }];
  const all = h.wrap.querySelectorAll;
  h.wrap.querySelectorAll = (s) => (/, /.test(s) ? rows : all(s));
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h 10m', '3d 4h'], 'never the long form, however the lines wrap');
  assert.ok(!h.classes.has('tight'));
  rows[0].scrollWidth = 60;
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h10m', '3d4h']);
  assert.ok(h.classes.has('tight'), 'the name goes before a number does');
  assert.ok(shell.includes('@media ' + h.sandbox.VT_TABLET_MQ + ' {'), 'the same query on both sides');
  assert.match(shell, /body\.is-touch \.cu-strips \{ display: grid; grid-auto-flow: column; grid-auto-columns: minmax\(0, 1fr\)/);
});

// "1m ago" at the end of every row cost a phone a whole column to say the
// reading was current (user, 2026-11-26). A current row now says nothing; an
// old one is greyed, and the age moved to the name's tooltip.
test('an old reading greys the row instead of printing its age', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  const base = { enabled: true, session: { pct: .4, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } };
  for (const [fn, id] of [['applyServerClaudeUsage', 'cu-strip'], ['applyServerCodexUsage', 'cx-strip'],
                          ['applyServerAgyUsage', 'ag-strip']]) {
    sandbox[fn](true, Object.assign({}, base, { ageSec: 5 * 60 }));
    assert.ok(!nodes[id].classList.contains('cu-old'), id + ': five minutes is current');
    assert.doesNotMatch(nodes[id].innerHTML, /cu-asof/);
    assert.doesNotMatch(nodes[id].innerHTML.replace(/title="[^"]*"/g, ''), /ago/, 'no age text in the row');
    assert.match(nodes[id].innerHTML, /title="[^"]*read 5m ago"/, 'the age is still in the tooltip');
    sandbox[fn](true, Object.assign({}, base, { ageSec: 16 * 60 }));
    assert.ok(nodes[id].classList.contains('cu-old'), id + ': sixteen minutes is old');
    assert.match(nodes[id].innerHTML, /40%/, 'the last numbers stay');
    sandbox[fn](true, Object.assign({}, base, { ageSec: 30, stale: true }));
    assert.ok(nodes[id].classList.contains('cu-old'), id + ': the server calling it stale is enough');
    sandbox[fn](true, Object.assign({}, base, { ageSec: 30 }));
    assert.ok(!nodes[id].classList.contains('cu-old'), id + ': a fresh reading brings the colour back');
  }
  assert.match(shell, /\.cu-strip\.cu-old \.cu-fill\.crit \{ background: #55606e; \}/);
});

test('a desktop shows the clock time unless that costs a second line', () => {
  let h = fitHarness(false, 200);
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h 10m (2:30 PM)', '3d 4h (Thu 10 AM)']);
  h = fitHarness(false, 30);                      // full wraps, countdown alone does not
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h 10m', '3d 4h']);
  h = fitHarness(false, 5);                       // wraps either way: two lines of room
  h.sandbox.vtFitUsage();
  assert.deepEqual(h.text(), ['2h 10m (2:30 PM)', '3d 4h (Thu 10 AM)']);
  assert.ok(!h.classes.has('tight'));
});

// ==========================================================================
// desktop.html — the shell's own two "states something it does not know" bugs.
//
// The shell's main script is one ~4,000-line IIFE that cannot be instantiated
// without most of a browser, so these tests lift the exact functions under test
// out of the SHIPPED file by name (brace-matched, not copied) and run that
// source in a sandbox with their free variables stubbed. It is the real code —
// change it and these see the change — without pretending to boot a desktop.
// ==========================================================================

// Brace-matched extraction. Every brace inside a string literal in these
// functions happens to be balanced ('{}' , {} ), so a plain counter is safe; if
// that ever stops being true this throws rather than extracting nonsense.
function cut(sig, { optional = false } = {}) {
  const i = shell.indexOf('\n  ' + sig);
  if (i < 0) {
    if (optional) return '';
    assert.fail(`desktop.html no longer contains "${sig}"`);
  }
  const start = shell.indexOf('{', i);
  let depth = 0;
  for (let j = start; j < shell.length; j++) {
    if (shell[j] === '{') depth++;
    else if (shell[j] === '}' && --depth === 0) return shell.slice(i, j + 1) + ';\n';
  }
  assert.fail(`unbalanced braces extracting ${sig}`);
}

function shellSandbox(parts, opts = {}) {
  opts = opts || {};
  const nodes = { 'wp-host': el('wp-host'), 'sys-warn': el('sys-warn') };
  nodes['sys-warn'].children = [];
  nodes['sys-warn'].appendChild = function (c) { nodes['sys-warn'].children.push(c); };
  Object.defineProperty(nodes['sys-warn'], 'innerHTML', {
    set(v) { if (v === '') nodes['sys-warn'].children.length = 0; }, get() { return ''; },
  });
  const stats = el('tb-stats');
  stats.querySelectorAll = () => [];
  stats.appendChild = (node) => { nodes[node.id] = node; };
  const rows = { sysstats: el('row-sysstats') };
  let stored = opts.sysStats === undefined ? '1' : opts.sysStats;
  const document = {
    getElementById: (id) => nodes[id] || null,
    querySelector(sel) {
      if (sel === '.tb-stats') return stats;
      const m = String(sel).match(/data-id="([a-z]+)"/);
      return m ? rows[m[1]] || null : null;
    },
    querySelectorAll: () => [],
    createElement: () => el('new'), addEventListener() {}, body: el('body'), hidden: false,
  };
  const posted = [];
  const prelude = `
    var terminalCount = 0, runningGlobal = [], lastResetEpoch = null;
    var INSTANCE_ID = 'i', openApps = [], active = null, persistTimer = null;
    var hbLastOkAt = 0, hbMissed = 0, hbHostLine = '';
    var sysStatsOverrideUntil = 0;
    function markMenuRunning() {} function clearAllLocal() {} function closeApp() {}
    function onDesktopResp() {}   // replaced by the real one when a test extracts it
    function pushDesktop() {} function noteHeartbeat() {} function renderHeartbeatAge() {}
    window.vibeCheckAuth = function () {};   // the real one re-checks the session cookie
    function hbAgeText() { return '?'; } function noteToggleRefusal() {}
    function noteHostname() {}   // tab title; covered by tab-title.test.js
    var VibeDeskState = { resetDecision: function () { return 'none'; },
                          closeTargetsFor: function () { return []; } };
  `;
  const sandbox = {
    VibeSystemTray: require('./system-tray.js'),
    document, console, Date, Math, JSON, String, Number, Object, Array, Promise,
    setTimeout, clearTimeout, Error,
    localStorage: { getItem: () => stored, setItem: (k, v) => { stored = v; }, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    fetch: (url, opt) => { posted.push({ url, opt }); return opts.reply === 'reject'
      ? Promise.reject(new Error('offline'))
      : Promise.resolve(Object.assign({ json: () => Promise.resolve({}) }, opts.reply || { ok: true, status: 200 })); },
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  vm.runInNewContext(prelude + parts, sandbox, { filename: 'desktop.html' });
  return { sandbox, nodes, stats, rows, posted, stored: () => stored };
}

// --- the disk-full banner --------------------------------------------------
// `renderWarnings(undefined)` coerces to [] — which is the ALL-CLEAR render. A
// heartbeat that simply did not carry `warnings` therefore wiped a live
// "disk 96% full" banner off the screen. Not knowing is not the same as nothing
// being wrong.
test('a heartbeat with no warnings key leaves a live warning banner alone', () => {
  const h = shellSandbox(cut('function onDesktopResp') + cut('function renderWarnings'));
  h.sandbox.onDesktopResp({ warnings: [{ id: 'disk', level: 'critical', text: 'disk 96% full' }] });
  assert.equal(h.nodes['sys-warn'].children.length, 1, 'the banner shows while the server reports it');

  h.sandbox.onDesktopResp({ running: [] });          // a reply that says nothing about warnings
  assert.equal(h.nodes['sys-warn'].children.length, 1,
    'a payload that does not mention warnings must not CLEAR them — the disk is still full, ' +
    'and the user just watched the alarm disappear on its own');

  h.sandbox.onDesktopResp({ warnings: [] });         // an explicit all-clear still clears
  assert.equal(h.nodes['sys-warn'].children.length, 0, 'an explicit empty list is an all-clear');
});

// --- the frozen taskbar ----------------------------------------------------
test('taskbar stats stop claiming to be live once the heartbeat stops', async () => {
  const parts = cut('function renderSysStats') + cut('function pushDesktop') +
    cut('function hbAgeText', { optional: true }) +
    cut('function renderHeartbeatAge', { optional: true }) +
    cut('function noteHeartbeat', { optional: true });
  const h = shellSandbox(parts, { reply: 'reject' });
  // One good beat's worth of figures, rendered exactly as the heartbeat does.
  h.sandbox.renderSysStats({ hostname: 'z20', uptime: '23h 27m', cpu_percent: 12 });
  const live = h.nodes['wp-host'].textContent;
  assert.match(live, /z20/);
  assert.match(live, /23h 27m/);

  await h.sandbox.pushDesktop();      // beat 1 fails
  assert.equal(h.nodes['wp-host'].textContent, live, 'one dropped beat is not worth a word');
  await h.sandbox.pushDesktop();      // beat 2 fails
  const shown = h.nodes['wp-host'].textContent;
  assert.notEqual(shown, live,
    '"up 23h 27m" is a clock. Once the heartbeat feeding it has stopped, leaving it ' +
    'unchanged states a measurement the shell no longer has.');
  assert.match(shown, /ago/,
    'and it must say how old the reading is, in the same idiom as the usage strips');
  assert.ok(h.stats.classList.contains('tb-stale'),
    'the taskbar figures beside it are just as frozen and must be marked too');
});

// --- a refused toggle ------------------------------------------------------
test('a refused System-Stats toggle goes back and says why', async () => {
  const parts = cut('function sysStatsOn') + cut('function applySysStats') +
    cut('function setSysStatsLocal') + cut('function noteToggleRefusal', { optional: true }) +
    cut('window.toggleSysStats = function');
  const h = shellSandbox(parts, { sysStats: '1', reply: { ok: false, status: 403 } });
  assert.equal(h.stored(), '1', 'starts on');
  h.sandbox.window.toggleSysStats();
  assert.equal(h.stored(), '0', 'optimistic while the POST is in flight');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.stored(), '1',
    'the server refused: the switch must return to the state the server is actually in, ' +
    'now — not be contradicted by a heartbeat 5s later, which reads as a broken toggle');
  assert.equal(h.stats.style.display, '', 'and the stats it hid must come back');
});

// -- the pace ---------------------------------------------------------------
// The server sends, per window, where the current rate of use leads
// (usage_history.pace): `end` = the fraction at the reset, `full` = when the
// limit is reached, only if that is before the reset.

test('a pace that stays under the limit draws a projection and keeps the reset text', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, { enabled: true, updated: now,
    session: { pct: .26, reset: now + 3 * 3600 }, weekly: { pct: .5, reset: now + 3 * 86400 },
    pace: { session: { perHour: .16, end: .74, full: null, basis: 'recent' } } });
  const html = nodes['cx-strip'].innerHTML;
  assert.match(html, /<span class="cu-proj" style="width:74%"><\/span><span class="cu-fill " style="width:26%">/,
    'the projection sits behind the fill, out to where the window ends');
  assert.ok(!html.includes('cu-hot') && !html.includes('⚠'), 'nothing to warn about');
  assert.match(html, /At this pace: about 74% at the reset/);
  assert.match(html, /data-mid="\d+h \d+m"/, 'the reset countdown is still what the row shows');
  assert.equal((html.match(/cu-proj/g) || []).length, 1, 'the weekly window had no pace and draws none');
});

test('a pace that reaches the limit first never replaces the reset text or adds a warning sign', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerClaudeUsage(true, { enabled: true, updated: now,
    session: { pct: .6, reset: now + 2 * 3600 }, weekly: { pct: .5, reset: now + 3 * 86400 },
    pace: { session: { perHour: .5, end: 1, full: now + 48 * 60, basis: 'recent' },
            weekly: { perHour: .001, end: .57, full: null, basis: 'average' } } });
  const html = nodes['cu-strip'].innerHTML;
  const segs = html.split('<span class="cu-seg').slice(1);
  assert.equal(segs.length, 2);
  // The row still says when it RESETS, in every width the fitter can pick.
  assert.match(segs[0], /data-full="\d+h \d+m \([^)]+\)" data-mid="\d+h \d+m" data-min="\d+h\d+m" data-at="[^"⚠]+"/);
  assert.ok(!html.includes('⚠') && !html.includes('cu-hot') && !/>[^<]*full in/.test(html),
    'no warning sign, no amber, no "full in" on the row');
  // The projection bar and the tooltip carry it instead.
  assert.match(segs[0], /cu-proj" style="width:100%"/);
  assert.match(segs[0], /title="[^"]*resets in \d+h \d+m, at [^.]+\. At this pace the limit is reached in 4[78]m \([^)]+\), 1h 1[12]m before the reset"/);
  assert.match(segs[1], /cu-proj" style="width:57%"/);
  assert.ok(!/cu-hot/.test(shell) && !/cu-hot/.test(src));
});

test('a pace is ignored when it cannot be right', () => {
  const { sandbox, nodes } = load(src);
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, { enabled: true, updated: now,
    session: { pct: .6, reset: now + 3600 }, weekly: { pct: 1, reset: now + 86400 },
    pace: { session: { end: .9, full: now + 7200 },                 // "full" AFTER the reset
            weekly: { end: 1, full: null, basis: 'limit' } } });    // already at the limit
  const html = nodes['cx-strip'].innerHTML;
  assert.ok(!html.includes('cu-hot') && !html.includes('⚠'));
  assert.ok(!/limit is reached/.test(html));
  assert.ok(!/about 100% at the reset/.test(html), 'a window at its limit has no "at this pace" to report');
  // No pace at all (the server had too little to go on) changes nothing.
  sandbox.applyServerCodexUsage(true, { enabled: true, updated: now,
    session: { pct: .6, reset: now + 3600 }, weekly: { pct: .2, reset: now + 86400 } });
  assert.ok(!nodes['cx-strip'].innerHTML.includes('cu-proj'));
});

test('an old reading shows no projection', () => {
  assert.match(shell, /\.cu-strip\.cu-old \.cu-proj \{ display: none; \}/);
  assert.match(shell, /\.cu-strip \.cu-bar \{ position: relative;/, 'the projection is positioned inside the bar');
});

// ---- one Start-menu entry, one panel ---------------------------------------
// Claude Limit / Codex Limit / Antigravity Limit were three Start-menu switches.
// They are rows of one panel now, under a master switch.

test('every plan registers itself, in the order the bars are shown', () => {
  const { sandbox } = load(src);
  assert.deepStrictEqual([...sandbox.vtPlans.map((p) => p.id + ':' + p.label + ':' + p.logo)],
    ['claude:Claude:claude', 'codex:Codex:codex', 'agy:Antigravity:agy']);
  const appreg = fs.readFileSync(path.join(__dirname, 'appreg.js'), 'utf8');
  assert.match(appreg, /planlimits: \{ label: 'Plan Limits'[^}]*section: 'utilities', toggle: true \}/);
  assert.match(shell, /else if \(id === 'planlimits'\) \{ closeMenu\(\); if \(window\.openPlanLimits\) window\.openPlanLimits\(\); \}/);
  assert.match(shell, /window\.applyServerUsageShow\(d\.usage_show\)/);
});

test('the Start-menu row counts the plans that are on', () => {
  const { sandbox, rows } = load(src);
  const now = Math.floor(Date.now() / 1000);
  const desc = () => rows.planlimits.querySelector('.sm-desc').textContent;
  const d = { enabled: true, session: { pct: .1, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } };
  sandbox.applyServerCodexUsage(true, d);
  assert.equal(desc(), '1 on');
  sandbox.applyServerClaudeUsage(true, d);
  sandbox.applyServerAgyUsage(true, d);
  assert.equal(desc(), '3 on');
  sandbox.applyServerUsageShow(false);
  assert.equal(desc(), 'Hidden');
  assert.equal(rows.planlimits.classList.contains('cu-on'), false, 'hidden bars are not "on"');
  sandbox.applyServerUsageShow(true);
  assert.equal(desc(), '3 on', 'the same set comes back');
});

test('the master switch hides every bar without changing any plan', async () => {
  const { sandbox, nodes, posted, plan } = load(src);
  sandbox.pushDesktop = () => { sandbox.pushed = (sandbox.pushed || 0) + 1; };
  nodes['cu-strips'] = el('cu-strips');
  nodes['cu-strips'].querySelector = () => ({});          // "some strip is visible"
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, { enabled: true, session: { pct: .1, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } });
  assert.equal(nodes['cu-strips'].hidden, false);
  sandbox.toggleUsageShow();
  assert.equal(nodes['cu-strips'].hidden, true, 'hidden at once');
  assert.equal(plan('codex').isOn(), true, 'the plan itself is still switched on');
  assert.equal(nodes['cx-strip'].hidden, false, 'and its strip is untouched inside the hidden wrapper');
  assert.deepStrictEqual(JSON.parse(posted[0].opt.body), { usageShow: false });
  assert.equal(posted[0].url, '/api/desktop/ui');
  // A heartbeat that still carries the OLD value must not flip it back mid-POST.
  sandbox.applyServerUsageShow(true);
  assert.equal(nodes['cu-strips'].hidden, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sandbox.pushed, 1, 'then the server is asked for the confirmed state');
  sandbox.applyServerUsageShow(true);
  assert.equal(nodes['cu-strips'].hidden, false, 'and after the POST the server is believed again');
});

test('a refused master switch goes back and says why', async () => {
  const { sandbox, nodes } = load(src, { reply: { ok: false, status: 500 } });
  nodes['cu-strips'] = el('cu-strips');
  nodes['cu-strips'].querySelector = () => ({});
  nodes['pl-body'] = el('pl-body');
  sandbox.toggleUsageShow();
  assert.equal(nodes['cu-strips'].hidden, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(nodes['cu-strips'].hidden, false);
  assert.match(nodes['pl-body'].innerHTML, /Could not change \(500\)/);
});

test('the panel shows the master switch first, then a switch per plan with its state in words', () => {
  const { sandbox, nodes, plan } = load(src);
  nodes['pl-body'] = el('pl-body');
  const now = Math.floor(Date.now() / 1000);
  sandbox.applyServerCodexUsage(true, { enabled: true, session: { pct: .1, reset: now + 3600 }, weekly: { pct: .1, reset: now + 86400 } });
  const html = nodes['pl-body'].innerHTML;
  const sw = [...html.matchAll(/aria-checked="(true|false)" aria-label="([^"]+)" data-plan="([^"]+)"><span class="pl-knob"><\/span><span class="pl-state">(On|Off)</g)]
    .map((m) => m[3] + '=' + m[1] + '/' + m[4]);
  assert.deepStrictEqual(sw, ['*=true/On', 'claude=false/Off', 'codex=true/On', 'agy=false/Off']);
  assert.ok(html.indexOf('pl-master') < html.indexOf('pl-plans'), 'the master switch is on top');
  assert.match(html, /role="switch"/);
  // A plan's refusal note is shown on its own row.
  plan('claude').note = 'Admin only — not changed';
  sandbox.vtPlanChanged();
  assert.match(nodes['pl-body'].innerHTML, /Claude<\/span><span class="pl-note">Admin only — not changed</);
  // With the master off the plan rows are dimmed but keep their own state.
  sandbox.applyServerUsageShow(false);
  assert.match(nodes['pl-body'].innerHTML, /class="pl-plans pl-dim"/);
  assert.match(nodes['pl-body'].innerHTML, /Hidden — your choices below are kept/);
  assert.match(nodes['pl-body'].innerHTML, /aria-checked="true" aria-label="Codex"/);
});

test('a phone on its side: the script and the stylesheet agree on when that is', () => {
  const mq = src.match(/VT_SHORT_MQ = '([^']+)'/)[1];
  assert.ok(shell.includes('@media ' + mq + ' {'), 'desktop.html must use the same query');
  for (const f of ['../apps/everyday/files/filesx.html', '../apps/everyday/terminal/terminals.html']) {
    assert.ok(fs.readFileSync(path.join(__dirname, f), 'utf8').includes('@media ' + mq + ' {'), f);
  }
  // Portrait is named: an Android keyboard makes a portrait phone this short too.
  assert.match(mq, /orientation: landscape/);
});
