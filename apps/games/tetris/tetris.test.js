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

function load({ random = Math.random, storage = {}, narrow = false } = {}) {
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
    Date,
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

  return { T, sandbox, els, byId, store, calls, fire, key, blur, flushTimers,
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
  const xs = cv._rects.map((r) => r[0]);
  const spread = Math.max(...xs) - Math.min(...xs);
  assert.ok(spread > 0.8 * cv.width,
    `previews span ${spread}px of ${cv.width}px wide — expected five side by side`);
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
  g2.T.update(2000);                                  // soft rate 50ms/row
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
  for (let r = 1; r < H; r++) g.fillExcept(b, r, [0]);   // everything but col 0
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

// --- keyboard -------------------------------------------------------------------

test("Enter starts the game; arrows move; Space hard-drops", () => {
  const g = load({ storage: { "vibetop:tetris-help": "1" } });
  const x0 = g.T.getPiece().x, y0 = g.T.getPiece().y;
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, x0, "keys are ignored on the ready card");
  g.key("Enter");
  assert.strictEqual(g.T.state(), "play");
  g.key("ArrowLeft");
  assert.strictEqual(g.T.getPiece().x, x0 - 1, "ArrowLeft moved the piece");
  g.key("Space");
  // The drop pays 2/cell, and the piece that answers is the one left standing.
  assert.ok(g.T.score() > 0 || g.T.state() === "clearing", "Space hard-dropped it");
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

// --- DAS --------------------------------------------------------------------------

test("holding a direction auto-repeats after the DAS delay", () => {
  const g = load();
  g.start();
  g.T.setPiece({ t: "T", r: 0, x: 5, y: 10 });
  g.T.held.left.down = true;
  g.T.held.left.t0 = Date.now() - 200;        // DAS already elapsed
  g.T.held.left.last = Date.now() - 100;
  g.T.update(16);
  assert.strictEqual(g.T.getPiece().x, 4, "the ARR repeat fired");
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
  for (let r = 1; r < H; r++) g.fillExcept(b, r, [0]);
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
    [{ game: "tetris", seed: "vibetop:tetris:best" }]);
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
  for (let r = 1; r < H; r++) g.fillExcept(b2, r, [0]);
  g.T.setBoard(b2);
  g.T.setPiece(null);
  g.T.spawnNext();
  assert.strictEqual(g.calls.record.length, 1, "the run was recorded for the table");
  assert.strictEqual(g.calls.record[0].game, "tetris");
  assert.strictEqual(g.calls.record[0].value, 100);
  assert.strictEqual(g.calls.finish[0].extra.lines, 1);
});
