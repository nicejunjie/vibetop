// Merge Drop, driven through the REAL page code (mergedrop.html's inline
// script, run in a vm with a stub DOM — see the harness below). The physics is
// exercised as shipped: no constant or formula is copied in here.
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

  // opts.storage seeds localStorage BEFORE the page boots — a second page
  // booted on the first one's storage is exactly what a reload is.
  const store = new Map(Object.entries(opts.storage || {}));
  const writes = [];                       // every key written, in order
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
      setItem: (k, v) => { writes.push(k); store.set(k, String(v)); },
      removeItem: (k) => store.delete(k),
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
  // count the session ids handed out: a restored run must not open a new one
  const counts = { session: 0 };
  const realSession = window.vibeScores.session;
  window.vibeScores.session = function () { counts.session++; return realSession.apply(this, arguments); };
  new vm.Script(src, { filename: path.basename(htmlPath) + " inline" }).runInContext(sandbox);
  return { g: window.__g, els, store, writes, counts, sandbox, document, docListeners, winListeners, runTimers() { const t = sandbox.__timers.splice(0); t.forEach((f) => f()); } };
}
// --- end harness

const PAGE = process.env.VTMERGE_SRC || path.join(__dirname, "mergedrop.html");
const EXPORT = "{ step: step, drop: drop, addBall: addBall, newGame: newGame," +
  " ICONS: ICONS, RADII: RADII, POINTS: POINTS, BOX_W: BOX_W, BOX_H: BOX_H, LINE: LINE," +
  " aim: function (x) { aimX = x; }, hold: function (l) { held = l; }," +
  " st: function () { return { balls: balls, score: score, state: state, topLevel: topLevel," +
  " danger: danger, cool: cool, held: held, next: next, sess: sess, ids: ids, waiting: waiting }; }," +
  " frame: frame }";

function run(g, secs) { for (let t = 0; t < secs; t += 1 / 60) g.step(1 / 60); }

test("the animal ladder matches the leaderboard's copy in gamescore.js", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const GS = fs.readFileSync(path.join(__dirname, "..", "..", "..", "shared", "gamescore.js"), "utf8");
  const m = GS.match(/var MERGE_ICONS = (\[[^\]]*\]);/);
  assert.ok(m, "gamescore.js still declares MERGE_ICONS");
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), Array.from(g.ICONS));
  assert.equal(g.RADII.length, g.ICONS.length);
  assert.equal(g.POINTS.length, g.ICONS.length);
});

test("two of a kind touching become one of the next kind, and score", () => {
  const { g, els } = loadGame(PAGE, EXPORT);
  g.addBall(150, 400, 2); g.addBall(170, 400, 2);
  g.step(1 / 60);
  const s = g.st();
  assert.equal(s.balls.length, 1);
  assert.equal(s.balls[0].l, 3);
  assert.equal(s.score, g.POINTS[3]);
  assert.equal(s.topLevel, 3);
  assert.equal(els.score.textContent, g.POINTS[3]);
});

test("different kinds do not merge — they are pushed apart", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const a = g.addBall(150, 400, 2), b = g.addBall(160, 400, 3);
  run(g, 2);
  const s = g.st();
  assert.equal(s.balls.length, 2);
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  assert.ok(d >= a.r + b.r - 1, "no longer overlapping (d=" + d + ")");
});

test("a dropped ball falls and comes to rest on the floor", () => {
  const { g } = loadGame(PAGE, EXPORT);
  g.hold(4); g.aim(100);
  assert.ok(g.drop());
  run(g, 3);
  const b = g.st().balls[0];
  assert.ok(Math.abs(b.y - (g.BOX_H - b.r)) < 1, "resting on the floor (y=" + b.y + ")");
  assert.ok(Math.abs(b.y - b.py) < 0.01 && Math.abs(b.x - b.px) < 0.01, "and still");
});

test("dropping has a cooldown, and the aim is clamped inside the box", () => {
  const { g } = loadGame(PAGE, EXPORT);
  g.hold(5); g.aim(-500);
  assert.ok(g.drop());
  assert.ok(!g.drop(), "a second drop right away is refused");
  const b = g.st().balls[0];
  assert.equal(b.x, b.r, "clamped to the left wall");
  run(g, 0.5);
  g.aim(9999);
  assert.ok(g.drop());
  const c = g.st().balls[1];
  assert.equal(c.x, g.BOX_W - c.r);
});

test("a big pile settles: inside the box, no deep overlaps, at rest", () => {
  const { g } = loadGame(PAGE, EXPORT);
  // distinct-ish levels so the pile mostly stays a pile instead of merging away
  const lv = [0, 1, 2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 5, 1, 2, 3, 4, 0, 2, 4];
  lv.forEach((l, i) => { g.hold(l); g.aim(30 + ((i * 97) % 300)); g.drop(); run(g, 0.5); });
  run(g, 6);
  const s = g.st();
  let worst = 0, moving = 0;
  for (const a of s.balls) {
    assert.ok(a.x >= a.r - 0.5 && a.x <= g.BOX_W - a.r + 0.5, "inside the walls");
    assert.ok(a.y <= g.BOX_H - a.r + 0.5, "above the floor");
    moving = Math.max(moving, Math.hypot(a.x - a.px, a.y - a.py));
    for (const b of s.balls) if (a !== b) worst = Math.max(worst, a.r + b.r - Math.hypot(a.x - b.x, a.y - b.y));
  }
  assert.ok(worst < 3, "deepest overlap " + worst.toFixed(2));
  assert.ok(moving < 0.2, "settled (max per-step motion " + moving.toFixed(3) + ")");
  assert.ok(s.score > 0, "some merges happened along the way");
});

test("two whales merge into nothing and a 100-point bonus", () => {
  const { g } = loadGame(PAGE, EXPORT);
  const top = g.ICONS.length - 1;
  g.addBall(120, 400, top); g.addBall(200, 400, top);
  g.step(1 / 60);
  assert.equal(g.st().balls.length, 0);
  assert.equal(g.st().score, 100);
});

test("a ball resting over the line ends the game; a fresh drop passing it does not", () => {
  const { g, sandbox, runTimers, els } = loadGame(PAGE, EXPORT);
  const y = g.LINE - 30;
  const hold = (b) => { b.x = b.px = 180; b.y = b.py = y; };
  const fresh = g.addBall(180, y, 6);           // born just now
  for (let i = 0; i < 50; i++) { hold(fresh); g.step(1 / 60); }
  assert.equal(g.st().state, "play", "under a second old: still falling, not stuck");
  fresh.born = -10;
  for (let i = 0; i < 60 && g.st().state === "play"; i++) { hold(fresh); g.step(1 / 60); }
  assert.ok(g.st().danger > 0.5 && g.st().state === "play", "warning before the end");
  for (let i = 0; i < 120 && g.st().state === "play"; i++) { hold(fresh); g.step(1 / 60); }
  assert.equal(g.st().state, "over");
  runTimers();
  assert.ok(els.overlay.classList.contains("show"));
  assert.equal(sandbox.window.vibeScores.stats("merge", "").n, 1);
});

// --- the game in progress survives a reload ---------------------------------
// The pile lived only in the page's memory, so a deploy reload or a phone
// discarding the tab threw the run away. `reopen` boots a second page on the
// first one's storage, which is exactly what a reload is.
const KEY = "vt-merge-state";
const reopen = (p, opts = {}) => loadGame(PAGE, EXPORT, Object.assign({ storage: Object.fromEntries(p.store) }, opts));
const hide = (p) => { p.document.hidden = true; (p.docListeners.visibilitychange || []).forEach((f) => f()); };
const pile = (g) => g.st().balls.map((b) => ({ x: b.x, y: b.y, vx: b.x - b.px, vy: b.y - b.py, l: b.l }));
const samePile = (a, b, msg) => {
  assert.equal(a.length, b.length, msg + ": same number of animals");
  a.forEach((p, i) => {
    assert.equal(p.l, b[i].l, msg + ": animal " + i + " is the same kind");
    for (const k of ["x", "y", "vx", "vy"]) {
      assert.ok(Math.abs(p[k] - b[i][k]) < 1e-3, msg + ": animal " + i + " " + k + " " + b[i][k] + " vs " + p[k]);
    }
  });
};
// frames as the browser would deliver them (the rAF loop is what a player gets)
const frames = (g, secs, from = 1000) => { for (let t = 0; t <= secs * 1000; t += 16) g.frame(from + t); };
const touch = (p) => p.els.cv.listeners.pointerdown.forEach((f) => f({ pointerId: 1, clientX: 100, clientY: 100, preventDefault() {} }));
// a little game: a few drops, some of which merge
function playABit(g) {
  [[2, 80], [2, 84], [4, 250], [1, 180], [3, 300], [0, 40]].forEach(([l, x]) => { g.hold(l); g.aim(x); g.drop(); run(g, 0.7); });
  run(g, 3);
}

test("a reload brings back the same pile, score, pieces and session", () => {
  const a = loadGame(PAGE, EXPORT);
  playABit(a.g);
  const before = a.g.st();
  assert.ok(before.score > 0 && before.balls.length >= 3, "a game is under way");
  assert.equal(a.counts.session, 1);
  a.winListeners.pagehide.forEach((f) => f());     // a reload unloads the page first

  const b = reopen(a);
  const after = b.g.st();
  samePile(pile(b.g), pile(a.g), "after the reload");
  assert.equal(after.score, before.score);
  assert.equal(b.els.score.textContent, before.score, "the score is on screen");
  assert.equal(after.topLevel, before.topLevel);
  assert.equal(after.held, before.held, "the piece in hand");
  assert.equal(after.next, before.next, "and the one after it");
  assert.equal(b.els.next.textContent, b.g.ICONS[before.next]);
  assert.equal(after.ids, before.ids);
  assert.equal(after.state, "play");
  assert.equal(after.sess, before.sess, "the same run: one leaderboard row");
  assert.equal(b.counts.session, 0, "no new session id was opened");
  assert.ok(!b.els.overlay.classList.contains("show"));

  // and it plays on from there
  b.g.aim(180);
  assert.ok(b.g.drop(), "the player can drop straight away");
  run(b.g, 4);
  assert.ok(b.g.st().score >= before.score, "the score carries on from where it was");
  assert.ok(b.g.st().balls.length >= 1);
  hide(b);
  // a second reload sees the continued game, not the first save
  const c = reopen(b);
  samePile(pile(c.g), pile(b.g), "after the second reload");
  assert.equal(c.g.st().score, b.g.st().score);
  assert.equal(c.g.st().sess, before.sess);
});

test("the pile is written on a drop, after a merge and on hide — never per frame", () => {
  const a = loadGame(PAGE, EXPORT);
  const n = () => a.writes.filter((k) => k === KEY).length;
  const boot = n();
  assert.equal(boot, 1, "the fresh game is saved once");
  run(a.g, 2);
  assert.equal(n(), boot, "frames alone write nothing");
  a.g.hold(4); a.g.aim(100);
  a.g.drop();
  assert.equal(n(), boot + 1, "a drop is saved");
  run(a.g, 3);
  assert.equal(n(), boot + 1, "the fall and the landing are not");
  a.g.addBall(250, 400, 2); a.g.addBall(270, 400, 2);
  a.g.step(1 / 60);
  assert.equal(a.g.st().score, a.g.POINTS[3], "they merged");
  assert.equal(n(), boot + 1, "not on the merge frame itself");
  run(a.g, 1);
  assert.equal(n(), boot + 2, "once, after the merge has settled");
  assert.equal(JSON.parse(a.store.get(KEY)).score, a.g.POINTS[3]);
  hide(a);
  assert.equal(n(), boot + 3, "hiding the page saves");
  a.winListeners.pagehide.forEach((f) => f());
  assert.equal(n(), boot + 4, "and so does leaving it");
});

test("a pile caught in mid-air comes back exactly there and waits for the player", () => {
  const a = loadGame(PAGE, EXPORT);
  a.g.hold(3); a.g.aim(120); a.g.drop();
  run(a.g, 0.2);                                   // still falling
  const falling = pile(a.g)[0];
  assert.ok(falling.vy > 0.05 && falling.y < 300, "in the air, moving down");
  hide(a);                                         // the tab goes to the background

  const b = reopen(a);
  samePile(pile(b.g), [falling], "position and speed");
  assert.equal(b.g.st().waiting, true);
  frames(b.g, 5);
  samePile(pile(b.g), [falling], "five seconds untouched: nothing has moved");
  touch(b);
  assert.equal(b.g.st().waiting, false, "the first touch lets it go");
  frames(b.g, 3, 20000);
  const ball = b.g.st().balls[0];
  assert.ok(Math.abs(ball.y - (b.g.BOX_H - ball.r)) < 1, "and it lands (y=" + ball.y + ")");

  // the keyboard counts as a touch too
  const c = reopen(a);
  c.docListeners.keydown.forEach((f) => f({ key: "ArrowLeft", preventDefault() {} }));
  assert.equal(c.g.st().waiting, false);
});

test("a reload never ends the game: the line's timer starts over and waits", () => {
  const a = loadGame(PAGE, EXPORT);
  const y = a.g.LINE - 30;
  const stuck = a.g.addBall(180, y, 6);
  stuck.born = -10;
  const hold = (b) => { b.x = b.px = 180; b.y = b.py = y; };
  for (let i = 0; i < 80; i++) { hold(stuck); a.g.step(1 / 60); }
  assert.ok(a.g.st().danger > 1.2 && a.g.st().state === "play", "a moment from the end");
  hide(a);

  const b = reopen(a);
  assert.equal(b.g.st().danger, 0, "the timer is back to zero");
  assert.equal(b.g.st().balls.length, 1);
  frames(b.g, 10);
  assert.equal(b.g.st().state, "play", "ten seconds unattended: still in play");
  assert.equal(b.g.st().danger, 0);
  assert.equal(b.sandbox.window.vibeScores.stats("merge", "").n, 0, "nothing was counted");
});

test("New replaces the saved run, so a reload does not resurrect the old one", () => {
  const a = loadGame(PAGE, EXPORT);
  playABit(a.g);
  const old = a.g.st().sess;
  assert.ok(JSON.parse(a.store.get(KEY)).balls.length > 0);
  a.els.newBtn.listeners.click.forEach((f) => f());
  const saved = JSON.parse(a.store.get(KEY));
  assert.equal(saved.balls.length, 0, "the save is the new, empty box");
  assert.equal(saved.score, 0);
  assert.notEqual(saved.sess, old, "a new run, a new session id");

  const b = reopen(a);
  assert.equal(b.g.st().balls.length, 0);
  assert.equal(b.g.st().score, 0);
  assert.equal(b.g.st().sess, a.g.st().sess);
  assert.equal(b.g.st().held, a.g.st().held, "the same piece in hand — a reload is not a reroll");
  assert.equal(b.g.st().next, a.g.st().next);
});

test("a missing or damaged save deals a fresh game", () => {
  const ball = { x: 100, y: 500, px: 100, py: 500, l: 2, age: 5 };
  const good = { balls: [ball], score: 12, held: 1, next: 0, topLevel: 3, ids: 7, sess: "g1-1" };
  const w = (o) => JSON.stringify(Object.assign({}, good, o));
  const b = (o) => w({ balls: [Object.assign({}, ball, o)] });
  const bad = {
    "nothing stored": undefined,
    "empty string": "",
    "not JSON": "{balls:[",
    "null": "null",
    "a number": "7",
    "an array": "[]",
    "an old flag value": "1",
    "no balls": JSON.stringify({ score: 5, held: 0, next: 0, topLevel: 0 }),
    "balls not a list": w({ balls: { length: 1 } }),
    "a null ball": w({ balls: [null] }),
    "a level off the ladder": b({ l: 11 }),
    "a negative level": b({ l: -1 }),
    "a fractional level": b({ l: 1.5 }),
    "a level as text": b({ l: "2" }),
    "a position as text": b({ x: "100" }),
    "a null position": b({ y: null }),
    "outside the left wall": b({ x: -50 }),
    "outside the right wall": b({ x: 5000 }),
    "under the floor": b({ y: 900 }),
    "far above the box": b({ y: -99999 }),
    "a missing previous position": b({ px: undefined }),
    "too many balls": w({ balls: new Array(301).fill(ball) }),
    "a negative score": w({ score: -5 }),
    "a fractional score": w({ score: 1.5 }),
    "a score as text": w({ score: "999999" }),
    "an absurd score": w({ score: 1e300 }),
    "no score": w({ score: undefined }),
    "a held piece randLevel never deals": w({ held: 9 }),
    "a next piece off the ladder": w({ next: -1 }),
    "no held piece": w({ held: null }),
    "a top level off the ladder": w({ topLevel: 40 }),
  };
  for (const [name, raw] of Object.entries(bad)) {
    let p;
    assert.doesNotThrow(() => { p = loadGame(PAGE, EXPORT, { storage: raw === undefined ? {} : { [KEY]: raw } }); }, name);
    const s = p.g.st();
    assert.equal(s.balls.length, 0, name + ": an empty box");
    assert.equal(s.score, 0, name + ": score 0");
    assert.equal(s.state, "play", name);
    assert.equal(s.waiting, false, name + ": a fresh game does not wait");
    assert.equal(p.counts.session, 1, name + ": a new session");
    assert.ok(s.held >= 0 && s.held <= 4 && s.next >= 0 && s.next <= 4, name);
    assert.equal(JSON.parse(p.store.get(KEY)).balls.length, 0, name + ": the bad save is replaced");
    p.g.aim(180);
    assert.ok(p.g.drop(), name + ": playable");
    assert.doesNotThrow(() => run(p.g, 1), name);
  }
  // the control: the same payload undamaged IS restored
  const ok = loadGame(PAGE, EXPORT, { storage: { [KEY]: JSON.stringify(good) } });
  assert.equal(ok.g.st().score, 12);
  assert.equal(ok.g.st().balls.length, 1);
  assert.equal(ok.counts.session, 0);
});

test("a save with harmless gaps is restored, with the gaps made safe", () => {
  // a wild speed is tamed, a missing age/ids/session is filled in
  const raw = JSON.stringify({
    balls: [{ x: 100, y: 300, px: -4000, py: 9000, l: 2 }, { x: 250, y: 500, px: 250, py: 500, l: 5, age: -3 }],
    score: 40, held: 2, next: 1, topLevel: 5, ids: "x", sess: 42,
  });
  const p = loadGame(PAGE, EXPORT, { storage: { [KEY]: raw } });
  const s = p.g.st();
  assert.equal(s.balls.length, 2);
  assert.equal(s.score, 40);
  assert.equal(s.ids, 2, "ids recounted from the pile");
  assert.equal(p.counts.session, 1, "a save without a usable session id gets a fresh one");
  assert.equal(typeof s.sess, "string");
  for (const b of s.balls) {
    assert.ok(Math.abs(b.x - b.px) <= 8 && Math.abs(b.y - b.py) <= 8, "speed is bounded");
  }
  touch(p);
  assert.doesNotThrow(() => run(p.g, 3));
  for (const b of p.g.st().balls) {
    assert.ok(b.x >= b.r - 0.5 && b.x <= p.g.BOX_W - b.r + 0.5 && b.y <= p.g.BOX_H - b.r + 0.5, "still in the box");
  }
  assert.equal(p.g.st().state, "play");
});

test("a finished game is not kept: no second count, no resurrection", () => {
  const a = loadGame(PAGE, EXPORT);
  playABit(a.g);
  const y = a.g.LINE - 30;
  const stuck = a.g.addBall(180, y, 6);
  stuck.born = -10;
  for (let i = 0; i < 300 && a.g.st().state === "play"; i++) { stuck.x = stuck.px = 180; stuck.y = stuck.py = y; a.g.step(1 / 60); }
  assert.equal(a.g.st().state, "over");
  assert.ok(!a.store.has(KEY), "the save is dropped the moment the game ends");
  a.runTimers();
  const VS = a.sandbox.window.vibeScores;
  assert.equal(VS.stats("merge", "").n, 1);
  const rows = JSON.parse(JSON.stringify(VS.list({ game: "merge" })));
  assert.equal(rows.length, 1);

  // physics goes on under the card, the page is hidden, then unloaded
  run(a.g, 2);
  hide(a);
  a.winListeners.pagehide.forEach((f) => f());
  assert.ok(!a.store.has(KEY), "nothing writes the ended run back");

  const b = reopen(a);
  b.runTimers();
  assert.equal(b.g.st().balls.length, 0, "a fresh box");
  assert.equal(b.g.st().score, 0);
  assert.equal(b.g.st().state, "play");
  assert.ok(!b.els.overlay.classList.contains("show"));
  assert.equal(b.counts.session, 1, "a new run");
  const VS2 = b.sandbox.window.vibeScores;
  assert.equal(VS2.stats("merge", "").n, 1, "still one game played");
  assert.deepEqual(JSON.parse(JSON.stringify(VS2.list({ game: "merge" }))), rows, "still one row, unchanged");
  frames(b.g, 3);
  assert.equal(VS2.stats("merge", "").n, 1);
});
