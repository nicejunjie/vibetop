// Slice, driven through the REAL page code (slice.html's inline script, run in
// a vm with a stub DOM — see the harness below).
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

  // opts.store: boot on an earlier page's storage — which is what a reload is.
  const store = opts.store || new Map();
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
  new vm.Script(src, { filename: path.basename(htmlPath) + " inline" }).runInContext(sandbox);
  return { g: window.__g, els, store, sandbox, document, docListeners, winListeners, runTimers() { const t = sandbox.__timers.splice(0); t.forEach((f) => f()); } };
}
// --- end harness

const PAGE = process.env.VTSLICE_SRC || path.join(__dirname, "slice.html");
const EXPORT = "{ segHits: segHits, slice: slice, step: step, spawn: spawn, newGame: newGame," +
  " st: function () { return { items: items, halves: halves, lives: lives, score: score, state: state," +
  " combo: combo, maxCombo: maxCombo, sliced: sliced, W: W, H: H," +
  " waves: waves, sess: sess, paused: paused }; }, frame: frame }";

// Park an item at a spot, motionless, so a swipe can be aimed at it.
function park(g, kind, x, y) {
  const it = g.spawn(kind);
  it.x = x; it.y = y; it.vx = 0; it.vy = 0;
  return it;
}

test("segHits: the segment, not the infinite line, decides", () => {
  const { g } = loadGame(PAGE, EXPORT);
  assert.ok(g.segHits(0, 0, 100, 0, 50, 10, 12));
  assert.ok(!g.segHits(0, 0, 100, 0, 50, 20, 12));
  assert.ok(!g.segHits(0, 0, 100, 0, 130, 0, 12), "past the end of the stroke");
  assert.ok(g.segHits(0, 0, 100, 0, 108, 0, 12), "within r of the endpoint");
  assert.ok(g.segHits(5, 5, 5, 5, 0, 0, 8), "a zero-length segment is a point");
});

test("a swipe through a fruit slices it once and scores", () => {
  const { g, els, store } = loadGame(PAGE, EXPORT);
  const it = park(g, "fruit", 200, 300);
  assert.equal(g.slice(100, 300, 300, 300), 1);
  assert.ok(it.dead);
  assert.equal(g.slice(100, 300, 300, 300), 0, "a dead fruit is not sliced twice");
  const s = g.st();
  assert.equal(s.score, 1);
  assert.equal(s.halves.length, 2);
  assert.equal(els.score.textContent, 1);
  assert.equal(store.get("vt-slice-best"), "1");
  g.step(0.016);
  assert.equal(g.st().items.length, 0, "the sliced fruit leaves play");
});

test("three in one stroke is a combo worth a bonus", () => {
  const { g } = loadGame(PAGE, EXPORT);
  park(g, "fruit", 100, 300); park(g, "fruit", 200, 300); park(g, "fruit", 300, 300);
  g.slice(50, 300, 150, 300); g.slice(150, 300, 250, 300); g.slice(250, 300, 350, 300);
  assert.equal(g.st().score, 3);
  g.step(0.3);                                 // the combo window closes
  const s = g.st();
  assert.equal(s.score, 6, "3 fruit + a 3-point combo bonus");
  assert.equal(s.maxCombo, 3);
  assert.equal(s.combo, 0);
});

test("two separate cuts are not a combo", () => {
  const { g } = loadGame(PAGE, EXPORT);
  park(g, "fruit", 100, 300);
  g.slice(50, 300, 150, 300);
  g.step(0.3);
  park(g, "fruit", 200, 300);
  g.slice(150, 300, 250, 300);
  g.step(0.3);
  assert.equal(g.st().score, 2);
  assert.equal(g.st().maxCombo, 1);
});

test("touching a bomb ends the game and records it", () => {
  const { g, els, sandbox, runTimers } = loadGame(PAGE, EXPORT);
  park(g, "fruit", 100, 300);
  park(g, "bomb", 200, 300);
  g.slice(50, 300, 250, 300);
  const s = g.st();
  assert.equal(s.state, "over");
  assert.equal(s.score, 1);
  assert.equal(g.slice(0, 0, 400, 700), 0, "no slicing after the end");
  runTimers();
  assert.ok(els.overlay.classList.contains("show"));
  assert.equal(els.ovIcon.textContent, "💥");
  const VS = sandbox.window.vibeScores;
  assert.equal(VS.stats("slice", "").n, 1);
  assert.deepEqual(Array.from(VS.list({ game: "slice" }), (e) => e.v), [1]);
});

test("a dropped fruit costs a life; a dropped bomb does not; three is the end", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const H = g.st().H;
  const fall = (kind) => { const it = park(g, kind, 100, H + 200); it.vy = 10; g.step(0.001); };
  fall("bomb");
  assert.equal(g.st().lives, 3);
  fall("fruit"); assert.equal(g.st().lives, 2);
  fall("fruit"); assert.equal(g.st().lives, 1);
  assert.equal(g.st().state, "play");
  fall("fruit");
  assert.equal(g.st().lives, 0);
  assert.equal(g.st().state, "over");
});

test("a launched fruit rises into view and falls back out", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const { W, H } = g.st();
  for (let n = 0; n < 30; n++) {
    const it = g.spawn("fruit");
    let top = Infinity, steps = 0;
    while (g.st().items.includes(it) && steps++ < 2000) { g.step(0.01); top = Math.min(top, it.y); }
    assert.ok(top > 0 && top < H * 0.6, "peaked on screen (top=" + top + ")");
    assert.ok(it.x > -it.r && it.x < W + it.r, "came down roughly on screen");
    g.newGame();
  }
});

// --- the game in progress survives a reload ---------------------------------
// The run lived only in the page's memory, so a deploy reload or a phone
// discarding the tab threw it away. Each test here boots a SECOND page on the
// first one's storage, which is exactly what a reload is.
const KEY = "vt-slice-state";
const reopen = (h) => loadGame(PAGE, EXPORT, { store: h.store });
const fire = (list, ev) => (list || []).forEach((fn) => fn(ev || {}));
const tap = (h) => fire(h.els.cv.listeners.pointerdown, { pointerId: 1, clientX: 5, clientY: 5, preventDefault() {} });
// Run the page's own rAF loop for `secs` of wall time (it honours `paused`).
function run(h, secs, from) {
  let ts = from || 1000;
  for (const end = ts + secs * 1000; ts <= end; ts += 16) h.g.frame(ts);
  return ts;
}
const progress = (h) => {
  const s = h.g.st();
  return { score: s.score, lives: s.lives, waves: s.waves, sliced: s.sliced, maxCombo: s.maxCombo, sess: s.sess };
};
// Let the game throw `n` more waves, clearing each before it can fall.
function throwWaves(h, n) {
  const g = h.g, want = g.st().waves + n;
  for (let i = 0; g.st().waves < want && i < 5000; i++) { g.st().items.length = 0; g.step(0.05); }
  g.st().items.length = 0;
  assert.equal(g.st().waves, want);
}
// A run with something of everything: a paid combo, a lost life, a few waves.
function playABit(h) {
  const g = h.g, H = g.st().H;
  park(g, "fruit", 100, 300); park(g, "fruit", 200, 300); park(g, "fruit", 300, 300);
  g.slice(50, 300, 350, 300);
  g.step(0.3);                                           // combo closes: 3 + 3
  const it = park(g, "fruit", 100, H + 200); it.vy = 10; g.step(0.001);   // one dropped
  throwWaves(h, 2);
}

test("a reload brings back the same score, lives, waves and session", () => {
  const h = loadGame(PAGE, EXPORT);
  playABit(h);
  const before = progress(h);
  assert.equal(before.score, 6);
  assert.equal(before.lives, 2);
  assert.equal(before.maxCombo, 3);
  assert.equal(before.waves, 2);
  assert.ok(before.sess, "the run has a session id");

  const h2 = reopen(h);
  assert.deepStrictEqual(progress(h2), before);
  assert.equal(h2.g.st().state, "play");
  assert.equal(h2.g.st().items.length, 0, "fruit in the air is not carried over");
  assert.equal(h2.els.score.textContent, 6);
  assert.equal((h2.els.lives.innerHTML.match(/class="gone"/g) || []).length, 2, "the lives strip shows what is left");
  assert.ok(!h2.els.overlay.classList.contains("show"));
  assert.deepStrictEqual(progress(reopen(h2)), before, "and a second reload changes nothing");
});

test("waves keep their difficulty across a reload", () => {
  const h = loadGame(PAGE, EXPORT);
  throwWaves(h, 9);
  assert.equal(h.g.st().state, "play");
  assert.equal(reopen(h).g.st().waves, 9);
});

test("a restored run is held until tapped: nothing falls, nothing is lost", () => {
  const h = loadGame(PAGE, EXPORT);
  playABit(h);
  const before = progress(h);
  const h2 = reopen(h);
  assert.equal(h2.g.st().paused, true);
  let ts = run(h2, 30);                                  // half a minute, nobody there
  assert.deepStrictEqual(progress(h2), before, "no wave thrown, no life lost while held");
  assert.equal(h2.g.st().items.length, 0);

  tap(h2);
  assert.equal(h2.g.st().paused, false, "a tap on the board lets it go");
  run(h2, 2, ts + 16);
  assert.ok(h2.g.st().waves > before.waves, "and the next wave is thrown");
});

test("a fresh game is not held, and New releases a held one", () => {
  const h = loadGame(PAGE, EXPORT);
  assert.equal(h.g.st().paused, false, "no save: the first game starts as it always did");
  playABit(h);
  const h2 = reopen(h);
  assert.equal(h2.g.st().paused, true);
  fire(h2.els.newBtn.listeners.click);
  assert.equal(h2.g.st().paused, false);
  assert.equal(h2.g.st().score, 0);
});

test("hiding the page saves, including a combo not yet paid out", () => {
  const h = loadGame(PAGE, EXPORT);
  park(h.g, "fruit", 100, 300); park(h.g, "fruit", 200, 300); park(h.g, "fruit", 300, 300);
  h.g.slice(50, 300, 350, 300);
  assert.equal(h.g.st().score, 3, "the bonus is still pending");
  h.store.delete(KEY);                                   // only the hide below may write it
  h.document.hidden = true;
  fire(h.docListeners.visibilitychange);
  assert.ok(h.store.get(KEY), "visibilitychange (hidden) wrote the run");
  h.store.delete(KEY);
  fire(h.winListeners.pagehide);
  assert.ok(h.store.get(KEY), "pagehide wrote the run");

  const s = reopen(h).g.st();
  assert.equal(s.score, 6, "the interrupted combo still pays its bonus, once");
  assert.equal(s.maxCombo, 3);
  assert.equal(s.combo, 0);
  assert.equal(reopen(h).g.st().score, 6, "not again on the next reload");
});

test("New game replaces the saved run, so a reload does not resurrect the old one", () => {
  const h = loadGame(PAGE, EXPORT);
  playABit(h);
  const old = progress(h);
  h.g.newGame();
  const h2 = reopen(h);
  const s = progress(h2);
  assert.equal(s.score, 0);
  assert.equal(s.lives, 3);
  assert.equal(s.waves, 0);
  assert.notEqual(s.sess, old.sess, "a new game is a new session");
  assert.equal(s.sess, h.g.st().sess, "which the reload keeps");
});

test("a damaged or missing save gives a clean fresh game", () => {
  const good = { score: 6, lives: 2, waves: 4, sliced: 3, combo: 0, maxCombo: 3, sess: "g1-1" };
  const bad = [
    null, "", "{not json", "null", "[]", "7", '"x"', "{}",
    { ...good, score: -1 }, { ...good, score: 1e9 }, { ...good, score: 2.5 }, { ...good, score: "6" },
    { ...good, score: 2 },                                // fewer points than fruit sliced
    { ...good, lives: 0 }, { ...good, lives: 99 }, { ...good, lives: null },
    { ...good, waves: -3 }, { ...good, waves: 1e12 }, { ...good, waves: "4" },
    { ...good, sliced: -1 }, { ...good, sliced: 1.5 },
    { ...good, maxCombo: 50 }, { ...good, combo: 50 }, { ...good, combo: -1 },
  ];
  for (const b of bad) {
    const store = new Map();
    if (b !== null) store.set(KEY, typeof b === "string" ? b : JSON.stringify(b));
    const label = "payload " + JSON.stringify(b);
    let h;
    assert.doesNotThrow(() => { h = loadGame(PAGE, EXPORT, { store }); }, label);
    const s = h.g.st();
    assert.deepStrictEqual([s.score, s.lives, s.waves, s.sliced, s.maxCombo, s.state, s.paused],
      [0, 3, 0, 0, 0, "play", false], label);
    assert.ok(s.sess, label);
    assert.equal(h.els.score.textContent, "0", label);
  }
  // the control: the same payload, undamaged, IS restored
  const ok = loadGame(PAGE, EXPORT, { store: new Map([[KEY, JSON.stringify(good)]]) });
  assert.equal(ok.g.st().score, 6);
  // a save without a usable session id keeps the run and gets a fresh id
  const noSess = loadGame(PAGE, EXPORT, { store: new Map([[KEY, JSON.stringify({ ...good, sess: 5 })]]) });
  assert.equal(noSess.g.st().score, 6);
  assert.ok(typeof noSess.g.st().sess === "string" && noSess.g.st().sess);
});

test("a finished game is not resurrected and not counted twice", () => {
  const h = loadGame(PAGE, EXPORT);
  park(h.g, "fruit", 100, 300);
  park(h.g, "bomb", 200, 300);
  h.g.slice(50, 300, 250, 300);
  assert.equal(h.g.st().state, "over");
  assert.ok(!h.store.has(KEY), "game over erases the save at once");
  h.runTimers();
  h.document.hidden = true;
  fire(h.docListeners.visibilitychange);
  fire(h.winListeners.pagehide);
  assert.ok(!h.store.has(KEY), "and hiding the page afterwards does not write it back");

  const h2 = reopen(h);
  const s = h2.g.st();
  assert.deepStrictEqual([s.score, s.lives, s.state, s.paused], [0, 3, "play", false], "the next visit is a fresh game");
  h2.runTimers();
  const VS = h2.sandbox.window.vibeScores;
  assert.equal(VS.stats("slice", "").n, 1, "still one game played");
  assert.deepEqual(Array.from(VS.list({ game: "slice" }), (e) => e.v), [1], "and one row on the board");
});

test("a run restored and then finished is one game and one leaderboard row", () => {
  const h = loadGame(PAGE, EXPORT);
  playABit(h);
  const h2 = reopen(h);
  tap(h2);
  park(h2.g, "fruit", 100, 300);
  park(h2.g, "bomb", 200, 300);
  h2.g.slice(50, 300, 250, 300);
  h2.runTimers();
  const VS = h2.sandbox.window.vibeScores;
  assert.equal(VS.stats("slice", "").n, 1);
  assert.deepEqual(Array.from(VS.list({ game: "slice" }), (e) => [e.v, e.s]), [[7, h.g.st().sess]]);
});
