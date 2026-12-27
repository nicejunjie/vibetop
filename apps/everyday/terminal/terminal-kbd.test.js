/* Tests for terminal-kbd.js — the mobile keyboard/dictation overlay injected
 * into every /tN/ page. Pin the system key bar's control bytes and exercise
 * the keyboard and scrolling handlers with a stubbed DOM and xterm.
 *
 *   node --test apps/everyday/terminal/terminal-kbd.test.js
 *
 * These bytes are load-bearing: Enter MUST be CR (a TUI like Claude Code needs
 * \r, not \n), the horizontal trackpad slide sends Ctrl+F/Ctrl+B (cursor move,
 * NOT arrows), and a wrong control byte silently breaks the on-screen keys.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const KbdInput = require("./lib/kbd-input.js");

const SRC = fs.readFileSync(path.join(__dirname, "terminal-kbd.js"), "utf8");

function extractKeyBytes() {
  const m = SRC.match(/var KBD_KEY_BYTES\s*=\s*(\{[\s\S]*?\});/);
  assert.ok(m, "could not find KBD_KEY_BYTES map in terminal-kbd.js");
  // eslint-disable-next-line no-eval
  return vm.runInNewContext("(" + m[1] + ")");
}

test("system-key bar maps to the correct control bytes", () => {
  const b = extractKeyBytes();
  assert.equal(b.Escape, "\x1b");
  assert.equal(b.Tab, "\x09");
  assert.equal(b.CtrlC, "\x03");
  assert.equal(b.Enter, "\r", "Enter must be CR (\\r) for TUIs, not \\n");
  assert.equal(b.Backspace, "\x7f");
});

test("arrow keys send CSI cursor sequences", () => {
  const b = extractKeyBytes();
  assert.equal(b.ArrowUp, "\x1b[A");
  assert.equal(b.ArrowDown, "\x1b[B");
  assert.equal(b.ArrowRight, "\x1b[C");
  assert.equal(b.ArrowLeft, "\x1b[D");
});

test("horizontal trackpad slide sends emacs char-move, not arrows", () => {
  const b = extractKeyBytes();
  // Ctrl+F / Ctrl+B move the text cursor (harmless when nothing to move);
  // arrows would drive a TUI's menu/history instead — the documented reason.
  assert.equal(b.CtrlF, "\x06");
  assert.equal(b.CtrlB, "\x02");
});

test("tab activation tells xterm to reveal the latest output", () => {
  assert.match(SRC, /type === 'vibetop-show-latest'/);
  assert.match(SRC, /window\.term\.scrollToBottom\(\)/);
  assert.match(SRC, /followLatestUntil = Date\.now\(\) \+ 10000/);
  assert.match(SRC, /followLatestTimer = setInterval\(function \(\)/,
    'resize settling must continuously follow the bottom, not rely on fixed delays');
  assert.match(SRC, /requestAnimationFrame\(revealLatest\)/,
    "ring-buffer replay must keep following the bottom while activation is armed");
  const sharedHandler = SRC.indexOf("type === 'vibetop-show-latest'");
  const desktopReturn = SRC.indexOf('if (!isTouch) {');
  assert.ok(sharedHandler >= 0 && sharedHandler < desktopReturn,
    'show-latest listener must be registered before the desktop early return');
});

test("manual history navigation cancels activation's bottom-follow settle window", () => {
  assert.match(SRC, /function cancelLatest\(\) \{[\s\S]*?clearInterval\(followLatestTimer\)/);
  assert.match(SRC, /addEventListener\('wheel', cancelLatest/,
    'mouse-wheel scrollback must immediately stop bottom-following');
  assert.match(SRC, /while \(acc > 18\) \{ cancelLatest\(\); scrollGesture\(t, -1, c\.clientX, y\)/,
    'touch scrollback must immediately stop bottom-following');
  assert.match(SRC, /requestId <= cancelledLatestThrough\) return/,
    'late retries from any already-started activation must not re-arm after a user scroll');
});

test("terminal wrapper follows the live bottom after resize reflow", () => {
  const wrapper = fs.readFileSync(path.join(__dirname, 'terminals.html'), 'utf8');
  assert.match(wrapper, /wasAtLatest = \(b\.baseY - b\.viewportY\) <= 1/);
  assert.match(wrapper, /if \(wasAtLatest\) showLatest\(active\);/,
    'resize must preserve deliberate scrollback and only restore a previously live viewport');
  assert.doesNotMatch(wrapper, /resizeLatestTimer/,
    'resize must not create a fresh reveal request after the user has had time to scroll');
});

test("the terminal's own resize paths follow the live bottom", () => {
  assert.match(SRC, /function claimSize\(\) \{[\s\S]*?if \(atLatest\(\)\) armLatest\(\);[\s\S]*?var c = t\.cols/,
    'two-finger and double-click resize should follow only a live viewport');
  assert.doesNotMatch(SRC, /t\.onResize\(function \(\) \{\s*armLatest\(\);/,
    'a late resize event must not yank an already-scrolled viewport to the bottom');
});

function interactionHarness(touch = false, nav = {}) {
  let now = 5000;
  const listeners = {}, sent = [], input = [];
  const kept = {}, localStorage = { getItem: (k) => kept[k] || null, setItem: (k, v) => { kept[k] = v; } };
  const intervals = new Map(), timeouts = new Map(), later = [], made = [];
  const term = { rows: 69, cols: 257, element: { clientWidth: 1800 },
    buffer: { active: { type: 'normal', baseY: 0, viewportY: 0 } }, input(s) { input.push(s); }, onScroll() {}, scrollToBottom() { this.buffer.active.viewportY = this.buffer.active.baseY; } };
  class Socket {
    constructor() { this.readyState = 1; }
    addEventListener() {}
    removeEventListener() {}
    send(bytes) { sent.push(new TextDecoder().decode(bytes)); }
  }
  Object.assign(Socket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  const document = { hidden: false, addEventListener() {}, getElementById: () => null, querySelector: () => null, hasFocus: () => true };
  if (touch) {
    document.addEventListener = (n, f) => (listeners['doc:' + n] ||= []).push(f);
    document.body = { appendChild() {} };
    document.createElement = () => made[made.push(Object.assign(new EventTarget(), { value: '', style: {}, setAttribute() {}, appendChild() {}, remove() {},
      focus() { document.activeElement = this; }, blur() { if (document.activeElement === this) document.activeElement = null; } })) - 1];
  }
  const window = { term, WebSocket: Socket, matchMedia: () => ({ matches: touch }),
    TerminalKbdInput: { create: send => KbdInput.create(send, {
      setTimeout(fn, ms) { const id = Symbol(); timeouts.set(id, { fn, ms }); return id; },
      clearTimeout(id) { timeouts.delete(id); },
    }) },
    addEventListener: (name, fn) => (listeners[name] ||= []).push(fn) };
  vm.runInNewContext(SRC, { window, document, navigator: nav, getComputedStyle: () => ({ font: '16px x' }), location: { pathname: '/t1/', origin: 'https://desk' }, localStorage, Date: { now: () => now },
    TextEncoder, setTimeout: (fn, ms) => later.push({ fn, ms }), clearTimeout() {},
    setInterval(fn) { const id = Symbol(); intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); }, requestAnimationFrame() {} });
  if (touch) Array.from(intervals.values()).at(-1)(); // initialize the overlay
  new window.WebSocket('ws://test/t1/ws');
  return { window, kept, made, later, document, sent, input, term, overlay: window.__termOverlay, shield: window.__termShield,
    flush(ms) { for (const [id, timer] of timeouts) if (timer.ms === ms) { timeouts.delete(id); timer.fn(); } },
    geometry: () => window.__vibetopTerminalGeometry(), advance(ms) { now += ms; },
    emit(type, extra = {}) { for (const fn of listeners[type] || []) fn({ type, ...extra }); } };
}

function editEvent(overlay, type, props = {}) {
  return overlay.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), props));
}

function nativeBackspace(overlay, keydown = false) {
  if (keydown && !editEvent(overlay, 'keydown', { key: 'Backspace' })) return;
  if (!overlay.value) return;
  overlay.value = Array.from(overlay.value).slice(0, -1).join('');
  editEvent(overlay, 'input', { inputType: 'deleteContentBackward' });
}

test('soft Backspace repeats on an existing terminal line after the overlay resets', () => {
  const { overlay, input } = interactionHarness(true);
  editEvent(overlay, 'focus');
  nativeBackspace(overlay, true);  // initial press may have a keydown
  assert.deepEqual(input, ['\x7f']);
  nativeBackspace(overlay);       // soft-keyboard repeats can arrive as edits alone
  nativeBackspace(overlay);
  assert.deepEqual(input, ['\x7f', '\x7f', '\x7f']);
});

test('Backspace continues past the typed text and Enter sends only terminal input', () => {
  const { overlay, input } = interactionHarness(true);
  overlay.value += 'a🎉';
  editEvent(overlay, 'input', { inputType: 'insertText' });
  for (let i = 0; i < 3; i++) nativeBackspace(overlay);
  overlay.value += 'ls';
  editEvent(overlay, 'input', { inputType: 'insertText' });
  editEvent(overlay, 'keydown', { key: 'Enter' });
  nativeBackspace(overlay);
  assert.equal(input.join(''), 'a🎉\x7f\x7f\x7fls\r\x7f');
});

test('the placeholder never reaches the terminal, even typed in front of', () => {
  const { overlay, input } = interactionHarness(true);
  overlay.value = 'ls' + overlay.value;
  editEvent(overlay, 'input', { inputType: 'insertText' });
  editEvent(overlay, 'keydown', { key: 'Enter' });
  assert.equal(input.join(''), 'ls\r');
});

test('paste goes through the terminal as one paste', () => {
  const h = interactionHarness(true), pasted = [];
  h.term.paste = (s) => pasted.push(s);
  editEvent(h.overlay, 'paste', { clipboardData: { getData: () => 'a\n你好' } });
  assert.deepEqual(pasted, ['a\n你好']);
  assert.deepEqual(h.input, [], 'and not a second time as typing');
  nativeBackspace(h.overlay);
  assert.deepEqual(h.input, ['\x7f'], 'the keyboard still works after it');
});

// iOS starts its own text gestures when the finger is on the focused (or any editable)
// element, whatever the handlers do. So no touch may ever land on the textarea.
test('fingers land on a plain layer above the input, which has no touch handling', () => {
  const h = interactionHarness(true);
  const z = (e) => +/z-index:(\d+)/.exec(e.style.cssText)[1];
  assert.ok(z(h.shield) > z(h.overlay));
  assert.match(h.shield.style.cssText, /left:0;right:0;top:0;height:100%/);
  assert.doesNotMatch(SRC, /ov\.addEventListener\('(touch|click|mouse|pointer)/);
});

function gesture(h, ms) {
  h.term.element.querySelector = () => null;
  h.term.element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 257, height: 690 });
  h.term.buffer.active.getLine = () => ({ translateToString: () => 'word' });
  Object.assign(h.term, { select() {}, clearSelection() {}, hasSelection: () => ms > 450, getSelection: () => 'word' });
  h.window.innerWidth = 390;
  h.later.length = 0;
  const at = { clientX: 2, clientY: 5 };
  editEvent(h.shield, 'touchstart', { touches: [at] });
  if (ms > 450) h.later.find((t) => t.ms === 450).fn();
  return editEvent(h.shield, 'touchend', { touches: [], changedTouches: [at] });
}

for (const up of [true, false]) {
  test('a long-press leaves the keyboard ' + (up ? 'up' : 'down') + ' and offers Copy and Paste', () => {
    const h = interactionHarness(true);
    if (up) h.overlay.focus();
    let moves = 0;
    h.overlay.focus = h.overlay.blur = () => { moves++; };
    const native = gesture(h, 600);
    assert.equal(native, false, 'no mouse events follow the touch');
    assert.equal(moves, 0, 'focus is not touched at all');
    for (const label of ['Copy', 'Paste'])
      assert.equal(h.made.find((e) => e.textContent === label).style.display || '', '');
  });
}

test('a pinch changes the text size and keeps it; a two-finger tap still only resizes', () => {
  const h = interactionHarness(true);
  let fits = 0;
  Object.assign(h.term, { options: { fontSize: 13 }, fit() { fits++; } });
  h.term.element.clientHeight = 600;
  const two = (gap) => ({ touches: [{ clientX: 100, clientY: 200 }, { clientX: 100 + gap, clientY: 200 }] });
  editEvent(h.shield, 'touchstart', two(100));
  editEvent(h.shield, 'touchmove', two(106));
  editEvent(h.shield, 'touchend', { touches: [], changedTouches: [{}] });
  assert.equal(h.term.options.fontSize, 13, 'fingers never land perfectly still');
  assert.equal(h.sent.length, 2, 'the tap claims the size');
  editEvent(h.shield, 'touchstart', two(100));
  editEvent(h.shield, 'touchmove', two(140));
  assert.equal(h.term.options.fontSize, 18);
  assert.equal(h.kept['vibetop:term-font'], '18');
  assert.equal(fits, 1, 'the grid follows at once');
  h.advance(100);
  editEvent(h.shield, 'touchmove', two(900));
  assert.equal(h.term.options.fontSize, 24, 'within limits');
  editEvent(h.shield, 'touchend', { touches: [{}], changedTouches: [{}] });
  editEvent(h.shield, 'touchend', { touches: [], changedTouches: [{}] });
  assert.equal(h.sent.length, 2, 'a pinch is not a tap');
  const tap = () => {
    editEvent(h.shield, 'touchstart', two(100)); h.advance(60);
    editEvent(h.shield, 'touchend', { touches: [], changedTouches: [{}] });
  };
  tap(); h.advance(1000); tap();
  assert.equal(h.term.options.fontSize, 24, 'two slow taps are two taps');
  h.advance(1000); tap(); h.advance(150); tap();
  assert.equal(h.term.options.fontSize, 13, 'a double tap resets');
  assert.equal(h.kept['vibetop:term-font'], '13');
  const page = fs.readFileSync(path.join(__dirname, 'terminal-page.src.html'), 'utf8');
  assert.match(page, /fontSize: textSize\(\)/);
  assert.match(page, /getItem\('vibetop:term-font'\)/, 'the page opens with it');
});

test('on a computer Ctrl + wheel changes the text size and Ctrl+0 resets it', () => {
  const h = interactionHarness();
  h.document.body = { appendChild() {} };
  h.document.createElement = () => ({ style: {}, remove() {} });
  Object.assign(h.term, { options: { fontSize: 13 }, fit() {} });
  let kept = 0;
  const ev = (type, props) => {
    kept = 0;
    h.emit(type, { deltaMode: 0, preventDefault() { kept++; }, stopImmediatePropagation() {}, ...props });
    return h.term.options.fontSize;
  };
  assert.equal(ev('wheel', { deltaY: -120 }), 13, 'a plain wheel scrolls');
  assert.equal(kept, 0);
  assert.equal(ev('wheel', { deltaY: -120, ctrlKey: true }), 14);
  assert.equal(kept, 1, 'and the page is not zoomed');
  assert.equal(ev('wheel', { deltaY: -3, deltaMode: 1, ctrlKey: true }), 15, 'Firefox counts lines');
  assert.equal(h.kept['vibetop:term-font'], '15');
  for (let i = 0; i < 3; i++) assert.equal(ev('wheel', { deltaY: 3, ctrlKey: true }), 15);
  assert.equal(ev('wheel', { deltaY: 3, ctrlKey: true }), 14, 'a trackpad pinch adds up');
  for (let i = 0; i < 30; i++) ev('wheel', { deltaY: 120, metaKey: true });
  assert.equal(h.term.options.fontSize, 8);
  assert.equal(ev('keydown', { key: '0', ctrlKey: true }), 13);
  assert.equal(kept, 1);
  ev('keydown', { key: '0', ctrlKey: true });
  assert.equal(kept, 0, "at the usual size it is the browser's key");
});

test('a tap raises the keyboard from inside the touch handler', () => {
  const h = interactionHarness(true);
  gesture(h, 50);
  assert.equal(h.document.activeElement, h.overlay);
});

test('deleting an IME draft preserves composition and does not send Backspace to the PTY', () => {
  const { overlay, input, flush } = interactionHarness(true);
  const emptyValue = overlay.value;
  editEvent(overlay, 'compositionstart');
  overlay.value = '';
  editEvent(overlay, 'input', { inputType: 'deleteContentBackward' });
  assert.equal(overlay.value, '', 'do not rewrite the textarea while the IME owns it');
  assert.deepEqual(input, []);
  overlay.value = emptyValue + '手机';
  editEvent(overlay, 'compositionend');
  flush(40);
  assert.equal(input.join(''), '手机');
});

test('click and typing reclaim desktop geometry without inserting terminal input', () => {
  const h = interactionHarness(); h.emit('pointerdown', { clientX: 0 });
  assert.deepEqual(h.sent, ['1{"columns":256,"rows":69}', '1{"columns":257,"rows":69}']);
  h.emit('keydown', { key: 'a' });
  assert.equal(h.sent.length, 2, 'continuous interaction is throttled');
  h.advance(1001); h.emit('keydown', { key: 'b' });
  assert.equal(h.sent.length, 4);
  assert.ok(h.sent.every(s => s.startsWith('1')), 'ownership sends only ttyd resize frames, never PTY input');
});

test('hidden desktop and deliberate history navigation do not claim ownership', () => {
  const h = interactionHarness();
  h.document.hidden = true; h.emit('pointerdown', { clientX: 0 });
  h.document.hidden = false; h.emit('keydown', { key: 'PageUp' });
  assert.equal(h.sent.length, 0);
});

for (const key of ['PageUp', 'PageDown']) {
  test(key + ' reaches the application instead of scrolling the browser', () => {
    const h = interactionHarness(); h.term.buffer.active.type = 'alternate';
    let prevented = false, stopped = false;
    h.emit('keydown', { key, preventDefault() { prevented = true; },
      stopImmediatePropagation() { stopped = true; } });
    assert.deepEqual(h.input, [key === 'PageUp' ? '\x1b[5~' : '\x1b[6~']);
    assert.ok(prevented && stopped, 'prevent browser scroll and duplicate xterm input');
    assert.equal(h.sent.length, 0, 'history navigation does not resize the session');
  });
}
test('normal scrollback and modified page keys keep native behavior', () => {
  const h = interactionHarness();
  h.emit('keydown', { key: 'PageUp' });
  h.term.buffer.active.type = 'alternate';
  h.emit('keydown', { key: 'PageUp', shiftKey: true });
  assert.deepEqual(h.input, []);
});

test('terminal geometry diagnostics never read the live rendering canvas', () => {
  const h = interactionHarness();
  let contextReads = 0;
  const canvas = { width: 1799, height: 1035,
    getContext() { contextReads++; return { getImageData() {
      return { data: new Uint8ClampedArray([0, 0, 0, 255]) };
    } }; } };
  h.term.buffer.active.getLine = () => ({ translateToString: () => 'visible output' });
  h.term.element.getBoundingClientRect = () => ({ width: 1800, height: 1040 });
  h.term.element.querySelector = selector => selector === '.xterm-text-layer' ? canvas : null;
  const snapshot = h.geometry();
  assert.equal(snapshot.canvasWidth, 1799);
  assert.equal(snapshot.canvasHeight, 1035);
  assert.equal(snapshot.visibleLines, h.term.rows);
  assert.equal(contextReads, 0, 'pixel readback can change Chrome canvas acceleration');
});

function readerHarness(source = SRC, saved = new Map()) {
  let now = 5000;
  const listeners = {}, scrolls = [], parsed = [], frames = [], timers = [], markers = [], erasers = [];
  let snapshotVisible = false;
  const screen = {querySelectorAll: () => [], appendChild() {snapshotVisible = true;},
    cloneNode() { return {style: {}, setAttribute() {}, querySelectorAll: () => [], remove() {snapshotVisible = false;}}; }};
  const lines = Array.from({length: 500}, (_, i) => 'history passage ' + i);
  const buffer = {type: 'normal', baseY: 470, viewportY: 470, cursorY: 29,
    getLine(i) { return lines[i] == null ? null : {translateToString() { return lines[i]; }}; }};
  const term = {rows:30, cols:54, element: {clientWidth:400, querySelector: () => screen}, parser: {registerCsiHandler(_, fn) {erasers.push(fn);}}, refresh() {}, buffer: {active:buffer},
    onScroll(fn) { scrolls.push(fn); }, onWriteParsed(fn) { parsed.push(fn); },
    scrollToLine(row) { buffer.viewportY = Math.min(buffer.baseY, row); scrolls.forEach(fn => fn()); },
    scrollToBottom() { this.scrollToLine(buffer.baseY); },
    registerMarker(offset) { const marker = {line:buffer.baseY + buffer.cursorY + offset, isDisposed:false, dispose() { this.isDisposed = true; }}; markers.push(marker); return marker; }};
  class Socket {
    constructor() { this.events = {}; }
    addEventListener(k, fn) { (this.events[k] ||= []).push(fn); }
    removeEventListener() {}
    emit(k) { (this.events[k] || []).forEach(fn => fn()); }
  }
  const window = {term, WebSocket:Socket, location:{pathname:'/t2/'}, matchMedia:() => ({matches:false}),
    addEventListener(k, fn) { (listeners[k] ||= []).push(fn); }};
  const document = {hidden:false, querySelector:() => null,
    addEventListener(k, fn) { (listeners[k] ||= []).push(fn); }};
  const prefix = source.slice(0, source.indexOf('  // Re-claim the shared PTY')) + '\n})();';
  vm.runInNewContext(prefix, {window, document, getComputedStyle: () => ({backgroundColor:'#222'}), Date:{now:() => now},
    sessionStorage:{getItem:k => saved.get(k), setItem:(k,v) => saved.set(k,v), removeItem:k => saved.delete(k)},
    setTimeout(fn, delay) { const t = {fn, delay, at:now+delay, cancelled:false}; timers.push(t); return t; }, clearTimeout(t) { if(t) t.cancelled=true; },
    setInterval() { return 1; }, clearInterval() {}, requestAnimationFrame(fn) { frames.push(fn); }});
  return {buffer, term, lines, saved, window, markers, document,
    snapshotVisible: () => snapshotVisible,
    erase(replacement) { erasers.forEach(fn => fn([3])); markers.forEach(m => m.dispose());
      lines.splice(0, lines.length, ...replacement); buffer.baseY = Math.max(0, lines.length-term.rows);
      term.scrollToLine(0); parsed.forEach(fn => fn()); },
    emit(k, extra={}) { (listeners[k] || []).forEach(fn => fn({type:k,...extra})); },
    scroll(row) { term.scrollToLine(row); },
    output() { parsed.forEach(fn => fn()); },
    settle() { for (const t of timers.splice(0)) { if (!t.cancelled) { if(t.at<=now) t.fn(); else timers.push(t); } } for(let i=0; frames.length && i<30; i++) frames.shift()(); },
    advance(ms) { now+=ms; }};
}

test('history reading stays at its passage when output resets the viewport to older content', () => {
  const h=readerHarness(); h.emit('wheel'); h.scroll(100); h.settle(); h.advance(1000);
  h.scroll(0); h.output(); h.settle(); assert.equal(h.buffer.viewportY,100);
});

test('ordinary typing leaves history and returns to the active input line', () => {
  const h=readerHarness(); h.emit('wheel'); h.scroll(100); h.settle(); h.advance(1000);
  h.emit('keydown',{key:'a'}); assert.equal(h.buffer.viewportY,h.buffer.baseY);
  assert.equal(h.window.__vibetopTerminalReading().anchored,false);
  h.scroll(0); h.output(); h.settle();
  assert.equal(h.buffer.viewportY,h.buffer.baseY);
});

test('same-frame reconnect opens latest even when previously reading history', () => {
  const h=readerHarness(); h.emit('wheel'); h.scroll(100); h.settle();
  const ws=new h.window.WebSocket('ws://test/t2/ws'); ws.emit('open');
  assert.equal(h.buffer.viewportY,h.buffer.baseY);
  h.lines.splice(0,20); h.buffer.baseY-=20; h.buffer.viewportY=0;
  ws.emit('message'); h.output(); h.settle();
  assert.equal(h.buffer.viewportY,h.buffer.baseY);
});

test('frame reload discards an older saved location and opens latest', () => {
  const saved=new Map([['vt-terminal-reader:/t2/', JSON.stringify({distance:370,cols:54,samples:[{offset:0,text:'history passage 100'}]})]]);
  const h=readerHarness(SRC,saved); h.window.__vibetopShowLatest(1);
  assert.equal(saved.size,0);
  h.buffer.viewportY=0;
  const ws=new h.window.WebSocket('ws://test/t2/ws'); ws.emit('open'); ws.emit('message');
  h.output(); h.settle(); assert.equal(h.buffer.viewportY,470);
  h.window.__vibetopShowLatest(1); assert.equal(h.buffer.viewportY,470);
});

test('manual history navigation after reconnect immediately cancels latest following', () => {
  const h=readerHarness(); const ws=new h.window.WebSocket('ws://test/t2/ws'); ws.emit('open');
  h.emit('wheel'); h.scroll(80); h.settle();
  h.buffer.viewportY=0; ws.emit('message'); h.output(); h.settle();
  assert.equal(h.buffer.viewportY,80);
});

test('new navigation replaces the live history anchor and returning to bottom clears it', () => {
  const h=readerHarness(); h.emit('wheel'); h.scroll(100); h.settle();
  h.emit('wheel'); h.scroll(70); h.settle(); h.advance(1000);
  h.scroll(0); h.output(); h.settle(); assert.equal(h.buffer.viewportY,70);
  h.emit('wheel'); h.scroll(470); h.settle(); assert.equal(h.saved.size,0);
});


test('live output returns latest after a redraw beyond the reconnect settle period', () => {
  const h=readerHarness(); h.window.__vibetopShowLatest(1); h.advance(15000);
  h.buffer.viewportY=0; h.output(); h.settle();
  assert.equal(h.buffer.viewportY,h.buffer.baseY);
});

test('a queued live-follow callback yields to history navigation before it runs', () => {
  const h=readerHarness(); h.output();
  h.emit('wheel'); h.scroll(100); h.settle();
  assert.equal(h.buffer.viewportY,100);
  h.buffer.viewportY=0; h.output(); h.settle();
  assert.equal(h.buffer.viewportY,100);
});


test('split redraw waits for the actual passage rather than an earlier repeated heading', () => {
  const h = readerHarness();
  for (const row of [80, 380]) h.lines.splice(row, 3, 'assistant', 'Response', '----------------');
  h.emit('wheel'); h.scroll(380); h.settle();
  const complete = h.lines.slice();
  h.markers.forEach(m => m.dispose());
  h.lines.splice(200); h.buffer.baseY = 170; h.buffer.viewportY = 0;
  h.output(); h.settle();
  assert.equal(h.buffer.viewportY, 0, 'do not lock onto the earlier repeated heading');
  h.lines.splice(0, h.lines.length, ...complete); h.buffer.baseY = 470;
  h.output(); h.settle();
  assert.equal(h.buffer.viewportY, 380, 'recover the original passage once it arrives');
});

test('a marker surviving an in-place rewrite must still match the saved passage', () => {
  const h = readerHarness(); h.emit('wheel'); h.scroll(100); h.settle();
  const passage = h.lines.slice(100, 130);
  h.lines.splice(100, 30, ...Array(30).fill('rewritten content'));
  h.lines.splice(200, 30, ...passage);
  h.buffer.viewportY = 0; h.output(); h.settle();
  assert.equal(h.buffer.viewportY, 200, 'a valid row number is not proof of matching content');
});


test('missing passage at redraw timeout preserves distance instead of exposing oldest content', () => {
  const h = readerHarness(); h.emit('wheel'); h.scroll(442); h.settle();
  h.erase(Array.from({length: 500}, (_, i) => 'replacement passage ' + i)); h.settle();
  assert.equal(h.buffer.viewportY, 0);
  assert.equal(h.snapshotVisible(), true);
  h.advance(2100); h.settle();
  assert.equal(h.buffer.viewportY, 442, 'retain the 28-line distance from the new bottom');
  assert.equal(h.snapshotVisible(), false, 'uncover only after the fallback render');
  assert.equal(h.window.__vibetopTerminalReading().marker_row, 442);
  h.buffer.viewportY = 0; h.output(); h.settle();
  assert.equal(h.buffer.viewportY, 442, 'subsequent writes use the new passage anchor');
});

test('background redraw with a missing passage recovers on foreground before new output', () => {
  const h = readerHarness(); h.emit('wheel'); h.scroll(442); h.settle();
  h.document.hidden = true;
  h.erase(Array.from({length: 460}, (_, i) => 'replacement passage ' + i)); h.settle();
  h.advance(2100); h.settle();
  assert.equal(h.buffer.viewportY, 0);
  h.document.hidden = false; h.emit('visibilitychange'); h.settle();
  assert.equal(h.buffer.viewportY, 402, 'retain 28-line distance from the shorter replacement buffer');
});

test('history navigation cancels a pending missing-passage fallback', () => {
  const h = readerHarness(); h.emit('wheel'); h.scroll(442); h.settle();
  h.erase(Array.from({length: 500}, (_, i) => 'replacement passage ' + i)); h.settle();
  h.emit('wheel'); h.scroll(80); h.settle();
  h.advance(2100); h.settle();
  assert.equal(h.buffer.viewportY, 80);
  assert.equal(h.snapshotVisible(), false);
});


test('copy shortcuts and history keys keep the current reading position', () => {
  const h = readerHarness(); h.emit('wheel'); h.scroll(100); h.settle();
  h.emit('keydown', {key:'c', metaKey:true});
  h.emit('keydown', {key:'c', ctrlKey:true, shiftKey:true});
  h.emit('keydown', {key:'PageUp'}); h.settle();
  assert.equal(h.buffer.viewportY,100);
});

test('native committed text or paste returns to latest without synthesizing input', () => {
  const h = readerHarness(); const target = {};
  h.term.element.contains = node => node === target;
  for (const type of ['input','compositionend','paste']) {
    h.emit('wheel'); h.scroll(100); h.settle();
    h.emit(type, {target}); h.settle();
    assert.equal(h.buffer.viewportY,h.buffer.baseY);
  }
});


test('phone typing follows the live line without repeated resize nudges', () => {
  const h = interactionHarness(true);
  h.emit('pointerdown');
  assert.equal(h.sent.length, 2, 'tapping the terminal claims its geometry');
  h.term.buffer.active.baseY = 100; h.term.buffer.active.viewportY = 20;
  for (let i = 0; i < 100; i++) {
    h.advance(100); h.emit('input'); h.emit('keydown', { key: 'a' });
  }
  assert.equal(h.sent.length, 2, 'ten seconds of typing must not force a TUI redraw');
  assert.equal(h.term.buffer.active.viewportY, 100, 'typing still returns to the live input line');
  h.advance(1001); h.emit('pointerdown');
  assert.equal(h.sent.length, 4, 'another terminal tap can reclaim after another device');
});

// ---- The fit invariant --------------------------------------------------
// ttyd only re-fits from a window 'resize' listener that exists while its
// socket is open, so a frame resized during a connection gap kept a stale
// grid: rows cut off below the frame, or a blank band underneath. fitNow()
// owns the fit instead. Extract it and run it against a fake xterm.
function loadFitNow(env) {
  const m = SRC.match(/var lastFitLog = 0;\s*(function fitNow\(reason\) \{[\s\S]*?\n  \})\n  var _fitT/);
  assert.ok(m, "could not find fitNow in terminal-kbd.js");
  const ctx = Object.assign({
    document: { hidden: false },
    location: { pathname: "/t1/" },
    navigator: { userAgent: "test" },
    lastFitLog: 0,
    ttydWS: null,
    armed: 0,
    posts: [],
    atLatest: () => true,
    traceScroll: () => {},
    Date, Math, JSON,
  }, env);
  ctx.armLatest = () => { ctx.armed++; };
  ctx.fetch = (url, opts) => { ctx.posts.push(JSON.parse(opts.body)); return { catch() {} }; };
  vm.runInNewContext(m[1] + "; this.fitNow = fitNow;", ctx);
  return ctx;
}
function fakeTerm(grid, proposed, box) {
  const t = {
    cols: grid[0], rows: grid[1], fits: 0,
    element: { clientWidth: box[0], clientHeight: box[1], getBoundingClientRect: () => ({ height: box[1] }) },
    fit() { t.fits++; t.cols = proposed[0]; t.rows = proposed[1]; },
  };
  return t;
}

test("fitNow corrects a stale grid with the socket closed, and reports it", () => {
  const term = fakeTerm([54, 44], [54, 38], [440, 659]);
  const ctx = loadFitNow({ window: { term }, ttydWS: { readyState: 3 } });
  assert.equal(ctx.fitNow("watchdog"), true);
  assert.deepEqual([term.cols, term.rows], [54, 38]);
  assert.equal(ctx.armed, 1, "a viewport that was following stays at the latest line");
  const g = ctx.posts[0].guard[0];
  assert.equal(g.k, "terminal-fit");
  assert.equal(g.reason, "watchdog");
  assert.deepEqual(Array.from(g.from), [54, 44]);
  assert.deepEqual(Array.from(g.to), [54, 38]);
  assert.equal(g.socket, 3);
});

test("fitNow is a silent no-op when the grid already fits", () => {
  const term = fakeTerm([54, 38], [54, 38], [440, 659]);
  const ctx = loadFitNow({ window: { term } });
  assert.equal(ctx.fitNow("observer"), false);
  assert.equal(ctx.armed, 0);
  assert.equal(ctx.posts.length, 0);
});

test("fitNow never fits a hidden terminal", () => {
  // A background tab is display:none (zero box); fitting it would reshape the
  // shared PTY for a terminal nobody is looking at.
  const hiddenTab = fakeTerm([54, 44], [2, 1], [0, 0]);
  assert.equal(loadFitNow({ window: { term: hiddenTab } }).fitNow("observer"), false);
  assert.equal(hiddenTab.fits, 0);
  const hiddenPage = fakeTerm([54, 44], [54, 38], [440, 659]);
  assert.equal(loadFitNow({ window: { term: hiddenPage }, document: { hidden: true } }).fitNow("visible"), false);
  assert.equal(hiddenPage.fits, 0);
});

test("fitNow does not pull a reader out of scrollback", () => {
  const term = fakeTerm([54, 44], [54, 38], [440, 659]);
  const ctx = loadFitNow({ window: { term }, atLatest: () => false });
  assert.equal(ctx.fitNow("resize"), true);
  assert.equal(ctx.armed, 0);
});

test("the fit runs from every signal, not only ttyd's resize listener", () => {
  // Socket open: before ttyd's handshake reads cols/rows.
  assert.match(SRC, /addEventListener\('open', function \(\) \{[\s\S]{0,700}?fitNow\('connect'\)/);
  // End of replay: before the touch claim sends this grid to the shared PTY.
  const replay = SRC.indexOf("fitNow('replay')"), claim = SRC.indexOf("try { claimSize(); } catch (_) {}");
  assert.ok(replay > 0 && claim > replay, "fit must precede the post-replay claim");
  // reFit must not rely on the dispatched event alone.
  assert.match(SRC, /fitNow\('refit'\);\s*window\.dispatchEvent\(new Event\('resize'\)\)/);
  // Container observer on every device, plus the watchdog.
  assert.match(SRC, /new ResizeObserver\(function \(\) \{ fitSoon\('observer'\); \}\)/);
  assert.match(SRC, /setInterval\(function \(\) \{ fitNow\('watchdog'\); \}, 2000\)/);
  // All of it sits above the desktop early return, so touch gets it too.
  assert.ok(SRC.indexOf("fitNow('watchdog')") < SRC.indexOf("window.addEventListener('dblclick', claimSize)"));
});

// ---- IME draft preview ---------------------------------------------------
// The overlay is transparent and nothing reaches the PTY mid-composition, so
// the pinyin being typed must be drawn somewhere or it is visible nowhere.
test("the IME draft is shown while composing and is display-only", () => {
  assert.match(SRC, /addEventListener\('compositionupdate', function \(e\) \{ showPreedit\(e && e\.data\); \}\)/);
  assert.match(SRC, /addEventListener\('compositionend', function \(\) \{[^}]*hidePreedit\(\);[^}]*fwd\.compositionEnd\(overlayText\(\)\)/);
  assert.match(SRC, /function resetBaseline\(\) \{[^}]*hidePreedit\(\); \}/);
  const m = SRC.match(/function showPreedit\(text\) \{[\s\S]*?\n    \}\n/);
  assert.ok(m, "showPreedit not found");
  assert.doesNotMatch(m[0], /ov\.value|sendRaw|fwd\./, "the preview must never touch input state or the PTY");
});

// Holding the space bar: iOS moves the caret of the focused field and tells nobody.
function spaceHarness(ua = 'iPhone') {
  const h = interactionHarness(true, { userAgent: ua }), o = h.overlay;
  Object.assign(h.term, { rows: 40, cols: 54 });
  h.term.element.querySelector = () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 434, height: 680 }) });
  o.clientWidth = 440; o.clientHeight = 696; o.selectionStart = o.selectionEnd = 1;
  o.setSelectionRange = (a, b) => { o.selectionStart = a; o.selectionEnd = b; };
  editEvent(o, 'focus'); h.document.activeElement = o; h.advance(1000);
  h.caret = (at) => { o.selectionStart = o.selectionEnd = at; h.emit('doc:selectionchange'); };
  h.settle = () => { const t = h.later.filter((x) => x.ms === 700).at(-1); t.fn(); };
  return h;
}

test('a held space bar moves the cursor by what the caret passes, then all is as before', () => {
  const h = spaceHarness(), o = h.overlay, before = o.value;
  h.caret(0);                                        // the jump to the start: the gesture began
  assert.equal(h.shield.style.pointerEvents, 'none');
  const mid = o.selectionStart;
  const row = o.value.indexOf('\n') + 1, col = mid % row;
  assert.ok(col > 20 && row - col > 20, 'room both ways');
  assert.ok(o.value.length > 10 * row, 'and above and below');
  h.caret(mid + row); h.caret(0); h.caret(o.value.length); h.caret(mid);    // a finger drifting up and down
  assert.deepEqual(h.input, [], 'nothing is sent for the preparation');
  h.caret(mid - 1); h.caret(mid - 4); h.caret(mid - 2);
  assert.equal(h.input.join(''), '\x02\x02\x02\x02\x06\x06');
  h.settle();
  assert.equal(o.value, before);
  assert.equal(h.shield.style.pointerEvents, '');
  assert.equal(o.style.letterSpacing, '');
});

test('a quick slide, which iOS turns into a selection, moves the cursor just the same', () => {
  const h = spaceHarness(), o = h.overlay;
  const range = (a, b) => { o.selectionStart = a; o.selectionEnd = b; h.emit('doc:selectionchange'); };
  h.caret(0); const mid = o.selectionStart;
  range(mid - 1, mid); range(mid - 4, mid); range(mid - 6, mid); range(mid - 5, mid);
  assert.equal(h.input.join(''), '\x02'.repeat(6) + '\x06');
  range(mid, mid + 1); range(mid, mid + 3);
  assert.equal(h.input.join(''), '\x02'.repeat(6) + '\x06'.repeat(9));
});

test('after a rest in mid-gesture the cursor goes on from where it is, without a leap', () => {
  const h = spaceHarness(); h.caret(0);
  const mid = h.overlay.selectionStart;
  h.caret(mid - 1); h.caret(mid - 2); h.settle();
  h.caret(0);                                        // the finger, still down, moves again
  h.caret(mid - 18); h.caret(mid - 19);
  assert.equal(h.input.join(''), '\x02\x02\x02');
});

test('typing, deleting and pinyin right after it send only what was typed', () => {
  let h = spaceHarness(), o = h.overlay;
  h.caret(0); let mid = o.selectionStart; h.caret(mid - 1);
  o.value = o.value.slice(0, mid - 1) + 'x' + o.value.slice(mid - 1);
  editEvent(o, 'input', { inputType: 'insertText' });
  assert.equal(h.input.join(''), '\x02x');
  o.value += 'y'; editEvent(o, 'input', { inputType: 'insertText' });
  assert.equal(h.input.join(''), '\x02xy', 'and the next one follows as ever');

  h = spaceHarness(); o = h.overlay; h.caret(0);
  o.value = o.value.slice(1); editEvent(o, 'input', { inputType: 'deleteContentBackward' });
  assert.equal(h.input.join(''), '\x7f');

  h = spaceHarness(); o = h.overlay; h.caret(0);
  editEvent(o, 'compositionstart'); const drafting = o.value + 'ni';
  o.value = drafting; editEvent(o, 'input', { inputType: 'insertCompositionText', isComposing: true });
  h.settle();
  assert.equal(o.value, drafting, 'the field is left alone under a draft');
  o.value = drafting.slice(0, -2) + '你'; editEvent(o, 'compositionend'); h.flush(40);
  assert.equal(h.input.join(''), '你');
});

test('a held space bar never leaves the caret before the placeholder, where typing is dead', () => {
  const h = spaceHarness('Android'), o = h.overlay, back = () => h.later.filter((x) => x.ms === 150).at(-1).fn();
  h.caret(0); back();
  assert.equal(o.selectionStart, 1);
  h.caret(0); back();                                // the finger moved on: again
  assert.equal(o.selectionStart, 1);
  editEvent(o, 'compositionstart'); o.value += 'ni'; h.caret(0); back();
  assert.equal(o.selectionStart, 0, 'a pinyin draft is left to iOS');
});

test('the input caret stays below what the keyboard lift has pushed out of sight', () => {
  const h = spaceHarness('Android'), o = h.overlay;
  h.term.element.getBoundingClientRect = () => ({ height: 680 });      // 40 rows of 17
  h.term.buffer = { active: { baseY: 0, viewportY: 0, cursorY: 0, getLine: () => null } };
  h.window.__termParkCaret(300);
  assert.equal(o.style.paddingTop, '309px', 'the cursor is on the first line, unseen');
  h.term.buffer.active.cursorY = 30; h.window.__termParkCaret(301);
  assert.equal(o.style.paddingTop, '510px', 'a cursor in sight is followed as ever');
  h.term.buffer.active.cursorY = 0; h.window.__termParkCaret(0);
  assert.equal(o.style.paddingTop, '510px', 'not before the text is back down');
  h.later.filter((x) => x.ms === 250).at(-1).fn();
  assert.equal(o.style.paddingTop, '0px');
});

test('elsewhere than on iOS the field is exactly what it was', () => {
  const h = spaceHarness('Android'), v = h.overlay.value;
  h.caret(0);
  assert.equal(h.overlay.value, v); assert.deepEqual(h.input, []);
  assert.equal(h.overlay.style.paddingLeft, '6px');
});
