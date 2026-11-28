// Stack, driven through the REAL page code (stack.html's inline script, run in
// a vm with a stub DOM — see the harness below). Nothing here re-implements the
// cut maths; a copied formula would keep passing after the shipped one drifted.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// --- harness: run the page's REAL inline game script in a vm with a stub DOM.
// The page has no exports, so ONE line is spliced in before its boot() call to
// hand the closure's functions out; the splice asserts its anchor, so a
// restructured page fails loudly here instead of quietly testing nothing.
function loadGame(htmlPath, exportExpr, opts) {
  opts = opts || {};
  const HTML = fs.readFileSync(htmlPath, "utf8");
  const blocks = [...HTML.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1]).filter((s) => s.includes("function boot()"));
  assert.strictEqual(blocks.length, 1, "exactly one inline block owns the game");
  const ANCHOR = "\n  boot();\n";
  assert.strictEqual(blocks[0].split(ANCHOR).length - 1, 1, "the boot() kickoff anchor is unique");
  const src = blocks[0].replace(ANCHOR, "\n  window.__g = " + exportExpr + ";\n  boot();\n");

  // opts.storage seeds localStorage BEFORE the page boots: booting a second
  // page on the first one's storage is exactly what a reload is.
  const store = new Map(Object.entries(opts.storage || {}));
  const noop = () => {};
  const ctx2d = new Proxy({}, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === "createLinearGradient" || k === "createRadialGradient") return () => ({ addColorStop: noop });
      if (k === "measureText") return () => ({ width: 10 });
      return noop;
    },
    set(t, k, v) { t[k] = v; return true; },
  });
  const els = {};
  function makeEl(id) {
    const cls = new Set();
    return {
      id, style: {}, dataset: {}, textContent: "", innerHTML: "", width: 0, height: 0,
      clientWidth: opts.w || 390, clientHeight: opts.h || 700, tagName: "DIV",
      listeners: {},
      classList: {
        add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)),
        contains: (c) => cls.has(c), toggle: (c, f) => ((f ?? !cls.has(c)) ? cls.add(c) : cls.delete(c)),
      },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      getContext: () => ctx2d,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: opts.w || 390, height: opts.h || 700 }),
      setPointerCapture: noop, appendChild: noop, querySelectorAll: () => [], remove: noop,
    };
  }
  const docListeners = {};
  const document = {
    documentElement: makeEl("html"), head: makeEl("head"), hidden: false,
    getElementById: (id) => (els[id] = els[id] || makeEl(id)),
    createElement: () => makeEl(""),
    addEventListener: (t, fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
  };
  const winListeners = {};
  const window = {
    devicePixelRatio: 1, parent: null,
    addEventListener: (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn); },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k),
    },
  };
  window.parent = window;
  const rafs = [];
  const sandbox = {
    window, document, localStorage: window.localStorage, navigator: {},
    requestAnimationFrame: (fn) => rafs.push(fn),
    setTimeout: (fn) => { sandbox.__timers.push(fn); return 1; }, clearTimeout: noop,
    MutationObserver: function () { this.observe = noop; },
    vibeConfirm: () => Promise.resolve(false),
    Math, Date, JSON, Object, Array, String, Number, isFinite, parseInt, Promise,
    __timers: [],
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const GS = fs.readFileSync(path.join(__dirname, "..", "..", "..", "shared", "gamescore.js"), "utf8");
  new vm.Script(GS, { filename: "gamescore.js" }).runInContext(sandbox);
  window.vibeScores = sandbox.window.vibeScores;
  sandbox.vibeScores = window.vibeScores;
  // Count (never replace) the real leaderboard calls the page makes.
  const calls = { session: 0, finish: 0, record: 0 };
  ["session", "finish", "record"].forEach((k) => {
    const real = window.vibeScores[k];
    window.vibeScores[k] = function () { calls[k]++; return real.apply(this, arguments); };
  });
  new vm.Script(src, { filename: path.basename(htmlPath) + " inline" }).runInContext(sandbox);
  return { g: window.__g, els, store, sandbox, document, docListeners, winListeners, calls, runTimers() { const t = sandbox.__timers.splice(0); t.forEach((f) => f()); } };
}
// --- end harness

const PAGE = process.env.VTSTACK_SRC || path.join(__dirname, "stack.html");
const EXPORT = "{ settle: settle, drop: drop, step: step, newGame: newGame," +
  " st: function () { return { tower: tower, cur: cur, state: state, combo: combo, perfects: perfects," +
  " maxCombo: maxCombo, hue: hue0, sess: sess, debris: debris }; } }";

test("settle: exact-ish is perfect, an offset is cut, no overlap is a miss", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const top = { x: 100, w: 100 };
  const p = g.settle(top, { x: 103, w: 100 });
  assert.ok(p.perfect, "within the perfect tolerance");
  assert.deepEqual({ ...p.block }, { x: 100, w: 100 });
  assert.equal(p.cut, null);

  const right = g.settle(top, { x: 130, w: 100 });
  assert.ok(!right.perfect);
  assert.deepEqual({ ...right.block }, { x: 130, w: 70 });
  assert.deepEqual({ ...right.cut }, { x: 200, w: 30 });

  const left = g.settle(top, { x: 60, w: 100 });
  assert.deepEqual({ ...left.block }, { x: 100, w: 60 });
  assert.deepEqual({ ...left.cut }, { x: 60, w: 40 });

  assert.ok(g.settle(top, { x: 200, w: 100 }).miss, "touching edges is not overlap");
  assert.ok(g.settle(top, { x: -20, w: 100 }).miss, "fully left of the top is a miss");
  assert.equal(g.settle(top, { x: 50, w: 100 }).miss, undefined, "partial overlap is not a miss");
});

test("dropping builds the tower, trims it, and keeps the score + best", () => {
  const { g, els, store } = loadGame(PAGE, EXPORT);
  let s = g.st();
  const base = s.tower[0];
  s.cur.x = base.x + 20;                    // 20 off: cut, no perfect
  g.drop();
  s = g.st();
  assert.equal(s.tower.length, 2);
  assert.equal(s.tower[1].w, base.w - 20);
  assert.equal(s.combo, 0);
  assert.equal(els.score.textContent, 1);
  assert.equal(store.get("vt-stack-best"), "1");
  assert.equal(s.cur.w, s.tower[1].w, "the next block is as wide as the new top");
});

test("three perfects in a row grow the block back", () => {
  const { g } = loadGame(PAGE, EXPORT);
  let s = g.st();
  s.cur.x = s.tower[0].x + 30; g.drop();      // shrink first so there is room to grow
  const narrow = g.st().tower[1].w;
  for (let i = 0; i < 3; i++) { s = g.st(); s.cur.x = s.tower[s.tower.length - 1].x; g.drop(); }
  s = g.st();
  assert.equal(s.combo, 3);
  assert.equal(s.perfects, 3);
  assert.equal(s.tower[2].w, narrow, "perfect #1 keeps the width");
  assert.equal(s.tower[3].w, narrow, "perfect #2 keeps the width");
  assert.ok(s.tower[4].w > narrow, "perfect #3 grows it");
});

test("a complete miss ends the game and records it once", () => {
  const { g, els, sandbox, runTimers } = loadGame(PAGE, EXPORT);
  let s = g.st();
  s.cur.x = s.tower[0].x + 20; g.drop();
  s = g.st();
  s.cur.x = 290;                               // far right of a 160-wide-ish top
  s.tower[s.tower.length - 1].x = 0;
  g.drop();
  assert.equal(g.st().state, "over");
  g.drop();                                    // taps after the end do nothing
  assert.equal(g.st().tower.length, 2);
  runTimers();
  assert.ok(els.overlay.classList.contains("show"));
  const VS = sandbox.window.vibeScores;
  assert.equal(VS.stats("stack", "").n, 1);
  assert.deepEqual(Array.from(VS.list({ game: "stack" }), (e) => e.v), [1]);
});

test("the moving block bounces between its bounds", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const s = g.st();
  const d0 = s.cur.dir;
  for (let i = 0; i < 400; i++) g.step(0.016);
  assert.ok(s.cur.x >= -s.cur.w * 0.6 - 1e-9 && s.cur.x <= 300 - s.cur.w * 0.4 + 1e-9);
  let flipped = false;
  for (let i = 0; i < 400 && !flipped; i++) { g.step(0.016); if (s.cur.dir !== d0) flipped = true; }
  assert.ok(flipped, "it turned around");
});

// --- the game in progress survives a reload ---------------------------------
// The tower lived only in the page's memory, so a deploy reload or a phone
// discarding the idle tab started the player from the ground again. `reopen`
// boots a SECOND page on the first one's storage, which is what a reload is.
const KEY = "vt-stack-state";
const reopen = (p) => loadGame(PAGE, EXPORT, { storage: Object.fromEntries(p.store) });
const plain = (tower) => tower.map((b) => ({ x: b.x, w: b.w }));
// Play a short run through the real drop(): one cut, then three perfects.
function playRun(p) {
  let s = p.g.st();
  s.cur.x = s.tower[0].x + 30; p.g.drop();
  for (let i = 0; i < 3; i++) { s = p.g.st(); s.cur.x = s.tower[s.tower.length - 1].x; p.g.drop(); }
  return p.g.st();
}

test("a reload brings back the same tower, counters, colour and session", () => {
  const a = loadGame(PAGE, EXPORT);
  const was = playRun(a);
  assert.equal(was.tower.length, 5);
  assert.equal(a.calls.session, 1);

  const b = reopen(a);
  const now = b.g.st();
  assert.deepEqual(plain(now.tower), plain(was.tower), "the tower is the one that was left");
  assert.equal(b.els.score.textContent, 4, "the floor count is back on the bar");
  assert.equal(now.combo, 3);
  assert.equal(now.maxCombo, 3);
  assert.equal(now.perfects, 3);
  assert.equal(now.hue, was.hue, "same colours");
  assert.equal(now.sess, was.sess, "the run keeps its leaderboard row");
  assert.equal(b.calls.session, 0, "no new session was opened");
  assert.equal(now.state, "play");
  assert.ok(!b.els.overlay.classList.contains("show"));

  // a fresh block is sliding, exactly as drop() would have spawned it
  assert.equal(now.cur.w, now.tower[4].w);
  assert.equal(now.cur.dir, was.cur.dir);
  assert.equal(now.cur.v, was.cur.v);

  // and the run carries on: the combo that was building still counts
  now.cur.x = now.tower[4].x; b.g.drop();
  assert.equal(b.g.st().combo, 4);
  assert.equal(b.g.st().tower.length, 6);
  assert.equal(reopen(b).g.st().tower.length, 6, "the next reload sees the newer tower");
});

test("a restored game costs nothing while nobody touches it", () => {
  const a = loadGame(PAGE, EXPORT);
  playRun(a);
  const b = reopen(a);
  const before = b.store.get(KEY);
  for (let i = 0; i < 4000; i++) b.g.step(0.05);      // minutes of the block sliding unattended
  b.runTimers();
  const s = b.g.st();
  assert.equal(s.state, "play");
  assert.equal(s.tower.length, 5);
  assert.equal(b.calls.finish, 0);
  assert.equal(b.calls.record, 0);
  assert.equal(b.store.get(KEY), before, "nothing is written per frame");
});

test("the tower is saved when the page is hidden or unloaded", () => {
  const a = loadGame(PAGE, EXPORT);
  playRun(a);
  const saved = a.store.get(KEY);
  a.store.delete(KEY);
  a.document.hidden = true;
  a.docListeners.visibilitychange.forEach((f) => f());
  assert.equal(a.store.get(KEY), saved, "visibilitychange (hidden) writes it");
  a.store.delete(KEY);
  a.winListeners.pagehide.forEach((f) => f());
  assert.equal(a.store.get(KEY), saved, "pagehide writes it");
});

test("New replaces the saved run, so a reload does not resurrect the old tower", () => {
  const a = loadGame(PAGE, EXPORT);
  const old = playRun(a).sess;
  a.els.newBtn.listeners.click[0]();
  const fresh = a.g.st();
  assert.notEqual(fresh.sess, old);

  const b = reopen(a);
  const s = b.g.st();
  assert.equal(s.tower.length, 1);
  assert.equal(s.state, "ready");
  assert.equal(s.perfects, 0);
  assert.equal(b.els.score.textContent, 0);
  assert.equal(s.sess, fresh.sess, "the new game's own session, not the old one");
  assert.equal(s.hue, fresh.hue);
});

test("a damaged or missing save deals a fresh game instead of a broken tower", () => {
  const good = { tower: [70, 160, 100, 130], combo: 0, maxCombo: 0, perfects: 0, hue: 10, sess: "g1-1" };
  const ok = loadGame(PAGE, EXPORT, { storage: { [KEY]: JSON.stringify(good) } });
  assert.equal(ok.g.st().tower.length, 2, "the control payload itself is accepted");
  const w = (o) => JSON.stringify(Object.assign({}, good, o));
  const bad = [
    "", "{not json", "null", "7", "[]", "{}",
    w({ tower: "nope" }),
    w({ tower: [] }),
    w({ tower: [70, 160, 100] }),                       // odd length
    w({ tower: [0, 300, 0, 300] }),                     // not the real base
    w({ tower: [70, 160, 100, 200] }),                  // wider than the base
    w({ tower: [70, 160, 100, 0] }),                    // no width
    w({ tower: [70, 160, 100, -5] }),
    w({ tower: [70, 160, 100, "130"] }),
    w({ tower: [70, 160, 100, null] }),
    w({ tower: [70, 160, 260, 30] }),                   // hanging in mid-air
    w({ tower: [70, 160, 100, 20, 100, 150] }),         // grew back far more than a combo allows
    w({ tower: new Array(20004).fill(1) }),             // absurdly long
    w({ combo: -1 }), w({ combo: 1.5 }), w({ combo: "2" }),
    w({ perfects: 9 }),                                 // more perfects than floors
    w({ perfects: 1, maxCombo: 1, combo: 1, tower: [70, 160] }),
    w({ maxCombo: 1 }),                                 // a combo with no perfects behind it
    w({ hue: 400 }), w({ hue: null }),
  ];
  bad.forEach((raw) => {
    let p;
    assert.doesNotThrow(() => { p = loadGame(PAGE, EXPORT, { storage: { [KEY]: raw } }); }, "boot survives " + raw.slice(0, 60));
    const s = p.g.st();
    assert.equal(s.tower.length, 1, "fresh deal for " + raw.slice(0, 60));
    assert.deepEqual(plain(s.tower), [{ x: 70, w: 160 }]);
    assert.equal(s.state, "ready");
    assert.equal(s.combo, 0);
    assert.equal(p.els.score.textContent, "0");
    assert.equal(p.calls.session, 1);
    assert.ok(s.cur && isFinite(s.cur.x) && s.cur.w === 160, "a sane block is sliding");
  });
  // a save without a usable session id is still a game; it just gets a new row
  const noSess = loadGame(PAGE, EXPORT, { storage: { [KEY]: w({ sess: 5 }) } });
  assert.equal(noSess.g.st().tower.length, 2);
  assert.equal(noSess.calls.session, 1);
});

test("a fallen tower is counted once and a reload does not bring it back", () => {
  const a = loadGame(PAGE, EXPORT);
  let s = playRun(a);
  assert.ok(a.store.has(KEY));
  s.cur.x = s.tower[s.tower.length - 1].x + 400;      // nowhere near
  a.g.drop();
  assert.equal(a.g.st().state, "over");
  assert.ok(!a.store.has(KEY), "the save goes the moment the tower falls");
  a.document.hidden = true;                            // leaving on the game-over card writes nothing back
  a.docListeners.visibilitychange.forEach((f) => f());
  a.winListeners.pagehide.forEach((f) => f());
  assert.ok(!a.store.has(KEY));
  a.runTimers();
  assert.equal(a.calls.finish, 1);
  assert.equal(a.calls.record, 1);

  const b = reopen(a);
  b.runTimers();
  s = b.g.st();
  assert.equal(s.tower.length, 1, "a fresh tower, not the fallen one");
  assert.equal(s.state, "ready");
  assert.ok(!b.els.overlay.classList.contains("show"));
  assert.equal(b.calls.finish, 0, "the stats already have that game");
  assert.equal(b.calls.record, 0);
  const VS = b.sandbox.window.vibeScores;
  assert.equal(VS.stats("stack", "").n, 1);
  assert.deepEqual(Array.from(VS.list({ game: "stack" }), (e) => e.v), [4]);
  assert.equal(b.els.best.textContent, 4, "the best survives as before");
});

test("a restored run that then falls is still one leaderboard row", () => {
  const a = loadGame(PAGE, EXPORT);
  playRun(a);
  const b = reopen(a);
  const s = b.g.st();
  s.cur.x = s.tower[4].x + 400;
  b.g.drop();
  b.runTimers();
  const VS = b.sandbox.window.vibeScores;
  assert.equal(VS.stats("stack", "").n, 1);
  assert.deepEqual(Array.from(VS.list({ game: "stack" }), (e) => e.v), [4]);
  assert.ok(b.els.overlay.classList.contains("show"));
});

test("the save is a flat list of numbers, two per floor", () => {
  const a = loadGame(PAGE, EXPORT);
  playRun(a);
  const st = JSON.parse(a.store.get(KEY));
  assert.equal(st.tower.length, 10);
  assert.ok(st.tower.every((n) => typeof n === "number"));
  assert.deepEqual(Object.keys(st).sort(), ["combo", "hue", "maxCombo", "perfects", "sess", "tower"]);
});
