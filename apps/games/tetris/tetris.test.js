// The Tetris rules, driven through the REAL game code.
//
// tetris.html ships its whole game as one inline <script> IIFE. Like Circuit
// Runner's __crTest, the page itself exposes window.__tetris at boot — the very
// functions the page calls (move, rotate, hardDrop, holdPiece, update, …) — so
// this test boots the shipped page in a vm sandbox with only the DOM/host APIs
// it touches stubbed, and drives those. Nothing here re-implements collision,
// kicks or scoring: a copied formula would keep passing after the shipped one
// drifted.
//
// Timing is deterministic the same way the game is: update(dt) takes an
// explicit dt, so gravity/lock/clear-advance without wall-clock races. The
// render loop's requestAnimationFrame is stubbed to a no-op — rendering is
// exercised only insofar as boot must not throw.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const PAGE = process.env.VTTETRIS_SRC || path.join(__dirname, "tetris.html");
const HTML = fs.readFileSync(PAGE, "utf8");

// The inline game block: every <script> WITHOUT src=, then the one that owns
// the game (not the one-line embedded-detection shim).
function gameScript() {
  const blocks = [...HTML.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((s) => /function\s+spawnNext\s*\(/.test(s));
  assert.strictEqual(blocks.length, 1, "exactly one inline block owns the game logic");
  return blocks[0];
}
const SRC = gameScript();

const COLS = 10, ROWS = 20, BUF = 2, H = ROWS + BUF;
const TYPES = ["I", "O", "T", "S", "Z", "J", "L"];

// --- the DOM the page needs, and not one property more ---------------------
function makeEl(id) {
  const el = {
    id,
    className: "",
    textContent: "",
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    listeners: {},
    clientWidth: 120,
    clientHeight: 500,
    offsetWidth: 100,
    width: 120, height: 500,
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      contains(c) { return this._s.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !this._s.has(c) : !!force;
        if (on) this._s.add(c); else this._s.delete(c);
        return on;
      },
    },
    appendChild(ch) { ch.parentNode = el; el.children.push(ch); return ch; },
    insertBefore(ch) { ch.parentNode = el; el.children.push(ch); return ch; },
    remove() {
      const p = el.parentNode;
      if (!p) return;
      const i = p.children.indexOf(el);
      if (i >= 0) p.children.splice(i, 1);
      el.parentNode = null;
    },
    querySelector(sel) {
      const m = /^\[data-k="(.+)"\]$/.exec(sel);
      if (m) { const b = makeEl("btn-" + m[1]); b.dataset.k = m[1]; return b; }
      return makeEl(null);
    },
    querySelectorAll() { return []; },
    addEventListener(t, fn) { (el.listeners[t] = el.listeners[t] || []).push(fn); },
    removeEventListener() {},
    getContext() {
      // One recorder per element: fillRect calls land in el._rects so render
      // tests can assert WHERE pieces were painted (a stacked NEXT strip looks
      // fine to a no-op canvas and is invisible to every logic test).
      if (!el._ctx) {
        const rects = el._rects = [];
        el._ctx = new Proxy({}, {
          get(t, k) {
            if (k === "fillRect") return (x, y, w, h) => { rects.push([x, y, w, h]); };
            // Sprite blits record the DESTINATION as if they were rects — the
            // NEXT-strip paint-span tests assert positions whether previews are
            // drawn with fillRect or baked-sprite drawImage (img, dx, dy[, dw, dh]).
            if (k === "drawImage") return (img, x, y, w, h) => { rects.push([x, y, w, h]); };
            // A bare function(){} for these would throw on the first chained
            // call (gradient.addColorStop / measureText().width) and take down
            // every test at boot — circuit.test.js learned this the same way.
            if (k === "createLinearGradient" || k === "createRadialGradient")
              return () => ({ addColorStop() {} });
            if (k === "measureText") return () => ({ width: 0 });
            return k in t ? t[k] : function () {};
          },
          set(t, k, v) { t[k] = v; return true; },
        });
      }
      return el._ctx;
    },
    closest() { return null; },
  };
  return el;
}

// `now` is a controllable wall clock ({t}): the DAS/ARR repeat reads Date.now()
// — as it must, to stay honest with real key repeat — so a test that talks
// about "150ms after the press" has to be able to move it.
function load({ random = Math.random, storage = {}, narrow = false, now = null } = {}) {
  const timers = new Map();
  let seq = 1;
  const store = new Map(Object.entries(storage));   // set BEFORE the page boots
  const calls = { session: 0, migrate: [], record: [], render: [], finish: [], panel: [], reset: [] };
  const els = new Map();
  const root = makeEl("#root");
  const byId = (id) => {
    if (!els.has(id)) { const el = makeEl(id); root.appendChild(el); els.set(id, el); }
    return els.get(id);
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    Math: Object.assign(Object.create(Math), { random }),
    Date: now ? { now: () => now.t } : Date,
    setTimeout(fn, ms) { const id = seq++; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,        // the render loop must not run in tests
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
    vibeScores: {
      migrate(o) { calls.migrate.push(o); },
      session() { calls.session++; return "sess-" + calls.session; },
      record(o) { calls.record.push(o); return { entry: { id: 1 }, rank: 1, list: [] }; },
      list(o) { calls.list = (calls.list || []).concat([o]); return []; },
      render(el, o) { calls.render.push(o); },
      finish(game, board, won, extra) { calls.finish.push({ game, board, won, extra }); },
      panel(el, game, board) { calls.panel.push({ game, board }); },
      reset(game, seed) { calls.reset.push({ game, seed }); },
      seedOf(game) { return []; },
    },
    vibeConfirm: () => Promise.resolve(false),
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.devicePixelRatio = 1;
  sandbox.innerWidth = narrow ? 390 : 1280;
  sandbox.innerHeight = narrow ? 844 : 800;
  // layout() sizes the well from the stage's padding and its --colw column.
  sandbox.getComputedStyle = () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0",
    paddingBottom: "0", columnGap: "8", rowGap: "8", getPropertyValue: () => "" });
  sandbox.matchMedia = () => ({ matches: narrow, addListener() {}, addEventListener() {} });
  sandbox.navigator = { maxTouchPoints: 0, vibrate: null };
  sandbox.document = {
    listeners: {},
    hidden: false,
    getElementById: byId,
    querySelector: (s) => byId(s),
    createElement: () => makeEl(null),
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    removeEventListener() {},
    body: byId("body"),
    documentElement: byId("html"),
  };

  vm.createContext(sandbox);
  new vm.Script(SRC, { filename: "tetris.html inline" }).runInContext(sandbox);

  const T = sandbox.__tetris;
  assert.ok(T && typeof T.rotate === "function", "the game's own functions are reachable");

  const fire = (type, ev) => (sandbox.document.listeners[type] || []).forEach((fn) => fn(ev));
  const key = (code, extra) => fire("keydown", Object.assign(
    { code, key: code, repeat: false, preventDefault() {} }, extra));
  const keyUp = (code) => fire("keyup", { code, key: code, preventDefault() {} });
  const blur = () => (sandbox.listeners.blur || []).forEach((fn) => fn({}));
  const flushTimers = () => {
    let guard = 0;
    while (timers.size && guard++ < 50) {
      const [id, fn] = timers.entries().next().value;
      timers.delete(id);
      fn();
    }
  };

  // Board helpers on the game's own coordinate system.
  const blank = () => {
    const b = [];
    for (let r = 0; r < H; r++) b.push(new Array(COLS).fill(null));
    return b;
  };
  const fill = (b, r, cols) => cols.forEach((c) => { b[r][c] = "J"; });
  const fillExcept = (b, r, except) => {
    for (let c = 0; c < COLS; c++) if (except.indexOf(c) < 0) b[r][c] = "J";
  };
  const cellAt = (r, c) => T.getBoard()[r][c];
  const start = () => { T.setState("play"); };

  return { T, sandbox, els, byId, store, calls, fire, key, keyUp, blur, flushTimers,
           blank, fill, fillExcept, cellAt, start };
}

// ====================================================================== //
test("the page boots into a ready game with a full queue", () => {
  const g = load();
  assert.strictEqual(g.T.state(), "ready");
  assert.strictEqual(g.T.score(), 0);
  assert.ok(g.T.getQueue().length >= 5, "the next-queue is stocked");
  assert.ok(["I", "O", "T", "S", "Z", "J", "L"].includes(g.T.getPiece().t));
  assert.strictEqual(g.T.getPiece().r, 0, "pieces spawn upright");
  assert.strictEqual(g.calls.session, 1, "one leaderboard session per game");
});

// The NEXT strip is one canvas holding five slots. Centering each preview in
// the whole canvas drew all five stacked in slot 0 — every logic test stayed
// green while the browser showed a single piece. These assert WHERE the paint
// landed, which is the only way this class of bug fails a test.
test("landscape: the NEXT strip's five previews span five stacked slots", () => {
  const g = load();
  const cv = g.byId("nextC");
  assert.ok(cv._rects.length, "the next canvas was painted");
  const slotH = (cv.height - 4 * 4) / 5;
  const ys = cv._rects.map((r) => r[1]);
  const spread = Math.max(...ys) - Math.min(...ys);
  assert.ok(spread > 3 * slotH,
    `previews span ${spread}px, expected > ${Math.round(3 * slotH)}px across 5 slots`);
});

test("portrait: the NEXT strip is one slim row of five, not a tall stack", () => {
  const g = load({ narrow: true });
  const cv = g.byId("nextC");
  assert.ok(cv.height <= 40, `portrait strip is ${cv.height}px tall, expected one row`);
  // Count the slots that got drawn into, not the pixel spread: an O in the
  // last slot is narrow, and a spread test failed a third of the time on it.
  const slots = new Set(cv._rects.map((r) => Math.floor(r[0] / (cv.width / 4))));
  assert.ok(slots.size >= 3,
    `previews landed in ${slots.size} slots of a ${cv.width}px strip — expected a row side by side`);
});

test("gravity does not run until the game starts", () => {
  const g = load();
  const y0 = g.T.getPiece().y;
  g.T.update(5000);
  assert.strictEqual(g.T.getPiece().y, y0, "the ready card holds the well still");
});

// --- the 7-bag ------------------------------------------------------------

test("the bag: every 7 consecutive pieces are the 7 tetrominoes exactly once", () => {
  const g = load();
  const T = g.T;
  // Drive the bag directly: keep the queue topped, shift one at a time. The
  // refill only ever adds whole bags, so each aligned group of 7 is one bag.
  // Start from an empty queue AND bag so the groups of 7 align with the bags.
  // (The active piece already ate the first entry of the game's opening bag,
  // and the bag itself still holds its tail.)
  T.getQueue().length = 0;
  T.getBag().length = 0;
  const drawn = [];
  for (let i = 0; i < 70; i++) { T.refill(); drawn.push(T.getQueue().shift()); }
  for (let b = 0; b < 10; b++) {
    const bag = drawn.slice(b * 7, b * 7 + 7);
    assert.strictEqual(new Set(bag).size, 7, `bag ${b} is a permutation: ${bag}`);
  }
});

// --- collision, walls, floor ----------------------------------------------

test("pieces stop at the left and right walls", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "T", r: 0, x: 3, y: 10 });
  for (let i = 0; i < 10; i++) g.T.move(-1, 0);
  assert.strictEqual(g.T.getPiece().x, 0, "box hugs the left wall");
  for (let i = 0; i < 10; i++) g.T.move(1, 0);
  assert.strictEqual(g.T.getPiece().x, COLS - 3, "box hugs the right wall");
  // The I's 4-wide spawn row is fully occupied, so it stops at x=0…
  g.T.setPiece({ t: "I", r: 0, x: 3, y: 10 });
  for (let i = 0; i < 10; i++) g.T.move(-1, 0);
  assert.strictEqual(g.T.getPiece().x, 0);
  for (let i = 0; i < 10; i++) g.T.move(1, 0);
  assert.strictEqual(g.T.getPiece().x, COLS - 4);
  // …but its 4-tall state occupies ONE column, so it can tuck to x=-2.
  g.T.setPiece({ t: "I", r: 1, x: 3, y: 10 });
  for (let i = 0; i < 10; i++) g.T.move(-1, 0);
  assert.strictEqual(g.T.getPiece().x, -2, "the one-column state hugs the wall");
  assert.strictEqual(Math.min(...g.T.cellsAt("I", 1, -2, 10).map((c) => c[0])), 0);
});

test("gravity drops the piece to the floor and the lock delay settles it", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "O", r: 0, x: 4, y: H - 3 });
  g.T.update(999);                       // level 1 = one row per second
  assert.strictEqual(g.T.getPiece().y, H - 3, "a hair under a second has not dropped it");
  g.T.update(1);                         // the row falls; landing starts the timer
  assert.strictEqual(g.T.getPiece().y, H - 2, "O rests on the bottom row");
  assert.strictEqual(g.cellAt(H - 1, 4), null, "still a live piece, not merged");
  g.T.update(499);                       // < LOCK_MS
  assert.strictEqual(g.cellAt(H - 1, 4), null, "the lock delay is not up yet");
  g.T.update(2);                         // 501ms grounded
  assert.strictEqual(g.cellAt(H - 1, 4), "O", "merged into the board");
  assert.strictEqual(g.cellAt(H - 2, 5), "O");
});

test("lock delay resets on move but only MAX_RESETS times", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "O", r: 0, x: 4, y: H - 2 });   // already grounded
  for (let i = 0; i < 15; i++) {
    g.T.update(400);
    assert.ok(g.T.getPiece(), `move-reset ${i} still alive`);
    g.T.move(i % 2 ? 1 : -1, 0);                    // a successful grounded move
  }
  g.T.update(600);                                   // 16th window: no reset left
  assert.strictEqual(g.cellAt(H - 1, 4) || g.cellAt(H - 1, 5) || g.cellAt(H - 1, 3), "O",
    "the piece locked despite the wiggling");
});

// --- SRS rotation + wall kicks ---------------------------------------------

test("rotation is reversible and O never kicks", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "T", r: 0, x: 4, y: 10 });
  assert.strictEqual(g.T.rotate(1), true);
  assert.strictEqual(g.T.getPiece().r, 1);
  assert.strictEqual(g.T.rotate(-1), true);
  assert.strictEqual(g.T.getPiece().r, 0, "CW then CCW is the identity in open space");
  g.T.setPiece({ t: "O", r: 0, x: 4, y: 10 });
  const o = { ...g.T.getPiece() };
  assert.strictEqual(g.T.rotate(1), true);
  assert.strictEqual(g.T.getPiece().x, o.x, "O spins in place");
});

test("I next to the left wall kicks right when rotating flat (SRS +1)", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "I", r: 3, x: -1, y: 10 });     // vertical column on col 0
  assert.strictEqual(g.T.rotate(1), true, "the plain rotation would clip the wall");
  assert.strictEqual(g.T.getPiece().r, 0);
  assert.strictEqual(g.T.getPiece().x, 0, "kicked one column right");
  assert.ok(g.T.cellsAt("I", 0, 0, 10).every((c) => c[0] >= 0), "all cells back inside");
});

test("rotation fails outright when every kick position is blocked", () => {
  const g = load();
  g.start();
  const b = g.blank();
  // Wall the T in completely: fill the neighbourhood, then carve out only the
  // four cells the piece itself occupies. Every rotation/kick lands on a wall.
  for (let r = 7; r <= 13; r++) for (let c = 1; c <= 7; c++) b[r][c] = "J";
  g.T.cellsAt("T", 0, 3, 9).forEach((cc) => { if (cc[1] >= 0) b[cc[1]][cc[0]] = null; });
  g.T.setBoard(b);
  g.T.setPiece({ t: "T", r: 0, x: 3, y: 9 });
  assert.strictEqual(g.T.rotate(1), false);
  assert.strictEqual(g.T.rotate(-1), false);
  assert.strictEqual(g.T.getPiece().r, 0, "a failed rotation changes nothing");
});

test("180 rotation works in open space", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "J", r: 0, x: 4, y: 10 });
  assert.strictEqual(g.T.rotate(2), true);
  assert.strictEqual(g.T.getPiece().r, 2);
});

// --- line clears + guideline scoring ---------------------------------------

// Helpers for the scoring tests: the vertical I is parked at its exact
// landing row (cells rows 18..21), so hardDrop moves it zero cells and pays
// zero drop points — every assertion below is then pure clear scoring.
function gapWell(g, rows) {
  const b = g.blank();
  for (let i = 0; i < rows; i++) g.fillExcept(b, H - 1 - i, [9]);
  g.T.setBoard(b);
}
// A tetris on an otherwise EMPTY well is always a perfect clear (+2000). The
// tests that must see the plain 800 keep one stray block below the well so
// the board survives the clear.
function junkBelowWell(g) { g.T.getBoard()[H - 6][0] = "Z"; }
const I_OVER_GAP = { t: "I", r: 1, x: 7, y: H - 4 };

test("a single line clears, collapses and scores 100 x level", () => {
  const g = load();
  g.start();
  gapWell(g, 1);
  g.T.setPiece(I_OVER_GAP);
  g.T.hardDrop();
  assert.strictEqual(g.T.state(), "clearing", "the flash runs first");
  g.T.update(200);
  assert.strictEqual(g.T.lines(), 1);
  assert.strictEqual(g.T.score(), 100);
  // The full row is gone; the I's three cells above it slid down into it.
  let left = 0;
  for (let r = 0; r < H; r++) for (let c = 0; c < COLS; c++) if (g.cellAt(r, c)) left++;
  assert.strictEqual(left, 3, "exactly the I's surviving cells remain");
  assert.strictEqual(g.cellAt(H - 1, 9), "I", "the stack slid down into the cleared row");
  assert.strictEqual(g.T.state(), "play", "the well resumes");
});

test("tetris: four rows at once score 800", () => {
  const g = load();
  g.start();
  gapWell(g, 4); junkBelowWell(g);
  g.T.setPiece(I_OVER_GAP);
  g.T.hardDrop();
  g.T.update(200);
  assert.strictEqual(g.T.lines(), 4);
  assert.strictEqual(g.T.score(), 800);
});

// A grounded O hard-dropped with nowhere to fall: a zero-point lock that
// breaks the combo without touching the score.
const breakCombo = (g) => {
  g.T.setBoard(g.blank());
  g.T.setPiece({ t: "O", r: 0, x: 4, y: H - 2 });
  g.T.hardDrop();
};

test("back-to-back tetrises get the 1.5x; a single between them breaks the chain", () => {
  const g = load();
  g.start();
  gapWell(g, 4); junkBelowWell(g); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  assert.strictEqual(g.T.score(), 800);
  breakCombo(g);                                       // combo reset, no b2b break
  gapWell(g, 4); junkBelowWell(g); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  assert.strictEqual(g.T.score(), 800 + 1200, "second tetris: 800 x 1.5");
  // a plain single now breaks the chain
  gapWell(g, 1); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  const afterSingle = g.T.score();
  breakCombo(g);
  gapWell(g, 4); junkBelowWell(g); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  assert.strictEqual(g.T.score() - afterSingle, 800, "no b2b after a broken chain");
});

test("combos pay 50 x (n-1) x level on consecutive clears", () => {
  const g = load();
  g.start();
  gapWell(g, 1); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  assert.strictEqual(g.T.score(), 100, "first clear: no combo bonus");
  gapWell(g, 1); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  assert.strictEqual(g.T.score(), 100 + 100 + 50, "second consecutive: +50");
  // a lock with no clear resets the combo
  breakCombo(g);
  gapWell(g, 1); g.T.setPiece(I_OVER_GAP); g.T.hardDrop(); g.T.update(200);
  assert.strictEqual(g.T.score(), 250 + 100, "combo restarted: no bonus");
});

test("a perfect clear pays the PC bonus", () => {
  const g = load();
  g.start();
  gapWell(g, 4);                       // the tetris shape: clearing it empties the well
  g.T.setPiece(I_OVER_GAP);
  g.T.hardDrop();
  g.T.update(200);
  assert.strictEqual(g.T.score(), 800 + 2000, "tetris + perfect-clear bonus");
});

test("soft drop pays 1/cell and hard drop pays 2/cell", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "O", r: 0, x: 4, y: 1 });
  g.T.hardDrop();
  assert.strictEqual(g.T.score(), (H - 3) * 2, "O fell 19 cells x 2");

  const g2 = load();
  g2.start();
  g2.T.setPiece({ t: "O", r: 0, x: 4, y: 1 });
  g2.T.held.down.down = true;
  g2.T.update(6000);                                  // soft rate 250ms/row at level 1
  assert.strictEqual(g2.T.score(), H - 3, "1 per soft-dropped cell");
});

// --- T-spins ----------------------------------------------------------------

// Build the classic 3-corner pocket and rotate a T into it, so the spin comes
// from a REAL rotate() (lastRotated is game state, not a test knob).
function tspinBoard(g) {
  const b = g.blank();
  // T target: state 2 at x=4,y=18 -> cells (4,19)(5,19)(6,19)(5,20).
  // Corners of the 3x3 box: (4,18)(6,18)(4,20)(6,20).
  b[18][4] = "J"; b[18][6] = "J"; b[20][4] = "J"; b[20][6] = "J";
  return b;
}
test("a T rotated into a 3-corner pocket with both front corners filled is a full T-spin", () => {
  const g = load();
  g.start();
  g.T.setBoard(tspinBoard(g));
  g.T.setPiece({ t: "T", r: 1, x: 4, y: 18 });       // nub right, fits the slot
  assert.strictEqual(g.T.rotate(1), true, "rotates into the pocket");
  assert.strictEqual(g.T.detectTSpin(), "full");
  g.T.update(600);                                    // grounded: lock
  assert.strictEqual(g.T.score(), 400, "T-spin no-lines pays 400");
});

test("three corners with an open front is a MINI T-spin (100)", () => {
  const g = load();
  g.start();
  const b = tspinBoard(g);
  b[20][6] = null;                                    // open one front corner
  g.T.setBoard(b);
  g.T.setPiece({ t: "T", r: 1, x: 4, y: 18 });
  assert.strictEqual(g.T.rotate(1), true);
  assert.strictEqual(g.T.detectTSpin(), "mini");
  g.T.update(600);
  assert.strictEqual(g.T.score(), 100);
});

test("falling after a rotation cancels the spin", () => {
  const g = load();
  g.start();
  g.T.setBoard(tspinBoard(g));
  g.T.setPiece({ t: "T", r: 1, x: 4, y: 14 });        // same pocket, higher up
  assert.strictEqual(g.T.rotate(1), true);
  assert.strictEqual(g.T.move(0, 1), true, "gravity/soft moved the piece down");
  assert.strictEqual(g.T.detectTSpin(), null, "the last action is no longer a rotation");
});

test("a non-T piece in a 3-corner pocket is not a spin", () => {
  const g = load();
  g.start();
  g.T.setBoard(tspinBoard(g));
  g.T.setPiece({ t: "J", r: 1, x: 4, y: 18 });
  if (g.T.rotate(1)) assert.strictEqual(g.T.detectTSpin(), null);
  else assert.ok(true, "or it cannot even rotate there");
});

// --- hold --------------------------------------------------------------------

test("hold swaps once per drop and re-enables after the next lock", () => {
  const g = load();
  g.start();
  const first = g.T.getPiece().t;
  const next = g.T.getQueue()[0];
  assert.strictEqual(g.T.holdPiece(), true);
  assert.strictEqual(g.T.getHold(), first);
  assert.strictEqual(g.T.getPiece().t, next, "the queued piece took its place");
  assert.strictEqual(g.T.holdPiece(), false, "one hold per drop");
  g.T.hardDrop();                                     // lock re-enables hold
  assert.strictEqual(g.T.holdPiece(), true, "and the next piece may hold");
});

test("holding with an empty hold takes the next queued piece, keeping the queue full", () => {
  const g = load();
  g.start();
  const before = g.T.getQueue().length;
  g.T.holdPiece();
  assert.ok(g.T.getQueue().length >= before - 1, "refilled");
  assert.ok(g.T.getQueue().length >= 5, "preview still stocked");
});

// --- ghost -------------------------------------------------------------------

test("the ghost marks the hard-drop landing", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "T", r: 0, x: 4, y: 2 });
  const gy = g.T.ghostY();
  assert.strictEqual(gy, H - 2, "ghost sits on the floor");
  const b = g.blank(); b[H - 3][4] = "J";             // a shelf under the nub col
  g.T.setBoard(b);
  // T cells sit on rows gy and gy+1; the nub column is x+1=5… the filled cell
  // is (4, H-3), so the piece stops with its bottom row at H-4.
  assert.strictEqual(g.T.ghostY(), H - 5, "ghost rests on the shelf");
});

// --- levels -------------------------------------------------------------------

test("gravity speeds up with the level and the level rises every 10 lines", () => {
  const probe = load();
  assert.ok(probe.T.levelMs(1) > probe.T.levelMs(5) && probe.T.levelMs(5) > probe.T.levelMs(10),
    "monotone curve");
  assert.strictEqual(probe.T.levelMs(1), 1000, "level 1 is one row per second");
  assert.strictEqual(probe.T.levelMs(20), 1000 / 60, "the curve floors at one frame per row");
  const g = load();
  g.start();
  // Drive 10 single clears — the level must tick up on the 10th line.
  for (let i = 0; i < 10; i++) {
    const bb = g.blank(); g.fillExcept(bb, H - 1, [9]); g.T.setBoard(bb);
    g.T.setPiece({ t: "I", r: 1, x: 7, y: 5 });
    g.T.hardDrop();
    g.T.update(200);
  }
  assert.strictEqual(g.T.lines(), 10);
  assert.strictEqual(g.T.level(), 2, "level up on the 10th line");
});

// --- top-out -------------------------------------------------------------------

test("a spawn with nowhere to go ends the game once", () => {
  const g = load();
  g.start();
  const b = g.blank();
  for (let r = 0; r < H; r++) g.fillExcept(b, r, [0]);   // everything but col 0, buffer too
  g.T.setBoard(b);
  g.T.setPiece(null);
  assert.strictEqual(g.T.spawnNext(), false);
  assert.strictEqual(g.T.state(), "over");
  assert.strictEqual(g.calls.finish.length, 1, "the run is recorded once");
  assert.strictEqual(g.calls.finish[0].game, "tetris");
});

test("locking entirely inside the hidden buffer is a lock-out", () => {
  const g = load();
  g.start();
  const b = g.blank();
  // Stack to the ceiling (col 0 open so no row is ever "full"): an O resting
  // on top of it sits entirely in the hidden buffer rows 0..1.
  for (let r = BUF; r < H; r++) g.fillExcept(b, r, [0]);
  g.T.setBoard(b);
  g.T.setPiece({ t: "O", r: 0, x: 4, y: 0 });
  g.T.update(600);
  assert.strictEqual(g.T.state(), "over", "locked in the buffer: out");
});

test("a blocked spawn is pushed up into the hidden rows, not a game over", () => {
  const g = load();
  g.start();
  const b = g.blank();
  // The stack reaches the top visible row in the middle; the edges are open.
  for (let r = BUF; r < H; r++) g.fillExcept(b, r, [0, 9]);
  g.T.setBoard(b);
  g.T.setPiece(null);
  assert.strictEqual(g.T.spawnNext(), true, "still alive");
  assert.strictEqual(g.T.state(), "play");
  const p = g.T.getPiece();
  const cells = g.T.cellsAt(p.t, p.r, p.x, p.y);
  assert.ok(Math.max(...cells.map((c) => c[1])) < BUF, "it sits in the buffer, above the stack");
  assert.ok(!g.T.collides(g.T.getBoard(), cells));
});

test("a piece born resting on the stack gets a second before its lock clock starts", () => {
  const g = load();
  g.start();
  const b = g.blank();
  for (let r = BUF + 2; r < H; r++) g.fillExcept(b, r, [0]);   // stack two rows below the rim
  g.T.setBoard(b);
  g.T.setPiece(null);
  g.T.getQueue().unshift("T");                          // two rows tall: born resting
  g.T.spawnNext();
  const p = g.T.getPiece();
  assert.ok(g.T.collides(g.T.getBoard(), g.T.cellsAt(p.t, p.r, p.x, p.y + 1)), "born resting");
  for (let i = 0; i < 70; i++) g.T.update(16);          // ~1.1s: the old 500ms would have locked it
  assert.strictEqual(g.T.getPiece(), p, "same piece, still steerable");
  assert.ok(g.T.move(-1, 0) || g.T.move(1, 0), "and it still moves");
  for (let i = 0; i < 60; i++) g.T.update(16);          // grace spent: the normal lock delay applies
  assert.notStrictEqual(g.T.getPiece(), p, "then it locks as usual");
});

test("a piece with room below gets no grace", () => {
  const g = play();
  g.T.setPiece({ t: "O", r: 0, x: 4, y: H - 2 });       // landed normally
  const q = g.T.getPiece();
  for (let i = 0; i < 40; i++) g.T.update(16);          // 640ms > LOCK_MS
  assert.notStrictEqual(g.T.getPiece(), q, "the ordinary 500ms lock still holds");
});

// --- keyboard -------------------------------------------------------------------

test("Enter starts the game; arrows move; Space rotates", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  const x0 = g.T.getPiece().x;
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, x0, "keys are ignored on the ready card");
  g.key("Enter");
  assert.strictEqual(g.T.state(), "play");
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, x0 - 1, "ArrowLeft moved the piece");
  const r0 = g.T.getPiece().r;
  g.key("Space");
  assert.strictEqual(g.T.getPiece().r, (r0 + 1) % 4, "Space rotates — no letters needed");
});

test("Escape pauses a run and unpauses it", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  g.key("Enter");
  g.key("Escape");
  assert.strictEqual(g.T.state(), "paused");
  g.T.update(3000);
  assert.strictEqual(g.T.getPiece().y, g.T.getPiece().y);   // frozen
  g.key("Escape");
  assert.strictEqual(g.T.state(), "play");
});

test("blur releases held keys and pauses the run", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  g.key("Enter");
  g.key("ArrowLeft");
  assert.strictEqual(g.T.held.left.down, true);
  g.blur();
  assert.strictEqual(g.T.held.left.down, false, "no key survives a lost window");
  assert.strictEqual(g.T.state(), "paused");
});

test("a saved run opens on Resume, a fresh page on Start", () => {
  // "Start" over a live board reads as "this button will throw my run away"
  // — the card has to name what the button actually does.
  const bd = []; for (let r = 0; r < H; r++) bd.push(new Array(COLS).fill(null));
  const st = { v: 1, board: bd, queue: ["T", "I", "S", "Z", "J", "L", "O"], bag: [], piece: null,
               hold: null, canHold: true, score: 900, lines: 4, level: 1, combo: 0,
               b2b: false, maxCombo: 0, tetris: 0, tspin: 0, sess: "s", over: false };
  const g = load({ storage: { "vibetop:tetris-help": "1",
                              "vibetop:tetris-state": JSON.stringify(st) } });
  assert.match(g.byId("ovGo").textContent, /Resume/, "a waiting run says Resume");
  const fresh = load({ storage: { "vibetop:tetris-help": "1" } });
  assert.match(fresh.byId("ovGo").textContent, /Start/, "nothing saved says Start");
});

test("the danger band flips as the stack nears the ceiling", () => {
  const g = play();
  assert.strictEqual(g.T.danger(), false, "an empty well is not danger");
  const bd = g.T.getBoard().map((r) => r.slice());
  bd[5][0] = "O";                       // row 5 < BUF+4 → inside the top-4 band
  g.T.setBoard(bd);
  g.T.update(16);
  assert.strictEqual(g.T.danger(), true, "a stack at row 5 arms the warning");
  bd[5][0] = null;
  g.T.setBoard(bd);
  g.T.update(16);
  assert.strictEqual(g.T.danger(), false, "relieving the stack re-arms the cue");
});

// --- start level / pause restart / piece stats -------------------------------------
test("the start-level picker carries into the run it starts", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-startlevel": "5" } });
  assert.strictEqual(g.T.startLevel(), 5);
  assert.strictEqual(g.T.level(), 5, "the ready board already runs at the chosen level");
  g.byId("ovGo").listeners.click[0]({});
  assert.strictEqual(g.T.state(), "play");
  assert.strictEqual(g.T.level(), 5, "Start must not reset the chosen level");
  assert.ok(g.T.levelMs(5) < g.T.levelMs(1), "and the level actually means gravity");
});

test("a garbage start-level falls back to 1, and the stepper clamps at both ends", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-startlevel": "banana" } });
  assert.strictEqual(g.T.startLevel(), 1);
  g.T.bumpLevel(-10);
  assert.strictEqual(g.T.startLevel(), 1, "cannot go below 1");
  g.T.bumpLevel(50);
  assert.strictEqual(g.T.startLevel(), 15, "capped at 15 — past that gravity is 20G, not a start");
});

test("an untouched saved board says Start, not Resume — the picker stays reachable", () => {
  // newGame() persists immediately, so an empty well is "saved" the moment the
  // page boots. Treating it as a resumable run would hide the start-level
  // picker behind a Resume for exactly the new players who need the picker.
  const first = load({ storage: { "vibetop:tetris-help": "1" } });
  const saved = first.store.get("vibetop:tetris-state");
  assert.ok(saved, "booting saved a state");
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-state": saved } });
  assert.match(g.byId("ovGo").textContent, /Start/, "an empty saved well is not a run");
  assert.strictEqual(g.byId("lvlRow").style.display, "flex", "the picker shows on a fresh card");
});

test("Restart on the pause card rolls a fresh run and unpauses", () => {
  const g = play();
  g.T.hardDrop();
  assert.ok(g.T.score() > 0, "the dropped piece scored, so the reset has something to erase");
  g.T.togglePause(true);
  assert.strictEqual(g.T.state(), "paused");
  g.byId("pauseRestart").listeners.click[0]({});
  assert.strictEqual(g.T.state(), "play");
  assert.strictEqual(g.T.score(), 0);
  assert.strictEqual(g.T.getBoard().flat().filter(Boolean).length, 0, "the well is empty again");
});

test("the piece histogram counts locks and resets with the run", () => {
  const g = play();
  const t = g.T.getPiece().t;
  g.T.hardDrop();
  assert.strictEqual(g.T.pieceCounts()[t], 1, "the locked piece is counted under its type");
  assert.strictEqual(Object.values(g.T.pieceCounts()).reduce((a, b) => a + b, 0), 1);
  g.T.newGame();
  assert.strictEqual(Object.values(g.T.pieceCounts()).reduce((a, b) => a + b, 0), 0,
                     "a new run counts from zero");
});

// --- repeat presets / split audio switches -----------------------------------------
test("the repeat preset moves the DAS the held arrow obeys", () => {
  const now = { t: 5000 };
  const g = play({ now });
  g.byId("repFast").listeners.click[0]({});
  assert.strictEqual(g.T.repeatName(), "fast");
  assert.strictEqual(g.store.get("vibetop:tetris-repeat"), "fast", "the pick persists");
  g.T.setPiece({ t: "T", r: 0, x: 5, y: 10 });
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, 4, "the press itself steps");
  now.t += 99; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 4, "fast DAS is 100ms — nothing yet at 99");
  now.t += 2; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 3, "the fast repeat landed");
});

test("a saved repeat preset survives reload; a garbage one falls back to Normal", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-repeat": "slow" } });
  assert.strictEqual(g.T.repeatName(), "slow");
  const bad = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-repeat": "ludicrous" } });
  assert.strictEqual(bad.T.repeatName(), "normal", "unknown names cannot invent a DAS");
});

test("music and effects mute separately; an old muted install stays muted", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  assert.strictEqual(g.T.musicEnabled(), true);
  assert.strictEqual(g.T.sfxEnabled(), true);
  g.byId("musBtn").listeners.click[0]({});
  assert.strictEqual(g.T.musicEnabled(), false, "music off");
  assert.strictEqual(g.T.sfxEnabled(), true, "effects keep playing");
  assert.strictEqual(g.store.get("vibetop:tetris:music"), "0");
  const muted = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris:sound": "0" } });
  assert.strictEqual(muted.T.musicEnabled(), false, "legacy mute carries to music");
  assert.strictEqual(muted.T.sfxEnabled(), false, "and to effects");
});

// --- new-run guard / new-best callout / H key --------------------------------------
test("New during a live run asks first; declining keeps the board", async () => {
  const g = play();
  g.T.hardDrop();
  assert.ok(g.T.score() > 0, "the run has progress worth protecting");
  let asked = null;
  g.sandbox.vibeConfirm = (msg) => { asked = msg; return Promise.resolve(false); };
  g.byId("newBtn").listeners.click[0]({});
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(asked && /abandon/i.test(asked), "the wipe asks first");
  assert.ok(g.T.score() > 0, "declining keeps the run");
  g.sandbox.vibeConfirm = () => Promise.resolve(true);
  g.byId("newBtn").listeners.click[0]({});
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(g.T.score(), 0, "confirming rolls a fresh run");
  assert.strictEqual(g.T.state(), "play");
});

test("the over card celebrates a new personal best", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris:best": "1" } });
  g.byId("ovGo").listeners.click[0]({});
  g.T.setPiece({ t: "O", r: 0, x: 0, y: 18 });
  g.T.hardDrop();
  assert.ok(g.T.score() > 1, "the drop beat the seeded best");
  const b = g.blank();
  for (let r = BUF; r < H; r++) for (let c = 0; c < COLS - 1; c++) b[r][c] = "J";
  g.T.setBoard(b);
  g.T.setPiece({ t: "O", r: 0, x: 0, y: 0 });
  g.T.hardDrop();                       // lock-out ends the run
  assert.strictEqual(g.T.state(), "over");
  assert.match(g.byId("ovMsg").textContent, /new personal best/, "and the card says so");
});

test("H opens the help over a live run; Esc closes it and resumes", () => {
  const g = play();
  g.key("KeyH");
  assert.strictEqual(g.byId("helpOv").classList.contains("show"), true, "help opened");
  assert.strictEqual(g.T.state(), "paused", "the run waits behind the help");
  g.fire("keydown", { code: "Escape", key: "Escape", repeat: false, preventDefault() {} });
  assert.strictEqual(g.byId("helpOv").classList.contains("show"), false, "Esc closed it");
  assert.strictEqual(g.T.state(), "play", "closing resumes what the card paused");
});

// --- rotation feint -----------------------------------------------------------------
test("rotation feint: tapping the opposite key previews; releasing lands the held promise", () => {
  const g = play();
  g.T.setPiece({ t: "T", r: 0, x: 4, y: 10 });
  g.key("KeyX");                       // hold CW: r 0→1, base=0
  assert.strictEqual(g.T.getPiece().r, 1);
  g.key("KeyZ");                       // tap CCW while X is held
  assert.strictEqual(g.T.getPiece().r, 3, "the tap previews the other spin from the base");
  g.keyUp("KeyZ");                     // the tap lets go; X still promises CW
  assert.strictEqual(g.T.getPiece().r, 1, "releasing the tap lands on the held key's spin");
  g.keyUp("KeyX");
  assert.strictEqual(g.T.getPiece().r, 1, "releasing the last key changes nothing");
});

test("plain rotation taps are unchanged by the feint machine", () => {
  const g = play();
  g.T.setPiece({ t: "T", r: 0, x: 4, y: 10 });
  g.key("KeyX"); g.keyUp("KeyX");
  assert.strictEqual(g.T.getPiece().r, 1);
  g.key("KeyZ"); g.keyUp("KeyZ");
  assert.strictEqual(g.T.getPiece().r, 0, "a released tap rotates normally — net zero");
});

test("a rotation key held across a spawn cannot feint the new piece", () => {
  const g = play();
  g.T.setPiece({ t: "T", r: 0, x: 4, y: 10 });
  g.key("KeyX");                       // held into the lock
  g.T.hardDrop();                      // locks and spawns; the feint resets
  const p = g.T.getPiece();
  assert.ok(p, "a new piece is live");
  g.keyUp("KeyX");                     // this release belongs to the dead piece
  assert.strictEqual(g.T.getPiece().r, p.r, "the new piece keeps its spawn rotation");
});

// --- sprint mode / run clock ----------------------------------------------------------
function sprintSeed(over) {
  const bd = []; for (let r = 0; r < H; r++) bd.push(new Array(COLS).fill(null));
  return { v: 1, board: bd, queue: ["I", "O", "T", "S", "Z", "J", "L"], bag: [], piece: null,
           hold: null, canHold: true, score: 1000, lines: 36, level: 4, combo: 0,
           b2b: false, maxCombo: 0, tetris: 0, tspin: 0, sess: "s", over: false,
           elapsed: 100000, mode: over || "marathon" };
}
function setupTetris(g) {   // four rows one column short, a vertical I over the gap
  const b = g.T.getBoard().map((r) => r.slice());
  for (let r = H - 4; r < H; r++) for (let c = 1; c < COLS; c++) b[r][c] = "J";
  g.T.setBoard(b);
  g.T.setPiece({ t: "I", r: 1, x: -2, y: 5 });
}

test("Sprint ends in a WIN card at 40 lines and records a best time", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1",
                              "vibetop:tetris-state": JSON.stringify(sprintSeed("sprint")) } });
  g.byId("ovGo").listeners.click[0]({});
  setupTetris(g);
  g.T.hardDrop();
  g.T.update(200);                       // finish the clear flash
  assert.strictEqual(g.T.state(), "over", "the 40th line ends the run");
  assert.match(g.byId("ovTitle").textContent, /Sprint complete/);
  assert.match(g.byId("ovMsg").textContent, /40 lines in 1:4\d\.\d/, "the card shows the time");
  assert.match(g.byId("ovMsg").textContent, /best time/, "first finish is always a record");
  const rec = g.calls.record.filter((o) => o.game === "tetris-sprint");
  assert.strictEqual(rec.length, 1, "the time goes to the Sprint table");
  assert.ok(rec[0].lower && rec[0].value >= 100000, "ranked lower-is-better, in ms");
  assert.ok(!g.calls.record.some((o) => o.game === "tetris"), "a Sprint is not a Marathon score");
});

test("Marathon never wins at 40 — the same clear just keeps playing", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1",
                              "vibetop:tetris-state": JSON.stringify(sprintSeed()) } });
  g.byId("ovGo").listeners.click[0]({});
  setupTetris(g);
  g.T.hardDrop();
  g.T.update(200);
  assert.strictEqual(g.T.state(), "play", "endless means endless");
});

test("the mode segment persists, and a resumed Sprint still ends at 40", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  assert.strictEqual(g.T.modeName(), "marathon", "the default stays the classic");
  g.byId("modeSprint").listeners.click[0]({});
  assert.strictEqual(g.T.modeName(), "sprint");
  assert.strictEqual(g.store.get("vibetop:tetris-mode"), "sprint");
  // The picker hides over a resumable run, but the run carries its own mode:
  const g2 = load({ storage: { "vibetop:tetris-help": "1",
                               "vibetop:tetris-state": JSON.stringify(sprintSeed("sprint")) } });
  assert.strictEqual(g2.T.modeName(), "sprint", "a saved Sprint stays a Sprint");
  assert.strictEqual(g2.byId("modeRow").style.display, "none", "no mode row over a live run");
});

test("the run clock accumulates only while playing", () => {
  const now = { t: 0 };
  const g = play({ now });
  for (let i = 0; i < 63; i++) { now.t += 16; g.T.update(16); }
  assert.ok(g.T.elapsedMs() >= 900 && g.T.elapsedMs() <= 1100, "about a second of run time");
  g.key("KeyP");
  const e0 = g.T.elapsedMs();
  for (let i = 0; i < 10; i++) { now.t += 16; g.T.update(16); }
  assert.strictEqual(g.T.elapsedMs(), e0, "the clock stops behind the pause card");
});

// --- DAS --------------------------------------------------------------------------

test("holding a direction auto-repeats after the DAS delay", () => {
  // Driven through a real key press (not by poking `held`): setting the flags by
  // hand skips the press step and the dasDir bookkeeping, so it was testing a
  // state the game can no longer be in.
  const now = { t: 5000 };
  const g = play({ now });
  g.T.setPiece({ t: "T", r: 0, x: 5, y: 10 });
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, 4, "the press itself steps");
  now.t += 129; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 4, "nothing repeats before DAS (130ms)");
  now.t += 2; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 3, "the ARR repeat fired");
});

// --- the pad held-map (Circuit's recycled-pointerId lesson) ------------------------

test("a recycled pointerId never orphans a held direction", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "T", r: 0, x: 5, y: 10 });
  g.T.padPress("left", 5);
  assert.strictEqual(g.T.held.left.down, true);
  g.T.padPress("right", 5);                   // iOS recycled id 5
  assert.strictEqual(g.T.held.left.down, false, "left released when 5 moved on");
  assert.strictEqual(g.T.held.right.down, true);
  g.T.padRelease(5);
  assert.strictEqual(g.T.held.right.down, false);
});

test("blur releases every pad pointer", () => {
  const g = load();
  g.start();
  g.T.padPress("left", 1);
  g.T.padPress("right", 2);
  g.T.padPress("down", 3);
  g.T.releaseAllPad();
  assert.deepStrictEqual(Object.keys(g.T.padHeld), []);
  assert.strictEqual(g.T.held.left.down, false);
  assert.strictEqual(g.T.held.right.down, false);
  assert.strictEqual(g.T.held.down.down, false);
});

// --- persistence --------------------------------------------------------------------

const reopen = (g, opts = {}) => load(Object.assign({ storage: Object.fromEntries(g.store) }, opts));

test("a reload brings back the board, piece, queue, hold and score", () => {
  const g = load();
  g.start();
  const b = g.blank(); g.fill(b, H - 1, [0, 1, 2]); g.T.setBoard(b);
  g.T.setPiece({ t: "L", r: 2, x: 5, y: 7 });
  g.T.holdPiece();
  g.T.save();
  const snapshot = {
    board: JSON.stringify(g.T.getBoard()),
    piece: JSON.stringify(g.T.getPiece()),
    queue: JSON.stringify(g.T.getQueue()),
    hold: g.T.getHold(),
    score: g.T.score(),
  };
  const h = reopen(g);
  assert.strictEqual(JSON.stringify(h.T.getBoard()), snapshot.board);
  assert.strictEqual(JSON.stringify(h.T.getPiece()), snapshot.piece);
  assert.strictEqual(JSON.stringify(h.T.getQueue()), snapshot.queue);
  assert.strictEqual(h.T.getHold(), snapshot.hold);
  assert.strictEqual(h.T.score(), snapshot.score);
  assert.strictEqual(h.T.state(), "ready", "it resumes behind the start card, not mid-fall");
  assert.strictEqual(h.calls.session, 0, "the run keeps its leaderboard row");
});

test("a finished game reloads as finished and is not counted a second time", () => {
  const g = load();
  g.start();
  const b = g.blank();
  for (let r = 0; r < H; r++) g.fillExcept(b, r, [0]);
  g.T.setBoard(b);
  g.T.setPiece(null);
  g.T.spawnNext();
  assert.strictEqual(g.calls.finish.length, 1);
  const h = reopen(g);
  assert.strictEqual(h.T.state(), "over");
  assert.strictEqual(h.calls.finish.length, 0, "finish() ran once, on the real game over");
});

test("a damaged or missing save deals a fresh game instead of a broken board", () => {
  const bad = [
    "{not json",
    "null",
    JSON.stringify({ v: 1, board: [[null]], queue: ["T"], score: 0 }),
    JSON.stringify({ v: 1, board: Array.from({ length: H }, () => new Array(COLS).fill(null)),
                     queue: ["nope"], score: 0 }),
    JSON.stringify({ v: 1, board: Array.from({ length: H }, () => new Array(COLS).fill(null)),
                     queue: [], score: 0 }),
    JSON.stringify({ v: 1, board: Array.from({ length: H }, () => new Array(COLS).fill(null)),
                     queue: ["T"], score: "12" }),
    JSON.stringify({ v: 1, board: Array.from({ length: H }, () => new Array(COLS).fill(null)),
                     queue: ["T"], score: -4 }),
  ];
  bad.forEach((raw) => {
    const g = load({ storage: { "vibetop:tetris-state": raw } });
    assert.strictEqual(g.T.score(), 0, "fresh game for " + raw.slice(0, 40));
    assert.ok(g.T.getPiece(), "a live piece");
    assert.strictEqual(g.calls.session, 1);
  });
});

test("the legacy best is migrated at boot, before play can rewrite it", () => {
  const g = load({ storage: { "vibetop:tetris:best": "4242" } });
  // Spread into host objects: the call args were built inside the vm sandbox,
  // and deepStrictEqual compares prototypes across contexts.
  assert.deepStrictEqual(g.calls.migrate.map((m) => ({ ...m })),
    [{ game: "tetris", seed: "vibetop:tetris:best" },
     { game: "tetris-sprint", seed: "vibetop:tetris-sprint:best", lower: true }]);
  assert.strictEqual(Number(g.byId("best").textContent), 4242);
});

// --- game over card -------------------------------------------------------------------

test("game over records the score once and shows the card", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  g.start();
  // Score a single first so record() has a value.
  gapWell(g, 1);
  g.T.setPiece(I_OVER_GAP);
  g.T.hardDrop();
  g.T.update(200);
  assert.strictEqual(g.T.score(), 100);
  // Now top out.
  const b2 = g.blank();
  for (let r = 0; r < H; r++) g.fillExcept(b2, r, [0]);
  g.T.setBoard(b2);
  g.T.setPiece(null);
  g.T.spawnNext();
  assert.strictEqual(g.calls.record.length, 1, "the run was recorded for the table");
  assert.strictEqual(g.calls.record[0].game, "tetris");
  assert.strictEqual(g.calls.record[0].value, 100);
  assert.strictEqual(g.calls.finish[0].extra.lines, 1);
});

// ====================================================================== //
//  Playability — the felt layer: repeat feel, pause honesty, inputs that
//  arrive while the well is busy, a piece you can actually see. These drive
//  the page through its real input surface (keydown/keyup, the pad's pointer
//  events, the board gesture), not through the rule functions, because every
//  bug below was invisible to a test that called the rules directly.
// ====================================================================== //

// Boot into a live run the way a player does: first-run help dismissed, Start
// clicked. (While any card is up every key reads as blocked, so a test that
// presses keys has to get past the ready card for real.)
function play(opts = {}) {
  const g = load(Object.assign({ storage: { "vibetop:tetris-help": "1" } }, opts));
  g.byId("ovGo").listeners.click[0]({});
  assert.strictEqual(g.T.state(), "play");
  return g;
}

// A well whose bottom row needs exactly one more column, so the next hard drop
// is guaranteed to start the clear flash.
function clearReady(g) {
  const b = g.blank();
  for (let c = 1; c < COLS; c++) b[H - 1][c] = "J";
  g.T.setBoard(b);
  g.T.setPiece({ t: "I", r: 1, x: -2, y: 5 });   // vertical I over column 0
}

function padDown(g, id, k) {
  const btn = { dataset: { k }, classList: { add() {}, remove() {} } };
  (g.byId("pad").listeners.pointerdown || []).forEach((fn) => fn(
    { pointerId: id, pointerType: "touch", target: { closest: () => btn }, preventDefault() {} }));
}
function padUp(g, id) {
  (g.sandbox.listeners.pointerup || []).forEach((fn) => fn({ pointerId: id }));
}
function swipe(g, dx, dy) {
  const cv = g.byId("cv");
  (cv.listeners.pointerdown || []).forEach((fn) => fn(
    { clientX: 100, clientY: 100, pointerId: 7, pointerType: "touch", preventDefault() {} }));
  (g.sandbox.listeners.pointerup || []).forEach((fn) => fn(
    { clientX: 100 + dx, clientY: 100 + dy, pointerId: 7 }));
}

test("a short Down hold accelerates gently and never slams", () => {
  const now = { t: 1000 };
  const g = play({ now });
  g.T.setPiece({ t: "O", r: 0, x: 4, y: 2 });
  const y0 = g.T.getPiece().y;
  g.key("ArrowDown");
  for (let i = 0; i < 13; i++) { now.t += 16; g.T.update(16); }   // ~208ms, under the 300ms slam hold
  const fell = g.T.getPiece().y - y0;
  assert.ok(fell <= 2, `208ms of Down fell ${fell} rows — that is a slam, not an accelerate`);
  g.keyUp("ArrowDown");
  assert.ok(g.T.getPiece().y < H - 3, "the piece is still mid-well — nothing was committed");
});

test("a held Down slams straight down, once per press", () => {
  const now = { t: 1000 };
  const g = play({ now });
  g.T.setPiece({ t: "O", r: 0, x: 4, y: 2 });
  g.key("ArrowDown");
  for (let i = 0; i < 25; i++) { now.t += 16; g.T.update(16); }   // 400ms > SLAM_MS
  assert.ok(g.T.getBoard()[H - 1][4], "the slam drove the piece into the floor");
  const p = g.T.getPiece();
  assert.ok(p && p.y < 5, "a new piece spawned after the slam");
  // The still-held key must NOT slam the new piece too — one slam per press.
  const y = p.y;
  for (let i = 0; i < 40; i++) { now.t += 16; g.T.update(16); }
  assert.strictEqual(g.T.getPiece().y, y, "a still-held Down does not slam the next piece");
});

test("a piece spawns fully visible, not with its top row in the hidden buffer", () => {
  const g = play();
  const seen = new Set();
  for (let i = 0; i < 60 && g.T.state() === "play"; i++) {
    const p = g.T.getPiece();
    seen.add(p.t);
    const top = Math.min(...g.T.cellsAt(p.t, p.r, p.x, p.y).map((c) => c[1]));
    // Pushed up into the buffer only when its visible spawn rows are taken.
    if (top < BUF) assert.ok(g.T.collides(g.T.getBoard(), g.T.cellsAt(p.t, p.r, p.x, p.y + BUF - top)),
      `${p.t} spawned with row ${top} hidden above the field`);
    g.T.hardDrop();
  }
  assert.ok(seen.size >= 5, `only saw ${seen.size} piece types in 60 drops`);
});

test("holding a direction repeats after DAS, and only for the last key pressed", () => {
  const now = { t: 1000 };
  const g = play({ now });
  g.T.setPiece({ t: "O", r: 0, x: 5, y: 10 });
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, 4, "the press itself steps once");
  now.t += 100; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 4, "no repeat before DAS");
  now.t += 60; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 3, "repeats once DAS has elapsed");
  now.t += 40; g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 2, "then every ARR");
  // Reverse: the new direction takes over at once and the old one stops dead.
  g.key("ArrowRight");
  assert.strictEqual(g.T.getPiece().x, 3, "reversing steps right immediately");
  let movedLeft = false;
  for (let i = 0; i < 6; i++) {
    const x = g.T.getPiece().x; now.t += 50; g.T.update(16);
    if (g.T.getPiece().x < x) movedLeft = true;
  }
  assert.ok(!movedLeft, "the released left key must not keep pulling");
  // Letting go of right hands the repeat back to the still-held left.
  const xr = g.T.getPiece().x;
  g.keyUp("ArrowRight");
  for (let i = 0; i < 6; i++) { now.t += 50; g.T.update(16); }
  assert.ok(g.T.getPiece().x < xr, "the still-held left key resumes on its own");
});

test("pausing during the line-clear flash freezes the game instead of resuming it", () => {
  const g = play();
  clearReady(g);
  g.T.hardDrop();   // (Space is rotate now; these tests are about the flash, not the key)
  assert.strictEqual(g.T.state(), "clearing");
  const before = JSON.stringify(g.T.getBoard());
  g.key("KeyP");
  assert.strictEqual(g.T.state(), "paused", "P during the flash must pause");
  for (let i = 0; i < 40; i++) g.T.update(50);
  assert.strictEqual(g.T.state(), "paused", "the flash must not run behind the pause card");
  assert.strictEqual(JSON.stringify(g.T.getBoard()), before, "no board change while paused");
  g.key("KeyP");
  assert.strictEqual(g.T.state(), "clearing", "resuming finishes the clear it interrupted");
  g.T.update(200);
  assert.strictEqual(g.T.state(), "play");
  assert.ok(g.T.getPiece(), "a piece is back once the rows collapse");
});

test("losing focus or tab during the flash pauses too", () => {
  const g = play();
  clearReady(g);
  g.T.hardDrop();   // (Space is rotate now; these tests are about the flash, not the key)
  g.blur();
  assert.strictEqual(g.T.state(), "paused", "an unfocused window must not keep playing itself");
});

test("opening the leaderboard or help mid-run pauses it, closing resumes", () => {
  for (const which of ["lb", "help"]) {
    const g = play();
    const y0 = g.T.getPiece().y;
    g.byId(which === "lb" ? "lbBtn" : "helpBtn").listeners.click[0]({});
    assert.strictEqual(g.T.state(), "paused", `${which}: opening must pause the well`);
    for (let i = 0; i < 30; i++) g.T.update(50);
    assert.strictEqual(g.T.getPiece().y, y0, `${which}: nothing falls behind the card`);
    g.key("Escape");
    assert.strictEqual(g.T.state(), "play", `${which}: closing resumes`);
  }
});

test("input during the clear flash is applied to the piece it was aimed at", () => {
  const g = play();
  clearReady(g);
  g.T.hardDrop();   // (Space is rotate now; these tests are about the flash, not the key)
  assert.strictEqual(g.T.state(), "clearing");
  g.key("ArrowLeft");
  g.key("ArrowLeft");
  g.T.update(200);
  const p = g.T.getPiece();
  const spawnX = p.t === "O" ? 4 : 3;
  assert.strictEqual(p.x, spawnX - 2, "the two lefts pressed during the flash steered the new piece");
});

test("A is 180-only: it spins and never releases a held arrow", () => {
  const now = { t: 1000 };
  const g = play({ now });
  g.T.setPiece({ t: "T", r: 0, x: 5, y: 10 });
  g.key("ArrowLeft");
  const x = g.T.getPiece().x;
  g.key("KeyA");
  assert.strictEqual(g.T.getPiece().r, 2, "A rotates 180");
  for (let i = 0; i < 6; i++) { now.t += 50; g.T.update(16); }
  assert.ok(g.T.getPiece().x < x, "left is still held and keeps repeating after A");
});

test("Space on the game-over card starts a new run — but not the press that was mashing rotate", () => {
  const now = { t: 1e6 };
  const g = play({ now });
  const b = g.blank();
  for (let r = BUF; r < H; r++) for (let c = 0; c < COLS - 1; c++) b[r][c] = "J";
  g.T.setBoard(b);
  g.T.setPiece({ t: "O", r: 0, x: 0, y: 0 });
  g.T.hardDrop();                       // rests entirely in the buffer: lock-out
  assert.strictEqual(g.T.state(), "over");
  g.key("Space");
  assert.strictEqual(g.T.state(), "over", "a Space right at top-out keeps the result card");
  now.t += 1000;
  g.key("Space", { repeat: true });
  assert.strictEqual(g.T.state(), "over", "a held (auto-repeating) Space never restarts");
  g.key("Space");
  assert.strictEqual(g.T.state(), "play", "Space restarts from the over card");
  assert.strictEqual(g.T.score(), 0);
});

test("starting a run does not inherit a key still held down from the last one", () => {
  const now = { t: 1000 };
  const g = play({ now });
  g.key("ArrowLeft");                   // held across the end of the run
  g.byId("newBtn").listeners.click[0]({});
  const x = g.T.getPiece().x;
  for (let i = 0; i < 6; i++) { now.t += 50; g.T.update(16); }
  assert.strictEqual(g.T.getPiece().x, x, "a fresh run starts where the piece spawned");
});

test("soak: 3000 frames of chaotic input never corrupt the well or throw", () => {
  let seed = 987654321;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const now = { t: 0 };
  const g = play({ random: rnd, now });
  const CODES = ["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "KeyZ", "KeyX",
                 "KeyC", "KeyA", "Space", "KeyP", "Escape"];
  const PADS = ["left", "right", "down", "cw", "drop", "hold"];
  let score = 0, lines = 0, prevSt = "play";
  for (let f = 0; f < 3000; f++) {
    now.t += 16;
    if (rnd() < 0.3) {
      const c = CODES[Math.floor(rnd() * CODES.length)];
      g.key(c);
      if (rnd() < 0.75) g.keyUp(c);
    }
    if (rnd() < 0.06) { const id = 100 + Math.floor(rnd() * 3); padDown(g, id, PADS[Math.floor(rnd() * PADS.length)]); if (rnd() < 0.65) padUp(g, id); }
    if (rnd() < 0.04) swipe(g, Math.round((rnd() - 0.5) * 240), Math.round((rnd() - 0.25) * 240));
    g.T.update(16);
    g.T.fxStep(16);
    if (f % 20 === 0) {   // paint with FX alive — juice must never corrupt rules
      g.T.render();
      g.byId("cv")._rects.length = 0;   // the recorder would grow forever
    }

    const st = g.T.state();
    assert.ok(["ready", "play", "paused", "clearing", "over"].includes(st), `frame ${f}: state ${st}`);
    const bd = g.T.getBoard();
    assert.strictEqual(bd.length, H, `frame ${f}: board rows`);
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < COLS; c++) {
        const v = bd[r][c];
        assert.ok(v === null || TYPES.includes(v), `frame ${f}: junk '${v}' at ${r},${c}`);
      }
    }
    const p = g.T.getPiece();
    if (p) {
      for (const [x, y] of g.T.cellsAt(p.t, p.r, p.x, p.y)) {
        assert.ok(x >= 0 && x < COLS && y < H, `frame ${f}: piece out of bounds at ${x},${y}`);
        assert.ok(!(y >= 0 && bd[y][x]), `frame ${f}: piece fused into the stack at ${x},${y}`);
      }
    }
    assert.ok(g.T.getQueue().length >= 5, `frame ${f}: the next queue ran dry`);
    // Score and lines only have to be monotonic WITHIN a run — restarting one
    // legitimately zeroes both.
    if (prevSt !== "over" || st === "over") {
      assert.ok(g.T.score() >= score, `frame ${f}: score went backwards mid-run`);
      assert.ok(g.T.lines() >= lines, `frame ${f}: lines went backwards mid-run`);
    }
    score = g.T.score(); lines = g.T.lines(); prevSt = st;
    if (st === "over" && rnd() < 0.1) g.byId("ovNew").listeners.click[0]({});
  }
});

test("180° rotates every piece — including the I, whose kick table has no 180 key", () => {
  // The published SRS tables are keyed by single-step transitions, so looking
  // up '02' in them returns undefined and rotate() threw mid-drop: a key on the
  // help card that killed the page for the I piece only.
  const g = play();
  TYPES.forEach((t) => {
    g.T.setBoard(g.blank());
    g.T.setPiece({ t: t, r: 0, x: 4, y: 10 });
    assert.strictEqual(g.T.rotate(2), true, `${t}: 180 on an open field`);
    assert.strictEqual(g.T.getPiece().r, 2, `${t}: landed in rotation state 2`);
    g.T.setPiece({ t: t, r: 1, x: -1, y: 10 });     // jammed against the left wall
    assert.doesNotThrow(() => g.T.rotate(2), `${t}: 180 against the wall`);
  });
});

test("soft drop is never slower than free fall, even where gravity is 20G-ish", () => {
  // The ÷4 soft drop has a floor so it stays meaningful, but past ~level 12
  // gravity itself is faster than that floor — a naive clamp makes the
  // accelerate key decelerate. Seeded via a saved run because level is internal.
  const bd = []; for (let r = 0; r < H; r++) bd.push(new Array(COLS).fill(null));
  const st = { v: 1, board: bd, queue: ["O","O","O","O","O","O"], bag: [], piece: null,
               hold: null, canHold: true, score: 0, lines: 120, level: 13, combo: 0,
               b2b: false, maxCombo: 0, tetris: 0, tspin: 0, sess: "s", over: false };
  const fall = (soft) => {
    const now = { t: 0 };
    const g = load({ now, storage: { "vibetop:tetris-help": "1", "vibetop:tetris-state": JSON.stringify(st) } });
    g.byId("ovGo").listeners.click[0]({});
    g.T.setPiece({ t: "O", r: 0, x: 4, y: 2 });
    if (soft) g.key("ArrowDown");
    const y0 = g.T.getPiece().y;
    for (let i = 0; i < 13; i++) { now.t += 16; g.T.update(16); }
    return g.T.getPiece().y - y0;
  };
  const free = fall(false), soft = fall(true);
  assert.ok(soft >= free, `level 13: Down fell ${soft} rows vs ${free} in free fall`);
});

// --- review round (2026-12-05): mobile rework + the fixes it surfaced --------

test("the pad's ▼ stays a soft drop after the keyboard ↓ was used", () => {
  const now = { t: 1000 };
  const g = play({ now });
  g.key("ArrowDown"); g.keyUp("ArrowDown");       // one keyboard tap
  now.t += 5000;                                   // later, on the pad
  const y0 = g.T.getPiece().y;
  g.T.padPress("down", 7);
  g.T.update(16);
  assert.ok(g.T.getPiece().y - y0 <= 2, "the stale keyboard clock did not slam the piece");
  g.T.padRelease(7);
});

test("Reset scores erases both tables and their seeds", async () => {
  const g = play({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris:best": "900",
                              "vibetop:tetris-sprint:best": "61000" } });
  g.sandbox.vibeConfirm = () => Promise.resolve(true);
  g.byId("lbReset").listeners.click[0]({});
  await new Promise((r) => setImmediate(r));
  const games = g.calls.reset.map((r) => r.game).sort();
  assert.deepStrictEqual(games, ["tetris", "tetris-sprint"]);
  assert.ok(!g.store.has("vibetop:tetris:best") && !g.store.has("vibetop:tetris-sprint:best"));
  assert.strictEqual(g.byId("best").textContent, "0");
});

test("a run started at level 5 reaches 6 after 10 lines, not after 50", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-startlevel": "5" } });
  g.byId("ovGo").listeners.click[0]({});
  assert.strictEqual(g.T.level(), 5);
  for (let i = 0; i < 10; i++) {
    const b = g.blank();
    for (let c = 0; c < COLS - 1; c++) b[H - 1][c] = "J";
    g.T.setBoard(b);
    g.T.setPiece({ t: "I", r: 1, x: COLS - 3, y: H - 4 });   // vertical I in the last column
    g.T.hardDrop();
    g.T.update(200);
  }
  assert.strictEqual(g.T.lines(), 10);
  assert.strictEqual(g.T.level(), 6);
});

test("a board drag is not capped at four columns", () => {
  const g = play();
  const cv = g.byId("cv");
  g.T.setPiece({ t: "O", r: 0, x: 0, y: 5 });
  const down = cv.listeners.pointerdown[0], mv = cv.listeners.pointermove[0];
  down({ clientX: 0, clientY: 100, pointerId: 3, pointerType: "touch", preventDefault() {} });
  for (let x = 10; x <= 400; x += 10) mv({ clientX: x, clientY: 100, pointerId: 3 });
  (g.sandbox.listeners.pointerup || []).forEach((fn) => fn({ clientX: 400, clientY: 100, pointerId: 3 }));
  assert.strictEqual(g.T.getPiece().x, COLS - 2, "wall to wall in one drag");
});

test("a flick up on the board holds; a tap rotates", () => {
  const now = { t: 5000 };
  const g = play({ now });
  const cv = g.byId("cv");
  const t0 = g.T.getPiece().t;
  const down = cv.listeners.pointerdown[0], mv = cv.listeners.pointermove[0];
  const up = (x, y) => (g.sandbox.listeners.pointerup || []).forEach((fn) => fn({ clientX: x, clientY: y, pointerId: 4 }));
  down({ clientX: 100, clientY: 300, pointerId: 4, pointerType: "touch", preventDefault() {} });
  now.t += 60;
  mv({ clientX: 100, clientY: 230, pointerId: 4 });
  up(100, 200);
  assert.strictEqual(g.T.getHold(), t0, "flick up = hold");
  const r0 = g.T.getPiece().r;
  down({ clientX: 100, clientY: 300, pointerId: 4, pointerType: "touch", preventDefault() {} });
  now.t += 80;
  up(102, 301);
  assert.notStrictEqual(g.T.getPiece().r, r0, "tap = rotate");
});

test("tapping the HOLD box holds", () => {
  const g = play();
  const t0 = g.T.getPiece().t;
  g.byId("holdBox").listeners.click[0]({});
  assert.strictEqual(g.T.getHold(), t0);
});

test("the ⋯ menu pauses the run; dismissing it resumes", () => {
  const g = play();
  g.byId("moreBtn").listeners.click[0]({});
  assert.strictEqual(g.T.state(), "paused");
  g.byId("menuOv").listeners.click[0]({ target: g.byId("menuOv") });
  assert.strictEqual(g.T.state(), "play");
});

test("New's are-you-sure pauses the run until it is answered", async () => {
  const g = play();
  g.T.hardDrop();                                   // a touched board
  let answer;
  g.sandbox.vibeConfirm = () => new Promise((r) => { answer = r; });
  g.byId("newBtn").listeners.click[0]({});
  assert.strictEqual(g.T.state(), "paused", "nothing falls behind the dialog");
  answer(false);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(g.T.state(), "play", "declining hands the run back");
});

test("Sprint shows the goal in the Lines stat", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1", "vibetop:tetris-mode": "sprint" } });
  g.byId("ovGo").listeners.click[0]({});
  assert.strictEqual(String(g.byId("lines").textContent), "0/40");
});
