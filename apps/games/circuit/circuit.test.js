// Circuit Runner's physics, run for real.
//
// The game is one IIFE inside circuit.html with no exports, so this loads the
// REAL script text into a vm sandbox and boots it. Only the host APIs Node
// lacks are stubbed, and they are stubbed GENERICALLY — a 2D context whose
// drawing calls do nothing (the page never reads a pixel back: there is no
// getImageData/putImageData anywhere in it), elements that record classes and
// listeners, localStorage as a Map. The sibling shared/gamescore.js is loaded
// for real rather than shimmed. No game logic is reimplemented here: every
// number asserted below comes out of the shipped step() / updatePlayer() /
// collideX() / collideY() actually running.
//
// What is NOT covered, and cannot be without a browser: anything whose only
// output is pixels (drawTile/draw, the parallax and theme work), the WebAudio
// synthesis (with no AudioContext, audio() returns null and every SFX is the
// same no-op a sound-blocked browser takes), and the rAF pacing in tick()
// (requestAnimationFrame is inert here; the tests drive step() directly, which
// is the fixed-60Hz physics the accumulator feeds anyway).
//
// The page already exposes window.__crTest (place/input/step/spawn/tile) and
// window.__cr() for its Playwright specs; this file drives the same hooks in
// Node, so a physics regression is caught by `node --test` in a second instead
// of only by a browser run.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const HTML_PATH = process.env.CIRCUIT_HTML || path.join(__dirname, "circuit.html");
const HTML = fs.readFileSync(HTML_PATH, "utf8");

// The game script is the last <script> block in the file, the one with no src.
function gameSource(html) {
  const m = html.match(/<script>\s*\(function \(\) \{\s*'use strict';[\s\S]*?\n\}\)\(\);\s*<\/script>/);
  assert.ok(m, "could not find the game IIFE in circuit.html");
  return m[0].replace(/^<script>/, "").replace(/<\/script>$/, "");
}
const SRC = gameSource(HTML);
const GAMESCORE = fs.readFileSync(path.join(__dirname, "..", "..", "..", "shared", "gamescore.js"), "utf8");

// --- the host Node does not have -----------------------------------------
// A no-op 2D context. Every call the page makes is a draw; nothing is read
// back, so "do nothing" is a faithful headless canvas rather than a fake
// answer standing in for real logic.
function ctx2d() {
  const g = {
    canvas: null, fillStyle: "", strokeStyle: "", font: "", textAlign: "",
    globalAlpha: 1, imageSmoothingEnabled: true, lineWidth: 1,
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    measureText: () => ({ width: 0 }),
  };
  for (const k of ["save", "restore", "translate", "scale", "rotate", "beginPath", "closePath",
                   "clip", "rect", "arc", "moveTo", "lineTo", "stroke", "fill", "fillRect",
                   "clearRect", "strokeRect", "fillText", "strokeText", "drawImage",
                   "setTransform", "resetTransform", "putImageData"]) g[k] = () => {};
  return g;
}

function element(tag, doc) {
  const el = {
    tagName: (tag || "div").toUpperCase(),
    style: {}, dataset: {}, hidden: false, textContent: "", innerHTML: "", value: "",
    width: 0, height: 0, children: [], parentNode: null, _classes: new Set(), _on: {},
    classList: {
      add(...c) { c.forEach((x) => el._classes.add(x)); },
      remove(...c) { c.forEach((x) => el._classes.delete(x)); },
      toggle(c, on) { if (on === undefined) on = !el._classes.has(c); on ? el._classes.add(c) : el._classes.delete(c); return on; },
      contains(c) { return el._classes.has(c); },
    },
    getContext() { const g = ctx2d(); g.canvas = el; return g; },
    addEventListener(t, fn) { (el._on[t] = el._on[t] || []).push(fn); },
    removeEventListener() {},
    appendChild(c) { el.children.push(c); c.parentNode = el; return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); return c; },
    insertBefore(c) { el.children.unshift(c); return c; },
    replaceChildren() { el.children.length = 0; },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    focus() {}, blur() {}, click() {}, scrollIntoView() {},
    setAttribute(k, v) { el[k] = v; }, getAttribute(k) { return el[k]; },
    removeAttribute(k) { delete el[k]; },
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 448, height: 240, top: 0, left: 0, right: 448, bottom: 240 }),
    requestFullscreen: () => Promise.resolve(),
    setPointerCapture() {}, releasePointerCapture() {},
    // a click/keydown the page installed, fired by hand
    fire(type, ev) { (el._on[type] || []).forEach((fn) => fn(Object.assign({ preventDefault() {}, stopPropagation() {}, target: el }, ev))); },
  };
  return el;
}

// Boot the real game. Returns the sandbox plus the hooks it publishes.
// `store` is the page's localStorage: hand a second boot() the Map the first
// one wrote to and that second page IS a reload of the first.
function boot(src, store) {
  const els = new Map();
  const doc = {
    hidden: false, fullscreenElement: null, _on: {},
    documentElement: null, body: null, head: null,
    getElementById(id) { if (!els.has(id)) els.set(id, element("div", doc)); return els.get(id); },
    createElement(tag) { return element(tag, doc); },
    createTextNode: (t) => ({ nodeValue: t }),
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener(t, fn) { (doc._on[t] = doc._on[t] || []).push(fn); },
    removeEventListener() {},
    exitFullscreen: () => Promise.resolve(),
    fire(type, ev) { (doc._on[type] || []).forEach((fn) => fn(Object.assign({ preventDefault() {}, stopPropagation() {} }, ev))); },
  };
  doc.documentElement = element("html", doc);
  doc.body = element("body", doc);
  doc.head = element("head", doc);

  store = store || new Map();
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    document: doc,
    navigator: { userAgent: "node", maxTouchPoints: 0, vibrate: undefined, getGamepads: undefined },
    location: { origin: "http://localhost", href: "http://localhost/circuit.html", search: "" },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    // The loop must not run itself: every test steps the physics explicitly.
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    performance: { now: () => 0 },
    devicePixelRatio: 1,
    innerWidth: 960, innerHeight: 540,
    // no AudioContext => audio() returns null and every SFX is a no-op, which
    // is the same path a browser with sound blocked takes.
    AudioContext: undefined, webkitAudioContext: undefined,
    _on: {},
    addEventListener(t, fn) { (sandbox._on[t] = sandbox._on[t] || []).push(fn); },
    removeEventListener() {},
    postMessage() {},
    Image: function Image() { return element("img", doc); },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.parent = sandbox;          // window.parent === window => not embedded
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  // The sibling <script src="gamescore.js"> the page depends on: load the REAL
  // one (it is pure localStorage + DOM), not a shim.
  new vm.Script(GAMESCORE, { filename: "gamescore.js" }).runInContext(sandbox);
  new vm.Script(src, { filename: "circuit.html" }).runInContext(sandbox);
  return sandbox;
}

// --- level geometry, measured from the real builders ----------------------
// Sector 01 is full of pipes and blocks, so "walk right for 200 frames" only
// means anything on a stretch that is actually clear. These read the shipped
// tile array via window.__crBuild rather than hard-coding column numbers that
// would rot the moment a level is edited.
function geom(w, i) {
  const b = w.__crBuild(i || 0);
  const solid = new Set(b.T.SOLID);
  const at = (x, y) => (x < 0 || x >= b.w || y < 0 || y >= b.h ? 0 : b.tiles[y * b.w + x]);
  // a column you can stand in with `h` tiles of head room above the floor
  const walkable = (x, h) => {
    if (!solid.has(at(x, b.gy))) return false;
    for (let k = 1; k <= (h || 2); k++) if (solid.has(at(x, b.gy - k))) return false;
    return true;
  };
  return { b, solid, at, walkable };
}

// The LONGEST stretch of `h`-clear walkable columns in sector 01, so a test
// that runs or jumps has room to do it without meeting a pipe. Returns the
// column to start from: a few tiles in, facing the rest of the stretch.
function openRun(w, len, h) {
  const G = geom(w);
  // Stop well short of the flag: the longest clear stretch in a sector is its
  // run-up to the flagpole, and touching that hands control to startFlag() —
  // the player stops steering and every movement assertion reads zero.
  const limit = Math.min(G.b.w, (G.b.flagX || G.b.w) - 24);
  let run = 0, best = 0, bestEnd = 0;
  for (let x = 2; x < limit; x++) {
    run = G.walkable(x, h) ? run + 1 : 0;
    if (run > best) { best = run; bestEnd = x; }
  }
  assert.ok(best >= len, `sector 01 needs a ${len}-tile stretch with ${h || 2} tiles of head room, longest is ${best}`);
  return bestEnd - best + 2;
}

// A booted game, parked in a known place, with sound off and the level's own
// wandering enemies cleared so a physics test is about physics.
function game(src) {
  const w = boot(src || SRC);
  const T = w.__crTest;
  T.silence();
  const snap = () => w.__cr();
  const input = (o) => T.input(o || {});
  const step = (n) => T.step(n || 1);
  // Leave the title card the way the game does: begin sector 01, then step
  // through the real 'intro' state until it hands over to 'play'. Poking
  // `state` directly would skip startMusic/updateHud and stop being the
  // situation the player is actually in.
  T.level(0);
  for (let i = 0; i < 300 && snap().state !== "play"; i++) step(1);
  assert.strictEqual(snap().state, "play", "the intro handed over to play");
  T.clear();
  // Stand still on solid ground and settle, so every test starts grounded.
  // With no column given, pick a stretch long enough to run the whole length
  // of without meeting a pipe.
  const ground = (tx) => {
    T.place(tx === undefined ? openRun(w, 14, 5) : tx, GY - 1);
    input({});
    step(12);
    T.clear();
    assert.ok(snap().onGround, "the test starts on solid ground");
  };
  return { w, T, snap, input, step, ground };
}

// The physics constants, read out of the source text so a test that talks
// about MAX_RUN is talking about the shipped number.
function num(name) {
  const m = SRC.match(new RegExp("\\b" + name + "\\s*=\\s*(-?[0-9.]+)"));
  assert.ok(m, name + " not found in circuit.html");
  return parseFloat(m[1]);
}
const TS = num("TS"), GY = num("GY");
const ACC_WALK = num("ACC_WALK"), MAX_WALK = num("MAX_WALK");
const MAX_RUN = num("MAX_RUN"), FRICTION = num("FRICTION");
const JUMP_V = num("JUMP_V"), COYOTE = num("COYOTE"), JUMP_BUF = num("JUMP_BUF");
const GRAV_HOLD = num("GRAV_HOLD"), GRAV_FALL = num("GRAV_FALL");

// --- it boots at all -----------------------------------------------------

test("the game script boots headless and reaches its title screen", () => {
  const { snap, w } = game();
  assert.strictEqual(typeof w.__crTest, "object", "the test hooks are published");
  assert.strictEqual(w.__crLevelCount, 7, "all seven sectors are registered");
  assert.ok(snap().level, "a level is loaded");
});

test("no sprite row is the wrong width", () => {
  // bake() records any pixel row whose length disagrees with the declared
  // width — an off-by-one there shifts every pixel to its right and is
  // invisible in a diff.
  const { w } = game();
  // The array comes from the vm realm, so copy it before comparing.
  assert.deepStrictEqual(Array.from(w.__crSpriteWarnings), [], "mis-sized sprite rows");
});

// --- ground movement -----------------------------------------------------

test("walking accelerates by ACC_WALK a frame and clamps at MAX_WALK", () => {
  const { snap, input, step, ground } = game();
  ground();
  input({ right: true });
  step(1);
  assert.ok(Math.abs(snap().vx - ACC_WALK) < 1e-9, "one frame of walk = ACC_WALK");
  step(60);                          // MAX_WALK/ACC_WALK is 18 frames
  assert.ok(Math.abs(snap().vx - MAX_WALK) < 1e-9, `walking tops out at MAX_WALK, got ${snap().vx}`);
});

test("running is faster than walking and never exceeds MAX_RUN", () => {
  const { snap, input, step, ground } = game();
  ground();
  input({ right: true, run: true });
  step(60);                          // MAX_RUN/ACC_RUN is 20 frames
  const vx = snap().vx;
  assert.ok(vx > MAX_WALK, "running beats walking");
  assert.ok(vx <= MAX_RUN + 1e-9, `never past MAX_RUN, got ${vx}`);
  assert.ok(Math.abs(vx - MAX_RUN) < 1e-9, "and actually reaches it");
});

test("letting go brings you to a dead stop, not an asymptote", () => {
  const { snap, input, step, ground } = game();
  ground();
  input({ right: true });
  step(60);
  const fast = snap().vx;
  input({});
  step(1);
  assert.ok(Math.abs(snap().vx - (fast - FRICTION)) < 1e-9, "friction is subtracted, not scaled");
  step(60);
  assert.strictEqual(snap().vx, 0, "and it reaches exactly zero");
});

test("turning at speed skids instead of flipping direction", () => {
  const { snap, input, step, ground } = game();
  ground();
  input({ right: true });
  step(60);
  input({ left: true });
  step(1);
  const vx = snap().vx;
  assert.ok(vx > 0, "still carrying rightward momentum one frame into the turn");
  assert.ok(vx < MAX_WALK - ACC_WALK, "but shedding it faster than plain acceleration");
});

// --- the jump ------------------------------------------------------------

test("a jump leaves the ground at JUMP_V, running adds to it", () => {
  const { snap, input, step, ground } = game();
  ground();
  input({ jump: true });
  step(1);
  assert.ok(Math.abs(snap().vy - (JUMP_V + GRAV_HOLD)) < 1e-9,
            "standing jump = JUMP_V, then one frame of held gravity");

  const g2 = game();
  g2.ground();
  g2.input({ right: true, run: true });
  g2.step(60);                        // at MAX_RUN
  g2.input({ right: true, run: true, jump: true });
  g2.step(1);
  assert.ok(g2.snap().vy < snap().vy, "a running jump launches harder");
});

test("a held jump rises higher than a tapped one (GRAV_HOLD vs GRAV_FALL)", () => {
  assert.ok(GRAV_HOLD < GRAV_FALL, "the held gravity must be the lighter one");
  const apex = (hold) => {
    const { snap, input, step, ground } = game();
    ground();
    const y0 = snap().py;
    input({ jump: true });
    let top = y0;
    for (let i = 0; i < 90; i++) {
      // A tap: the button is released after a single frame.
      if (!hold && i === 1) input({});
      step(1);
      top = Math.min(top, snap().py);
    }
    return (y0 - top) / TS;                      // tiles cleared
  };
  const held = apex(true), tap = apex(false);
  assert.ok(held > tap + 0.5, `held ${held.toFixed(2)}t must clear more than tap ${tap.toFixed(2)}t`);
  // The comment above JUMP_V promises four tiles with margin for a standing
  // jump, because the pipes in sector 01 are four tiles tall.
  assert.ok(held >= 4.0, `a standing jump must clear 4 tiles, got ${held.toFixed(2)}`);
  // JUMP_MIN floors the shortest hop: a 1-frame tap still leaves the ground
  // properly, so the button reads as proportional rather than 4x apart.
  assert.ok(tap >= 1.5, `even a tap is a real hop, got ${tap.toFixed(2)}`);
});

test("coyote time forgives a late jump, but only for COYOTE frames", () => {
  // Walk off the right-hand end of a ledge, wait N frames in the air, then
  // press jump. Inside the window it must fire; one frame past it must not.
  const tryAfter = (frames) => {
    const { w, snap, input, step, T } = game();
    T.place(8, 12);
    input({});
    step(12);
    assert.ok(snap().onGround, "starts grounded");
    // Step off the world's edge by teleporting into open air above a pit:
    // row 12 at a column with no ground under it. Sector 01 has a pit; find it.
    const b = w.__crBuild(0);
    const solid = new Set(b.T.SOLID);
    let pit = -1;
    for (let x = 20; x < b.w - 10 && pit < 0; x++) {
      if (!solid.has(b.tiles[b.gy * b.w + x]) && !solid.has(b.tiles[(b.gy + 1) * b.w + x])) pit = x;
    }
    assert.ok(pit > 0, "sector 01 has a pit to fall into");
    T.place(pit, 12);
    input({});
    step(frames);                       // falling, no ground under us
    assert.ok(!snap().onGround, "airborne");
    const vyBefore = snap().vy;
    input({ jump: true });
    step(1);
    return snap().vy < vyBefore;        // did the press launch us upward?
  };
  assert.ok(tryAfter(1), "a jump one frame after walking off must still fire");
  assert.ok(tryAfter(COYOTE - 1), `still inside the ${COYOTE}-frame window`);
  assert.ok(!tryAfter(COYOTE + 4), "well past the window it must be refused");
});

test("a jump pressed just before landing fires on landing (JUMP_BUF)", () => {
  // Hop, release, then re-press while still descending. The press must be
  // remembered and spent the instant the feet touch down, instead of being
  // eaten because it arrived one frame early — that eaten press is what the
  // buffer exists for, and on a touch screen it is most of them.
  const rejumpAfterPressing = (framesBeforeLanding) => {
    const { snap, input, step, ground } = game();
    ground();
    // How long is the hop? Measure it once, so the press can be timed against
    // the real arc rather than a guessed frame count.
    input({ jump: true });
    step(1);
    input({});
    const air = [];
    while (!snap().onGround && air.length < 300) { step(1); air.push(snap().py); }
    assert.ok(air.length > framesBeforeLanding + 2, "the hop lasted long enough to time a press inside");
    const total = air.length;

    // Same hop again, pressing `framesBeforeLanding` frames before touchdown.
    const g = game();
    g.ground();
    g.input({ jump: true });
    g.step(1);
    g.input({});
    for (let i = 0; i < total - framesBeforeLanding; i++) g.step(1);
    assert.ok(!g.snap().onGround, "still in the air when the press lands");
    g.input({ jump: true });                 // a fresh rising edge
    for (let i = 0; i < framesBeforeLanding + 2; i++) g.step(1);
    return g.snap().vy < 0;                  // did it launch again off the landing?
  };
  assert.ok(JUMP_BUF > 1, "there is a buffer to test");
  assert.ok(rejumpAfterPressing(3), "a press 3 frames before landing must still jump");
  assert.ok(rejumpAfterPressing(JUMP_BUF - 2), `a press ${JUMP_BUF - 2} frames early is inside JUMP_BUF`);
});

// --- tile collision ------------------------------------------------------

// A wall to run into: a column that is solid at head height, with several
// clear walkable columns to its left to build up speed in.
function wallColumn(w) {
  const G = geom(w);
  const gy = G.b.gy;
  const limit = Math.min(G.b.w, (G.b.flagX || G.b.w) - 8);
  for (let x = 6; x < limit; x++) {
    if (!G.solid.has(G.at(x, gy - 1))) continue;
    let clear = true;
    for (let k = 1; k <= 5; k++) if (!G.walkable(x - k, 3)) { clear = false; break; }
    if (clear) return { x, G };
  }
  return null;
}

test("running into a wall stops at the tile edge instead of entering it", () => {
  const { w, snap, input, step, T } = game();
  const found = wallColumn(w);
  assert.ok(found, "sector 01 has a wall to run into");
  T.place(found.x - 5, GY - 1);
  T.clear();
  const x0 = snap().px;
  input({ right: true, run: true });
  step(120);
  const s1 = snap();
  const PW = 11;                                 // small player width
  // collideX's box is [x, x+w-1]. The invariant is that no part of it ever
  // shares a column with the solid tile — that is exactly what a tunnelling
  // bug breaks, and it survives the 1px overhang the w-1 convention allows.
  assert.ok(Math.floor((s1.px + PW - 1) / TS) < found.x,
            `the collision box must stay out of column ${found.x}; player at ${s1.px}`);
  assert.ok(s1.px > x0, "it did move before being stopped");
  assert.ok(s1.px + PW > found.x * TS - TS,
            "and pressed right up against the wall, not stalled short");
  // Pinned: another second of holding run changes nothing.
  step(60);
  assert.ok(Math.abs(snap().px - s1.px) < 1,
            "held against the wall it goes nowhere, it does not creep through");
  assert.ok(Math.floor((snap().px + PW - 1) / TS) < found.x, "still outside the wall a second later");
});

test("open ground does not stop you: the same run with no wall keeps going", () => {
  const { w, snap, input, step, T } = game();
  T.place(openRun(w, 14, 5), GY - 1);
  T.clear();
  const x0 = snap().px;
  input({ right: true, run: true });
  step(60);
  assert.ok(snap().px > x0 + 4 * TS, "unobstructed running covers ground");
  assert.ok(snap().vx > 0, "and is still moving");
});

test("falling onto solid ground lands on top of it, grounded, with vy zeroed", () => {
  const { snap, step, input, T } = game();
  T.place(8, 4);                 // high above the ground rows
  input({});
  step(120);
  const s = snap();
  assert.strictEqual(s.vy, 0, "landing zeroes downward speed");
  assert.ok(s.onGround, "and marks grounded");
  // Player height is 15 while small; standing on row GY means feet at GY*TS.
  assert.ok(Math.abs((s.py + 15) - GY * TS) < 1e-9,
            `feet rest exactly on the ground row, py=${s.py}`);
});

test("a fast fall cannot tunnel through the floor", () => {
  const { snap, step, input, T } = game();
  T.place(8, 0);
  input({});
  step(300);                     // long enough to hit MAX_FALL and land
  const s = snap();
  assert.ok(s.onGround, "still caught by the floor at terminal velocity");
  assert.ok(s.py + 15 <= GY * TS + 0.001, "never ended up below the ground surface");
});

test("jumping into a ceiling stops you and cancels the rise", () => {
  // Sector 01's ? blocks sit 4 rows above the ground; standing under one and
  // jumping must bonk, not pass through.
  const { w, snap, input, step, T } = game();
  const b = w.__crBuild(0);
  const solid = new Set(b.T.SOLID);
  let col = -1;
  for (let x = 12; x < b.w - 4 && col < 0; x++) {
    for (let y = b.gy - 5; y < b.gy - 2; y++) {
      if (solid.has(b.tiles[y * b.w + x]) && !solid.has(b.tiles[(b.gy - 1) * b.w + x])) { col = x; break; }
    }
  }
  assert.ok(col > 0, "sector 01 has an overhead block");
  T.place(col, 12);
  input({});
  step(8);
  input({ jump: true });
  let bonked = false;
  for (let i = 0; i < 40; i++) {
    const before = snap().vy;
    step(1);
    if (before < 0 && snap().vy === 0) { bonked = true; break; }   // rise cancelled
  }
  assert.ok(bonked, "the head hit the block and the rise was cancelled");
});

// --- enemies -------------------------------------------------------------

test("landing on a goomba flattens it and bounces you off", () => {
  const { snap, input, step, T } = game();
  T.place(8, 12);
  input({});
  step(12);
  const p = snap();
  // Drop one right where we are standing, then fall onto it.
  const e = T.spawn("goomba", Math.round(p.px / TS), 12);
  assert.ok(e, "the hook placed an enemy");
  T.place(Math.round(p.px / TS), 9);       // above it
  input({});
  let stomped = false;
  for (let i = 0; i < 90 && !stomped; i++) {
    step(1);
    stomped = T.entsFull().some((x) => x.type === "goomba" && (x.flat || x.gone));
  }
  assert.ok(stomped, "the goomba was stomped");
  assert.ok(snap().vy < 0, "and the stomp bounced the player upward");
});

test("walking into a goomba from the side hurts instead of stomping it", () => {
  const { snap, input, step, T } = game();
  T.place(8, 12);
  input({});
  step(12);
  T.give("big");                            // so the hit shrinks rather than dies
  const p = snap();
  T.spawn("goomba", Math.round(p.px / TS) + 3, 12);
  input({ right: true });
  let hurt = false;
  for (let i = 0; i < 200 && !hurt; i++) { step(1); hurt = !snap().big; }
  assert.ok(hurt, "a side hit costs the power-up");
});

// --- levels --------------------------------------------------------------

test("every sector is built, sized and has a flag to reach", () => {
  const { w } = game();
  for (let i = 0; i < w.__crLevelCount; i++) {
    const b = w.__crBuild(i);
    assert.ok(b.w > 100, `sector ${i} is a real length (${b.w})`);
    assert.strictEqual(b.tiles.length, b.w * b.h, `sector ${i} tile array matches w*h`);
    assert.ok(b.flagX > 0 && b.flagX < b.w, `sector ${i} has a reachable flag`);
    assert.ok(b.start >= 0 && b.start < b.flagX, `sector ${i} starts before its flag`);
  }
});

test("the player spawns on solid ground in every sector", () => {
  const { w } = game();
  for (let i = 0; i < w.__crLevelCount; i++) {
    const b = w.__crBuild(i);
    const solid = new Set(b.T.SOLID);
    const under = [];
    for (let y = 0; y < b.h; y++) if (solid.has(b.tiles[y * b.w + b.start])) under.push(y);
    const wet = b.tiles.some((t) => t === b.T.WATER || t === b.T.SURF);
    assert.ok(under.length > 0 || wet, `sector ${i} start column has footing`);
  }
});

// --- the run in progress survives a reload --------------------------------
// A reload is a second page booted on the first page's localStorage. Nothing
// about the run is poked in: runs start from the title card's own Start button
// and are played through the same hooks as above.

const SAVE_KEY = "vibetop:circuit:state";
const byId = (w, id) => w.document.getElementById(id);
const savedRun = (store) => JSON.parse(store.get(SAVE_KEY) || "null");
const cardShown = (w) => byId(w, "overlay").classList.contains("show");

function toPlay(w) {
  for (let i = 0; i < 300 && w.__cr().state !== "play"; i++) w.__crTest.step(1);
  assert.strictEqual(w.__cr().state, "play", "the intro handed over to play");
}
// A page on `store`, as a visitor finds it: title card or Continue card.
function page(store) {
  const w = boot(SRC, store);
  w.__crTest.silence();
  return w;
}
// Press the card's primary button (Start / Continue) and play into the sector.
function go(w) { byId(w, "ovGo").onclick(); toPlay(w); w.__crTest.clear(); return w; }
// Earn points the way a player does: land on a goomba.
function stomp(w) {
  const T = w.__crTest, before = w.__cr().score;
  T.place(8, 12); T.input({}); T.step(12);
  const tx = Math.round(w.__cr().px / TS);
  T.spawn("goomba", tx, 12);
  T.place(tx, 9);
  for (let i = 0; i < 90 && w.__cr().score === before; i++) T.step(1);
  assert.ok(w.__cr().score > before, "the stomp scored");
  T.step(30); T.clear();
}
// Lose a life the way a player does: walk into a goomba while small.
function walkIntoGoomba(w) {
  const T = w.__crTest;
  T.place(8, 12); T.input({}); T.step(12);
  T.spawn("goomba", Math.round(w.__cr().px / TS) + 3, 12);
  T.input({ right: true });
  for (let i = 0; i < 200 && w.__cr().state !== "dead"; i++) T.step(1);
  T.input({});
  assert.strictEqual(w.__cr().state, "dead", "the side hit killed the small player");
}
// Walk into the flagpole and let the clear sequence (slide, clock drain) run.
function clearSector(w, i) {
  const T = w.__crTest, b = w.__crBuild(i);
  T.clear();
  T.place(b.flagX - 3, GY - 1);
  T.input({ right: true });
  for (let k = 0; k < 4000 && !/^(cleared|win)$/.test(w.__cr().state); k++) T.step(1);
  T.input({});
  assert.match(w.__cr().state, /^(cleared|win)$/, "the sector was cleared");
}

test("a reload brings the run back: sector, score, lives, same score-table session", () => {
  const store = new Map();
  const a = go(page(store));
  stomp(a);
  walkIntoGoomba(a);                       // 3 -> 2 lives, written at once
  const was = a.__cr(), run = savedRun(store);
  assert.ok(was.score > 0 && was.lives === 2);
  assert.ok(run && run.sess, "the run is in storage, with its session id");
  assert.strictEqual(run.lives, 2, "the lost life is saved when it is lost, not after the fall");

  const b = page(store);                   // the reload
  const now = b.__cr();
  assert.strictEqual(now.level, was.level);
  assert.strictEqual(now.score, was.score);
  assert.strictEqual(now.coins, was.coins);
  assert.strictEqual(now.lives, 2);
  assert.ok(cardShown(b), "it comes back behind a card");
  assert.strictEqual(byId(b, "ovGo").textContent, "Continue");
  assert.match(byId(b, "ovMsg").textContent, new RegExp("score " + was.score + ", 2 units left"));

  go(b);
  assert.strictEqual(b.__cr().score, was.score, "Continue keeps the score");
  assert.strictEqual(b.__cr().lives, 2, "and the lives");
  assert.strictEqual(savedRun(store).sess, run.sess, "the session was not reopened");

  // ...so the run is still ONE row in the table when it ends on the new page.
  b.__crTest.setLives(1);
  walkIntoGoomba(b);
  for (let i = 0; i < 200 && b.__cr().state !== "over"; i++) b.__crTest.step(1);
  assert.strictEqual(b.__cr().state, "over");
  const rows = b.vibeScores.list({ game: "circuit" }).filter((e) => e.s === run.sess);
  assert.strictEqual(rows.length, 1, "one run, one row");
  assert.strictEqual(rows[0].v, was.score);
  assert.strictEqual(b.vibeScores.stats("circuit", "").n, 1, "one game played");
});

test("a restored run waits for Continue: no clock, no enemy, no lost life before the tap", () => {
  const store = new Map();
  const a = go(page(store));
  a.__crTest.step(24 * 30);                // burn half a minute of sector clock
  assert.ok(a.__cr().time < 400 - 25);
  // the tab is hidden, then discarded
  a.document.hidden = true; a.document.fire("visibilitychange");
  (a._on.pagehide || []).forEach((fn) => fn({}));

  const b = page(store);
  const t0 = b.__cr();
  b.__crTest.spawn("goomba", Math.round(t0.px / TS), 12);   // standing on the player
  b.__crTest.step(24 * 500);               // longer than the whole sector clock
  const t1 = b.__cr();
  assert.strictEqual(t1.state, "title", "nothing runs behind the card");
  assert.strictEqual(t1.time, t0.time, "the clock did not move");
  assert.strictEqual(t1.lives, 3, "no life was lost");
  assert.strictEqual(t1.px, t0.px);
  // hiding the page again while the card is up changes nothing either
  b.document.hidden = true; b.document.fire("visibilitychange");
  assert.strictEqual(b.__cr().state, "title");
  assert.strictEqual(savedRun(store).lives, 3);

  b.__crTest.clear();
  byId(b, "ovGo").onclick();
  assert.strictEqual(b.__cr().state, "intro", "Continue enters the sector the ordinary way");
  toPlay(b);
  assert.strictEqual(b.__cr().time, 400, "with a full clock: the sector starts over");
});

test("a reload on the sector-clear card resumes at the NEXT sector with the bonus and the power-up", () => {
  const store = new Map();
  const a = go(page(store));
  a.__crTest.give("fire");
  clearSector(a, 0);
  const was = a.__cr();
  assert.strictEqual(was.state, "cleared");
  assert.ok(was.score > 0, "the time bonus was paid");

  const b = page(store);
  assert.strictEqual(b.__cr().level, b.__crBuild(1).name, "sector 02 is loaded");
  assert.strictEqual(b.__cr().score, was.score);
  assert.ok(b.__cr().big && b.__cr().fire, "still carrying the power-up");
  go(b);
  assert.strictEqual(b.__cr().level, b.__crBuild(1).name);
  assert.ok(b.__cr().fire);
});

test("a reload does not hand back points earned since the sector began, nor a power-up a death took", () => {
  const store = new Map();
  const a = go(page(store));
  const start = savedRun(store).score;
  stomp(a);
  assert.ok(a.__cr().score > start);
  assert.strictEqual(savedRun(store).score, start, "the live score is not what is saved");
  assert.strictEqual(page(store).__cr().score, start, "so a reload cannot farm a rebuilt sector");

  // run the clock out while big: the death strips the power-up
  a.__crTest.give("fire"); a.__crTest.clear(); a.__crTest.input({});
  for (let i = 0; i < 24 * 401 && a.__cr().state !== "dead"; i++) a.__crTest.step(1);
  assert.strictEqual(a.__cr().state, "dead");
  const b = page(store);
  assert.strictEqual(b.__cr().lives, 2);
  assert.ok(!b.__cr().big && !b.__cr().fire, "the reload comes back small");
  assert.strictEqual(b.__cr().score, a.__cr().score, "a death keeps the score, as it does without a reload");
});

test("the mid-sector checkpoint survives a reload", () => {
  const store = new Map();
  const a = go(page(store));
  const cp = a.__crBuild(0).checkpoint;
  assert.ok(cp > 0, "sector 01 has a checkpoint");
  assert.strictEqual(savedRun(store).cp, false);
  a.__crTest.place(cp + 1, GY - 1);
  a.__crTest.step(2);
  assert.strictEqual(savedRun(store).cp, true, "written when it is crossed");
  const b = page(store);
  assert.strictEqual(Math.floor(b.__cr().px / TS), cp, "the reload respawns at the checkpoint");
});

// The enemies are rebuilt at their start positions on every life. One placed on
// the checkpoint column killed the player before any input could matter, every
// life, until game over. NOT go(): that helper clears the enemies.
test("a checkpoint respawn is survivable in every sector: nothing lands on you before you can act", () => {
  for (let i = 0; i < boot(SRC, new Map()).__crLevelCount; i++) {
    const store = new Map();
    store.set(SAVE_KEY, JSON.stringify({ v: 1, level: i, score: 0, coins: 0, lives: 3, cp: true, big: false, fire: false, sess: "x" }));
    const w = page(store);
    byId(w, "ovGo").onclick(); toPlay(w);
    const cp = w.__crBuild(i).checkpoint, c0 = w.__cr();
    assert.strictEqual(Math.floor(c0.px / TS), cp, `sector ${i + 1} respawns at its checkpoint`);
    const roaming = new Set(["goomba", "koopa", "koopaRed", "para", "cheep", "blooper"]);
    const close = w.__crTest.entsFull().filter((e) => roaming.has(e.type) && Math.abs(e.x / TS - cp) <= 5);
    assert.strictEqual(close.map((e) => e.type).join(","), "", `sector ${i + 1}: no roaming enemy starts beside the checkpoint`);
    w.__crTest.input({});
    for (let f = 0; f < 240; f++) {
      w.__crTest.step(1);
      assert.notStrictEqual(w.__cr().state, "dead", `sector ${i + 1}: standing still, dead after ${f} frames`);
    }
  }
});

test("a sector entered from its start keeps every enemy, checkpoint or not", () => {
  const fresh = boot(SRC, new Map());
  byId(fresh, "ovGo").onclick(); toPlay(fresh);
  assert.strictEqual(fresh.__crTest.entsFull().length, fresh.__crBuild(0).spawns.length);
});

// --- sectors 06 and 07: conveyor belts and laser gates ----------------------
function inSector(i) {
  const w = go(page(new Map()));
  w.__crTest.level(i); toPlay(w); w.__crTest.input({});
  return w;
}
// the first column where `tile` is the floor, with clear air above it
function findTile(w, i, tile) {
  const b = w.__crBuild(i);
  for (let x = 0; x < b.w; x++) for (let y = 2; y < b.h; y++) {
    if (b.tiles[y * b.w + x] === tile && b.tiles[y * b.w + x + 2] === tile) return { x: x + 1, y };
  }
  return null;
}

test("a conveyor carries a player who is standing still, each way, and only while standing on it", () => {
  const w = inSector(5), T = w.__crBuild(5).T;
  for (const [tile, sign] of [[T.CONV_R, 1], [T.CONV_L, -1]]) {
    const at = findTile(w, 5, tile);
    assert.ok(at, "sector 06 has that belt");
    w.__crTest.clear();
    w.__crTest.place(at.x, at.y); w.__crTest.step(4);
    const x0 = w.__cr().px;
    w.__crTest.step(10);
    const moved = w.__cr().px - x0;
    assert.ok(Math.abs(moved - sign * 6) < 0.01, `ten frames on the belt move you ${sign * 6}px (moved ${moved})`);
    assert.strictEqual(w.__cr().vx, 0, "the belt carries you; it does not give you speed of your own");
  }
  // plain ground does nothing of the kind
  w.__crTest.place(4, GY); w.__crTest.step(4);
  const g0 = w.__cr().px; w.__crTest.step(10);
  assert.strictEqual(w.__cr().px, g0);
});

test("you can always walk against a belt", () => {
  const w = inSector(5), at = findTile(w, 5, w.__crBuild(5).T.CONV_L);
  w.__crTest.clear();
  w.__crTest.place(at.x, at.y); w.__crTest.step(4);
  const x0 = w.__cr().px;
  w.__crTest.input({ right: true }); w.__crTest.step(30);
  assert.ok(w.__cr().px > x0 + 8, "walking beats the belt");
});

test("a laser gate hurts only while it is live, and its cycle leaves time to pass", () => {
  const w = inSector(5);
  const gateAt = w.__crBuild(5).spawns.filter((s) => s.type === "laser")[0];
  w.__crTest.clear();                      // keeps the gates, removes the walkers
  assert.ok(w.__crTest.ents().some((e) => e.type === "laser"), "clear() leaves the gates");
  // Stand in the beam for two full cycles as a big player: every hit shrinks
  // you once and then shields you, so count the frames you were hit in.
  let hits = 0, safe = 0, longestSafe = 0;
  for (let f = 0; f < 320; f++) {
    w.__crTest.give("big");
    w.__crTest.place(gateAt.x, gateAt.y + gateAt.h);
    const before = w.__cr().big;
    w.__crTest.step(1);
    const c = w.__cr();
    assert.notStrictEqual(c.state, "dead", "a gate is an ordinary hit, not a fatal one");
    if (before && (!c.big || c.mode === "shrink")) { hits++; safe = 0; for (let k = 0; k < 150 && w.__cr().mode !== "normal"; k++) w.__crTest.step(1); }
    else { safe++; longestSafe = Math.max(longestSafe, safe); }
  }
  assert.ok(hits >= 1, "the live beam hits");
  assert.ok(longestSafe >= 60, `the dark part of the cycle is long enough to walk through (${longestSafe} frames)`);
});

test("nothing kills a gate: not a stomp, not a fireball's worth of points", () => {
  const w = inSector(5);
  const n = () => w.__crTest.ents().filter((e) => e.type === "laser" && !e.gone).length;
  const before = n(), score = w.__cr().score;
  const g = w.__crBuild(5).spawns.filter((s) => s.type === "laser")[0];
  w.__crTest.give("star");
  w.__crTest.place(g.x, g.y + g.h); w.__crTest.step(30);
  assert.strictEqual(n(), before, "an overclocked player walks through, the gate stays");
  assert.strictEqual(w.__cr().score, score, "and it is worth nothing");
});

test("New game replaces the save, so a reload cannot resurrect the old run", () => {
  const store = new Map();
  const a = go(page(store));
  stomp(a);
  walkIntoGoomba(a);
  const old = a.__cr();

  // from the Continue card's own "New game"
  const b = page(store);
  assert.strictEqual(byId(b, "ovAlt").textContent, "New game");
  byId(b, "ovAlt").onclick();
  assert.deepStrictEqual(
    [savedRun(store).score, savedRun(store).lives, savedRun(store).level], [0, 3, 0]);
  const c = page(store);
  assert.strictEqual(c.__cr().score, 0);
  assert.strictEqual(c.__cr().lives, 3);
  assert.notStrictEqual(c.__cr().score, old.score);

  // and from the toolbar's New button mid-run (it asks first)
  go(c); stomp(c); walkIntoGoomba(c);
  for (let i = 0; i < 400 && c.__cr().state !== "play"; i++) c.__crTest.step(1);
  assert.ok(savedRun(store).score > 0 && savedRun(store).lives === 2);
  byId(c, "newBtn").fire("click");
  byId(c, "ovGo").onclick();               // "Start over"
  assert.deepStrictEqual([savedRun(store).score, savedRun(store).lives], [0, 3]);
  assert.strictEqual(page(store).__cr().score, 0);
});

test("a damaged or missing save gives the ordinary title screen and a clean new game", () => {
  const good = { v: 1, level: 1, score: 500, coins: 3, lives: 2, cp: false, big: false, fire: false, sess: "g1-1" };
  const bad = [
    null, "", "not json", "{", "null", "[]", "42", "\"x\"", "{}",
    JSON.stringify(Object.assign({}, good, { v: 2 })),
    JSON.stringify(Object.assign({}, good, { level: 99 })),
    JSON.stringify(Object.assign({}, good, { level: -1 })),
    JSON.stringify(Object.assign({}, good, { level: 1.5 })),
    JSON.stringify(Object.assign({}, good, { level: "1" })),
    JSON.stringify(Object.assign({}, good, { level: "__proto__" })),
    JSON.stringify(Object.assign({}, good, { score: -5 })),
    JSON.stringify(Object.assign({}, good, { score: 1e300 })),
    JSON.stringify(Object.assign({}, good, { score: null })),
    JSON.stringify(Object.assign({}, good, { score: "500" })),
    JSON.stringify(Object.assign({}, good, { coins: 5000 })),
    JSON.stringify(Object.assign({}, good, { lives: 1e6 })),
    JSON.stringify(Object.assign({}, good, { lives: -1 })),
    JSON.stringify(Object.assign({}, good, { lives: [3] })),
  ];
  for (const payload of bad) {
    const store = new Map();
    if (payload !== null) store.set(SAVE_KEY, payload);
    let w;
    assert.doesNotThrow(() => { w = page(store); }, `boot survives ${payload}`);
    const s = w.__cr();
    assert.strictEqual(byId(w, "ovGo").textContent, "Start", `title card for ${payload}`);
    assert.deepStrictEqual([s.state, s.score, s.coins, s.lives, s.level],
                           ["title", 0, 0, 3, w.__crBuild(0).name], `fresh state for ${payload}`);
    go(w);
    assert.deepStrictEqual([w.__cr().score, w.__cr().lives], [0, 3]);
  }
  // The control: the same payload, undamaged, IS restored — so the list above
  // fails on its damage and not on something else. Odd-typed optional fields
  // degrade to safe values instead of spoiling the run.
  const store = new Map([[SAVE_KEY, JSON.stringify(Object.assign({}, good, { cp: "yes", big: 1, fire: {}, sess: 7 }))]]);
  const w = page(store);
  const s = w.__cr();
  assert.deepStrictEqual([s.score, s.coins, s.lives, s.level, s.big, s.fire],
                         [500, 3, 2, w.__crBuild(1).name, false, false]);
  go(w);
  assert.ok(typeof savedRun(store).sess === "string" && savedRun(store).sess, "a bad session id is replaced");
  assert.strictEqual(savedRun(store).cp, false);
});

test("a finished run is not resurrected and not counted twice", () => {
  // game over
  const store = new Map();
  const a = go(page(store));
  stomp(a);
  a.__crTest.setLives(1);
  walkIntoGoomba(a);
  for (let i = 0; i < 200 && a.__cr().state !== "over"; i++) a.__crTest.step(1);
  assert.strictEqual(a.__cr().state, "over");
  assert.strictEqual(store.has(SAVE_KEY), false, "game over deletes the save");
  assert.strictEqual(a.vibeScores.stats("circuit", "").n, 1);
  const b = page(store);
  assert.strictEqual(b.__cr().state, "title");
  assert.strictEqual(byId(b, "ovGo").textContent, "Start", "the next visit is the title screen");
  assert.strictEqual(b.__cr().score, 0);
  assert.strictEqual(b.vibeScores.stats("circuit", "").n, 1, "still one game played");

  // victory
  const store2 = new Map();
  const c = go(page(store2));
  const last = c.__crLevelCount - 1;
  c.__crTest.level(last); toPlay(c);
  clearSector(c, last);
  assert.strictEqual(c.__cr().state, "win");
  assert.strictEqual(store2.has(SAVE_KEY), false, "winning deletes the save");
  const d = page(store2);
  assert.strictEqual(byId(d, "ovGo").textContent, "Start");
  assert.deepStrictEqual([d.vibeScores.stats("circuit", "").n, d.vibeScores.stats("circuit", "").w], [1, 1]);
});

test("a reload during the last life's death ends the run once, on the new page", () => {
  const store = new Map();
  const a = go(page(store));
  stomp(a);
  a.__crTest.setLives(1);
  walkIntoGoomba(a);                       // dead, 0 lives, game-over card not reached
  const sess = savedRun(store).sess, score = a.__cr().score;
  assert.strictEqual(savedRun(store).lives, 0);
  assert.strictEqual(a.vibeScores.stats("circuit", "").n, 0, "not counted yet");

  const b = page(store);
  assert.strictEqual(b.__cr().state, "over", "no playable run with zero lives");
  assert.strictEqual(byId(b, "ovTitle").textContent, "Game over");
  assert.strictEqual(store.has(SAVE_KEY), false);
  assert.strictEqual(b.vibeScores.stats("circuit", "").n, 1);
  const rows = b.vibeScores.list({ game: "circuit" }).filter((e) => e.s === sess);
  assert.deepStrictEqual(Array.from(rows, (e) => e.v), [score]);

  const c = page(store);                   // and once more
  assert.strictEqual(byId(c, "ovGo").textContent, "Start");
  assert.strictEqual(c.vibeScores.stats("circuit", "").n, 1, "counted once");
});

test("Relay can boost once per jump and recharge by landing", () => {
  const { ground, input, step, snap } = game();
  ground();
  for (let attempt = 0; attempt < 2; attempt++) {
    input({ jump: true });
    step(10);
    input({});
    step(4);
    const before = snap().vy;
    input({ jump: true });
    step();
    assert.ok(snap().vy < before - 1);
    input({});
    step(4);
    const boosted = snap().vy;
    input({ jump: true });
    step();
    assert.ok(snap().vy > boosted, "third press cannot boost again");
    input({});
    step(70);
    assert.ok(snap().onGround);
  }
});

test("a quick Down tap brakes into the windup, then accelerates the dive", () => {
  const { w, ground, input, step, snap } = game();
  ground();
  input({ right: true, run: true });
  step(20);
  input({ right: true, jump: true, run: true });
  step(10);
  assert.ok(snap().vy < 0 && snap().vx > 0);
  const before = snap();
  w.document.fire("keydown", { code: "ArrowDown" });
  w.document.fire("keyup", { code: "ArrowDown" });
  step();
  assert.ok(snap().vy > before.vy && snap().vy < 0, "Relay eases out of the rise");
  assert.ok(snap().vx > 0 && snap().vx < before.vx, "the windup eases out of the run");
  input({});
  const speeds = [];
  for (let i = 0; i < 30 && !snap().onGround; i++) {
    step();
    if (snap().vy > 0) speeds.push(snap().vy);
  }
  assert.ok(speeds[0] < num("MAX_FALL") && Math.max(...speeds) > num("MAX_FALL"));
  assert.strictEqual(snap().py, GY * TS - 15, "feet stop exactly on the floor");
  assert.strictEqual(snap().slamming, false);
});

test("holding Down before takeoff does not slam until the next press", () => {
  const { ground, input, step, snap } = game();
  ground();
  input({ down: true });
  step();
  input({ down: true, jump: true });
  step(7);
  assert.ok(snap().vy < 0);
  input({});
  step();
  input({ down: true });
  step();
  assert.ok(snap().slamming);
});

test("a slam breaks a plain brick and uses normal stomp scoring on the enemy below", () => {
  const { w, T, snap, input, step } = game();
  const { T: tiles } = w.__crBuild(0);
  assert.strictEqual(T.tile(20, 9), tiles.BRICK);
  T.place(20, 8);
  step();
  const enemy = T.spawn("goomba", 20, 12);
  enemy.vx = 0;
  input({ down: true });
  for (let i = 0; i < 30 && !enemy.flat; i++) step();
  assert.strictEqual(T.tile(20, 9), tiles.EMPTY);
  assert.strictEqual(T.tile(21, 9), tiles.Q, "the adjacent power cache is intact");
  assert.ok(enemy.flat && snap().vy < 0, "the stomp still bounces Relay off the enemy");
  assert.strictEqual(snap().score, 150, "the brick and the stomp each score once");
  assert.strictEqual(snap().slamming, false);
});

test("a single impact opens a power cache and breaks the brick sharing its edge", () => {
  const { w, T, snap, input, step } = game();
  const { T: tiles } = w.__crBuild(0);
  T.place(21.5, 8);
  step();
  input({ down: true });
  for (let i = 0; i < 25 && !snap().onGround; i++) step();
  assert.strictEqual(T.tile(21, 9), tiles.USED);
  assert.strictEqual(T.tile(22, 9), tiles.EMPTY);
  assert.strictEqual(snap().score, 50, "the reward still has its emergence animation");
  assert.ok(T.ents().some(e => e.type === "mushroom"));
  step(24);
  assert.ok(snap().big, "Relay can collect the power cell on top of the opened cache");
  assert.strictEqual(snap().score, 1050);
});

test("a cache filled with several coins pays once per slam", () => {
  const { w, T, snap, input, step } = game();
  const { T: tiles } = w.__crBuild(0);
  T.place(24, 4);
  step();
  input({ down: true });
  step(45);
  assert.strictEqual(T.tile(24, 5), tiles.BRICK, "the multi-coin brick still holds treasure");
  assert.strictEqual(snap().coins, 1);
  assert.strictEqual(snap().score, 200);
});

test("Relay can jump to the first low cache and brick and slam both from above", () => {
  const { w, T, snap, input, step } = game();
  const { T: tiles } = w.__crBuild(0);
  const reach = (x) => {
    for (let i = 0; i < 90 && snap().px < x; i++) step();
    assert.ok(snap().px >= x, "ordinary movement reaches the takeoff or target");
  };
  input({ right: true, run: true });
  reach(198);
  input({ right: true, run: true, jump: true });
  reach(274);
  assert.ok(snap().py + 15 < 10 * TS, "Relay clears the top of the cache");
  input({ down: true });
  step(30);
  assert.strictEqual(T.tile(17, 10), tiles.USED);
  assert.strictEqual(snap().coins, 1);
  assert.ok(snap().onGround && snap().py === 10 * TS - 15);

  input({ right: true, jump: true });
  reach(19 * TS);
  input({ down: true });
  step(30);
  assert.strictEqual(T.tile(19, 10), tiles.EMPTY);
  assert.strictEqual(snap().score, 250);
  assert.ok(snap().onGround && snap().py === GY * TS - 15);
});

test("a slam onto a warp pipe requires a new Down press to enter it", () => {
  const { T, snap, input, step, w } = game();
  const [tx, ty] = Object.keys(w.__crBuild(0).warps)[0].split(",").map(Number);
  T.place(tx, ty - 2);
  step();
  input({ down: true });
  step(25);
  assert.ok(snap().onGround && snap().mode === "normal", "holding Down after impact keeps Relay on top");
  input({});
  step();
  input({ down: true });
  step();
  assert.strictEqual(snap().mode, "pipe");
});

test("ground pound lands on a moving platform and leaves Relay riding it", () => {
  const { T, snap, input, step } = game();
  T.place(8, 7);
  step();
  const platform = T.spawn("plat", 8, 10, { dy: -1.1, min: 7, max: 11 });
  input({ down: true });
  for (let i = 0; i < 25 && !snap().onGround; i++) step();
  assert.ok(snap().onGround && !snap().slamming);
  assert.ok(Math.abs(snap().py + 15 - platform.y) <= 2, "Relay stays above the moving deck");
  step(5);
  assert.ok(snap().onGround && Math.abs(snap().py + 15 - platform.y) <= 2);
});

test("Down on the gamepad slams in the air and respects swimming physics", () => {
  const { w, T, snap, ground, input, step } = game();
  const pad = { connected: true, buttons: [], axes: [0, 0] };
  w.navigator.getGamepads = () => [pad];
  ground();
  input({ jump: true });
  step(10);
  pad.buttons[13] = { pressed: true };
  step();
  assert.ok(snap().slamming);

  T.level(2);
  input({});
  pad.buttons[13].pressed = false;
  step(100);
  T.place(6, 8);
  step();
  pad.axes[1] = 0.8;
  step();
  assert.ok(!snap().slamming && snap().vy <= num("SWIM_MAXFALL"));
});

// --- eating the thing that makes you grow must never cost a life -----------
// The player stands still for half a second while growing. Everything else kept
// moving: the platform left without you, and an enemy walked into you.

test("growing on a moving platform does not drop you off it", () => {
  for (const motion of [{ dx: 1 }, { dx: -1 }, { dy: 1.1 }, { dy: -1.1 }]) {
    const { T, w, snap, step } = game();
    // open air: nothing in the rows the platform and the rider pass through
    const G = geom(w);
    let c = 8;
    const own = G.b.spawns.filter((e) => e.type === "plat").map((e) => e.x);
    while (own.some((x) => Math.abs(x - c) < 16) || ![...Array(11).keys()].every((i) => [1, 2, 3, 4, 5, 6, 7, 8].every((y) => !G.at(c + i, y)))) c++;
    c += 3;
    // on the trailing edge, where a platform that moves on leaves you soonest
    T.place(motion.dx > 0 ? c + 0.1 : motion.dx < 0 ? c + 2.2 : c + 1, 5);
    const plat = T.spawn("plat", c, 5, Object.assign({ w: 3, min: motion.dx ? c - 3 : 2, max: motion.dx ? c + 8 : 8 }, motion));
    step(10);
    assert.ok(snap().onGround, "riding: " + JSON.stringify(motion));
    const p = snap();
    const m = T.spawn("mushroom", p.px / TS, p.py / TS);
    m.x = p.px; m.y = snap().py;
    step(38);
    assert.ok(snap().big, "it was eaten");
    assert.ok(snap().onGround && Math.abs(snap().py + 30 - plat.y) <= 2,
      `still on the platform: ${JSON.stringify(motion)} feet ${snap().py + 30} platform ${plat.y}`);
  }
});

test("the world really holds its breath while you grow or shrink", () => {
  const { T, snap, step, ground } = game();
  ground();
  const p = snap();
  T.spawn("goomba", p.px / TS + 5, GY - 1);
  T.spawn("mushroom", p.px / TS, p.py / TS);
  step(2);
  assert.strictEqual(snap().mode, "grow");
  const x = () => T.entsFull().find((e) => e.type === "goomba").x;
  const was = x();
  step(20);
  assert.strictEqual(snap().mode, "grow");
  assert.strictEqual(x(), was, "an enemy walked while you could not");
});

test("an enemy touched in the same instant does not beat the power-up", () => {
  const { T, snap, step, ground } = game();
  ground();
  const p = snap(), lives = p.lives;
  T.spawn("goomba", p.px / TS + 0.3, GY - 1);              // listed BEFORE the item
  T.spawn("mushroom", p.px / TS, p.py / TS);
  step(1);
  assert.strictEqual(snap().mode, "grow");
  step(120);
  assert.strictEqual(snap().lives, lives);
  assert.notStrictEqual(snap().state, "dead");
});

test("growing pressed against a wall does not push you through the floor", () => {
  const { T, w, snap, step, ground } = game();
  const G = geom(w);
  // a wall two tiles tall with clear floor to its left
  let x = 6;
  while (!(G.walkable(x, 4) && G.walkable(x - 1, 4) && G.solid.has(G.at(x + 1, GY - 1)) && G.solid.has(G.at(x + 1, GY - 2)))) x++;
  ground(x);
  T.nudge((x + 1) * TS - 11 - snap().px);                  // flush: small is 11 wide
  T.spawn("mushroom", snap().px / TS - 0.5, snap().py / TS);
  step(40);
  assert.ok(snap().big);
  assert.ok(Math.abs(snap().py + 30 - GY * TS) < 0.01, `feet ${snap().py + 30}, floor ${GY * TS}`);
  assert.ok(snap().px + 12 <= (x + 1) * TS, `right edge ${snap().px + 12} wall ${(x + 1) * TS}`);
});

// --- riding and climbing ----------------------------------------------------
function rider(motion) {
  const g = game(), G = geom(g.w);
  const own = G.b.spawns.filter((e) => e.type === "plat").map((e) => e.x);
  let c = 8;
  while (own.some((x) => Math.abs(x - c) < 16) || ![...Array(6).keys()].every((i) => [1, 2, 3, 4, 5, 6, 7, 8, 9].every((y) => !G.at(c + i, y)))) c++;
  g.T.place(c + 1, 5);
  g.plat = g.T.spawn("plat", c, 5, Object.assign({ w: 3, min: 3, max: 9 }, motion));
  g.step(5);
  return g;
}

test("riding a platform down, the feet never leave it", () => {
  for (const dy of [0.5, 0.9, 1.1, -0.9, -1.1]) {
    const { snap, step, plat } = rider({ dy });
    for (let i = 0; i < 200; i++) {                       // both directions, several turns
      step(1);
      assert.ok(snap().onGround, `in the air on frame ${i} at ${dy}`);
      assert.ok(Math.abs(snap().py + 15 - plat.y) < 0.01, `feet ${snap().py + 15}, deck ${plat.y}`);
    }
  }
});

test("you can still jump off a platform that is moving", () => {
  for (const dy of [1.1, -1.1]) {
    const { snap, step, input, plat } = rider({ dy });
    input({ jump: true });
    step(10);
    assert.ok(!snap().onGround && snap().py + 15 < plat.y - 10, "off the deck at " + dy);
  }
});

test("the top of a vine carries you on up, never back down first", () => {
  const w = boot(SRC), T = w.__crTest;
  T.silence();
  let vines = 0;
  for (let l = 0; l < w.__crLevelCount; l++) {
    const b = w.__crBuild(l);
    for (const key of Object.keys(b.contents).filter((k) => b.contents[k] === "vine")) {
      const [x, y] = key.split(",").map(Number);
      T.level(l);
      T.step(100);
      T.clear();
      T.place(x, y + 3);
      T.step(3);
      T.clear();
      T.input({ jump: true });
      T.step(30);
      T.input({});
      T.step(150);                                          // it is fully grown
      if (T.tile(x, y - 1) !== b.T.VINE) continue;          // the jump missed a hidden block
      vines++;
      T.place(x, y);
      T.input({ up: true });
      let last = w.__cr().py;
      for (let i = 0; i < 400; i++) {
        T.step(1);
        const s = w.__cr();
        if (Math.abs(s.py - last) > 40 || s.px < x * TS - 40 || s.px > x * TS + 40) break;   // arrived above
        assert.ok(s.py <= last + 0.01, `sector ${l + 1}: down from ${last} to ${s.py} in ${s.mode}`);
        assert.ok(i < 399, "never reached the top");
        last = s.py;
      }
    }
  }
  assert.ok(vines >= 2, "climbed " + vines);
});
