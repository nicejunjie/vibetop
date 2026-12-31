'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMessageShim } = require('./message-shim.js');

// The two currencies this file moves between, spelled out so a test says which one it expects:
// the page believes it lives at the site's origin, the browser is about to compare against the
// realm one.
const REALM = 'https://bl-u1000-3f.vt-proxy.example';
const SITE = 'https://codemirror.net';

/**
 * A window with the four shapes the shim wraps, each backed by a plain store, and the three
 * hooks the bridge would define — installed by the tests that need them, absent otherwise,
 * because "the bundle is the only thing that has loaded" is a state a page can be in.
 */
function fakeWindow() {
  const calls = [];
  const globals = {
    calls,
    Window: function FakeWindow() {},
    MessageEvent: function FakeMessageEvent(origin) { this.originValue = origin; },
    EventTarget: function FakeEventTarget() {},
    HTMLIFrameElement: function FakeIFrame() {},
  };
  Object.defineProperty(globals.Window.prototype, 'postMessage', {
    configurable: true, enumerable: true, writable: true,
    value: function (message, targetOrigin, transfer) {
      calls.push({ via: 'postMessage', target: this, message, targetOrigin, count: arguments.length });
      return 'native-answer';
    },
  });
  Object.defineProperty(globals.Window.prototype, 'onmessage', {
    configurable: true, enumerable: true,
    get() { return this.stored === undefined ? null : this.stored; },
    set(value) { this.stored = value; },
  });
  Object.defineProperty(globals.MessageEvent.prototype, 'origin', {
    configurable: true, enumerable: true,
    get() { return this.originValue; },
  });
  for (const name of ['addEventListener', 'removeEventListener'])
    Object.defineProperty(globals.EventTarget.prototype, name, {
      configurable: true, enumerable: true, writable: true,
      value: function (type, listener, options) {
        const capture = options === true || (!!options && options.capture === true);
        calls.push({ via: name, target: this, type, listener, capture });
        this.registered = this.registered || new Map();
        const key = type + (capture ? '!' : '');
        if (name === 'addEventListener') this.registered.set(key, listener);
        else this.registered.delete(key);
      },
    });
  // A frame is a window someone put behind an accessor; `this.frame` is how a test places it.
  // The accessor is where the shim meets a frame the door never served, so the fixture has the
  // pair a browser has.
  Object.defineProperty(globals.HTMLIFrameElement.prototype, 'contentWindow', {
    configurable: true, enumerable: true,
    get() { return this.frame || null; },
  });
  Object.defineProperty(globals.HTMLIFrameElement.prototype, 'contentDocument', {
    configurable: true, enumerable: true,
    get() { return this.frame ? { defaultView: this.frame } : null; },
  });
  // A window really is both: `Window.prototype` inherits from `EventTarget.prototype`, so the
  // same object answers `postMessage` and `addEventListener` — and so a patch on either
  // prototype reaches the one object the page holds.
  Object.setPrototypeOf(globals.Window.prototype, globals.EventTarget.prototype);
  globals.window = Object.create(globals.Window.prototype);
  globals.other = Object.create(globals.EventTarget.prototype);
  // The windows a page reaches through. A test places one by setting the backing slot
  // (`window.__parent = someWindow`); browsers keep these as accessor pairs, which is the
  // shape the stand-in seam looks for.
  for (const [name, slot] of [['parent', '__parent'], ['top', '__top'], ['opener', '__opener']])
    Object.defineProperty(globals.Window.prototype, name, {
      configurable: true, enumerable: true,
      get() { return this[slot] || null; },
    });
  return globals;
}

/**
 * The WebKit shape: `postMessage` and `onmessage` live on the window object itself. That is
 * also where the cross-origin trampoline bypasses them — see the shim's "THE WAY OUT ON
 * WEBKIT" — so it is the fixture the stand-in tests start from.
 *
 * The hand-out accessors move too, as measured on a real WebKit realm (2026-12-30):
 * `parent`/`opener` are own `[Replaceable]` accessors — configurable **with a setter** — and
 * `top` is an own accessor that is not configurable at all. A fixture with getter-only
 * prototype accessors for these hid the bug where the stand-in seam refused any accessor
 * that carried a setter, which is every `parent` on the engine the seam exists for.
 */
function webkitShape() {
  const globals = fakeWindow();
  for (const name of ['postMessage', 'onmessage']) {
    const found = Object.getOwnPropertyDescriptor(globals.Window.prototype, name);
    delete globals.Window.prototype[name];
    Object.defineProperty(globals.window, name, Object.assign({ configurable: true }, found));
  }
  for (const [name, slot] of [['parent', '__parent'], ['opener', '__opener']])
    Object.defineProperty(globals.window, name, {
      configurable: true, enumerable: true,
      get() { return this[slot] || null; },
      // The `[Replaceable]` setter the spec gives these: the assignment replaces the whole
      // accessor with a data property, which is what a patched getter must let still happen.
      set(value) { Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value }); },
    });
  Object.defineProperty(globals.window, 'top', {
    configurable: false, enumerable: true,
    get() { return this.__top || null; },
  });
  return globals;
}

const installed = (options = {}) => {
  const globals = fakeWindow();
  const shim = createMessageShim({ globals });
  const report = shim.patch(globals);
  return Object.assign({ globals, shim, window: globals.window }, report);
};

/** What the bridge would answer: realm host in, site origin out. */
const toSite = physical => (physical === REALM ? SITE : physical);

test('a page posts with the site origin and the bridge decides where that is', () => {
  const { globals, window } = installed();
  globals.vibetopPostMessage = (target, args, targetOrigin) => {
    assert.equal(target, window, 'the recipient is the Window the page called postMessage on');
    assert.equal(args[0], 'the program');
    assert.equal(targetOrigin, SITE, 'what the page wrote, before anyone converted it');
    return 'answered by the bridge';
  };
  assert.equal(window.postMessage('the program', SITE), 'answered by the bridge');
  assert.deepEqual(globals.calls, [], 'and exactly one send, the bridge\'s own');
});

test('a window with no bridge behind it behaves as it did before this file existed', () => {
  const { globals, window } = installed();
  assert.equal(window.postMessage('m', SITE, [1, 2]), 'native-answer');
  assert.deepEqual(globals.calls, [{ via: 'postMessage', target: window, message: 'm', targetOrigin: SITE, count: 3 }]);
});

test('the browser\'s own guards are kept, not reimplemented', () => {
  const { globals, window } = installed();
  globals.vibetopPostMessage = () => 'answered';
  assert.throws(() => new globals.Window.prototype.postMessage('m', SITE), TypeError,
    'postMessage is not a constructor, and a page that tries it gets a TypeError');
  window.postMessage();
  assert.deepEqual(globals.calls, [{ via: 'postMessage', target: window, message: undefined, targetOrigin: undefined, count: 0 }],
    'with no argument at all the browser says so, rather than the bridge inventing a destination');
});

test('event.origin answers the sender\'s site origin', () => {
  const { globals } = installed();
  const event = new globals.MessageEvent(REALM);
  assert.equal(event.origin, REALM, 'no bridge yet: what the browser says');
  globals.vibetopMessageOrigin = toSite;
  assert.equal(event.origin, SITE, 'and once it is there, what the page compares against its own location');
  assert.equal(new globals.MessageEvent('null').origin, 'null', 'an opaque sender is not one of ours');
});

test('a message listener on the window is gated, and a held one waits for the lookup', () => {
  const { globals, window } = installed();
  const seen = [];
  const listener = function (event) { seen.push(event.type + ':' + (this === window ? 'window' : 'elsewhere')); };
  window.addEventListener('message', listener);
  const registered = globals.calls.find(call => call.via === 'addEventListener');
  assert.equal(typeof registered.listener, 'function');
  assert.notEqual(registered.listener, listener, 'the browser was handed a wrapper, not the page\'s function');
  const wrapper = window.registered.get('message');

  const held = [];
  globals.vibetopMessageGate = (event, listener, sandbox) => { held.push({ event, listener, sandbox }); return true; };
  wrapper.call(window, { type: 'message' });
  assert.deepEqual(seen, [], 'held means the page\'s listener does not run yet');
  assert.equal(held.length, 1);
  assert.equal(typeof held[0].sandbox._onWindowMessage, 'function', 'the gate is given a way to deliver it later');

  held[0].sandbox._onWindowMessage({ type: 'message' }, held[0].listener);
  assert.deepEqual(seen, ['message:window'], 'and delivery is the listener, on the window, as dispatch would have done it');
});

test('a gate that lets a message through delivers it in the same tick', () => {
  const { globals, window } = installed();
  const seen = [];
  globals.vibetopMessageGate = () => false;
  window.addEventListener('message', function (event) { seen.push(event.data); });
  window.registered.get('message').call(window, { type: 'message', data: 'go' });
  assert.deepEqual(seen, ['go']);
});

test('registering the same listener twice registers it once, and removing it finds the wrapper', () => {
  const { globals, window } = installed();
  const listener = () => {};
  window.addEventListener('message', listener);
  window.addEventListener('message', listener);
  const added = globals.calls.filter(call => call.via === 'addEventListener');
  assert.equal(added[0].listener, added[1].listener, 'the browser dedupes by identity, so the wrapper has to be stable');
  window.removeEventListener('message', listener);
  const removed = globals.calls.find(call => call.via === 'removeEventListener');
  assert.equal(removed.listener, added[0].listener, 'the page passed its own function; the shim took off what it put on');
});

test('capture and bubble are different registrations, as the browser treats them', () => {
  const { window } = installed();
  const listener = () => {};
  window.addEventListener('message', listener, true);
  window.addEventListener('message', listener, { capture: false });
  assert.notEqual(window.registered.get('message!'), window.registered.get('message'));
});

test('what is not a window message is nobody else\'s business', () => {
  const { globals, window } = installed();
  const other = globals.other;
  const click = () => {}, stranger = () => {};
  window.addEventListener('click', click);
  other.addEventListener('message', stranger);
  assert.equal(globals.calls[0].listener, click, 'another event type reaches the browser as written');
  assert.equal(globals.calls[1].listener, stranger, 'and another target\'s message listener does too');
});

test('an object listener is called through handleEvent, and one without it is left alone', () => {
  const { globals, window } = installed();
  const seen = [];
  const listener = { handleEvent(event) { seen.push(event.data); } };
  const notAListener = { note: 'no handleEvent' };
  window.addEventListener('message', listener);
  window.addEventListener('message', notAListener);
  globals.calls[0].listener.call(window, { type: 'message', data: 'via handleEvent' });
  assert.deepEqual(seen, ['via handleEvent']);
  assert.equal(globals.calls[1].listener, notAListener, 'the browser decides what it accepts; the shim does not');
});

test('window.onmessage keeps the page\'s function and gates the dispatch', () => {
  const { globals, window } = installed();
  const seen = [];
  const handler = function (event) { seen.push(event.data); };
  window.onmessage = handler;
  assert.equal(window.onmessage, handler, 'a page reading back what it assigned gets what it assigned');
  assert.notEqual(window.stored, handler, 'while the browser holds the wrapper');
  globals.vibetopMessageGate = () => true;
  window.stored.call(window, { type: 'message', data: 'held' });
  assert.deepEqual(seen, []);
  globals.vibetopMessageGate = () => false;
  window.stored.call(window, { type: 'message', data: 'delivered' });
  assert.deepEqual(seen, ['delivered']);
  window.onmessage = null;
  assert.equal(window.onmessage, null, 'and clearing it clears the browser\'s handler too');
});

test('an interface this browser does not have is reported rather than faked', () => {
  assert.deepEqual(installed().patched,
    ['Window.postMessage', 'MessageEvent.origin', 'Window.message listeners',
      'HTMLIFrameElement.contentWindow', 'HTMLIFrameElement.contentDocument', 'Window.onmessage']);
  const bare = createMessageShim({}).patch({});
  assert.deepEqual(bare.patched, []);
  assert.deepEqual(bare.skipped,
    ['Window.postMessage', 'MessageEvent.origin', 'Window.message listeners',
      'HTMLIFrameElement.contentWindow', 'HTMLIFrameElement.contentDocument', 'Window.onmessage']);
});

/**
 * A frame's own realm: a window global that carries its own constructors, the shape a browser
 * hands out for `about:blank` and `srcdoc` — no bundle of its own, standing in the parent's origin.
 */
function fakeFrameWindow(href) {
  const frame = fakeWindow();
  Object.assign(frame.window, {
    MessageEvent: frame.MessageEvent, EventTarget: frame.EventTarget,
    HTMLIFrameElement: frame.HTMLIFrameElement, location: { href },
  });
  return frame;
}

test('a blank frame the page made gets the parent\'s message seams when it is first touched', () => {
  // Measured on WebKit in the realm fixture: `blank.contentWindow.postMessage('blank-test',
  // location.origin)` — the frame has no bundle, its `postMessage` is the browser's own, and the
  // blank frame stands in the realm's origin, so the site origin the page wrote was refused:
  // `Unable to post message to http://a.source-one.test. Recipient has origin https://bl-u1000-…`
  // — a console message no request log shows, and a sandbox frame that never hears its parent.
  const { globals, window } = installed();
  const sends = [];
  globals.vibetopPostMessage = (target, args, targetOrigin) => {
    sends.push({ target, message: args[0], targetOrigin });
    return 'answered by the bridge';
  };
  globals.vibetopMessageOrigin = toSite;
  const frame = fakeFrameWindow('about:blank');
  const iframe = Object.create(globals.HTMLIFrameElement.prototype);
  iframe.frame = frame.window;
  assert.equal(iframe.contentWindow, frame.window, 'touching the frame is the moment');
  const frameWindow = iframe.contentWindow;   // asked twice: the install is once per window
  frameWindow.postMessage('program', SITE);
  assert.equal(sends.length, 1, 'one send through the parent\'s bridge, not two wrapped ones');
  assert.equal(sends[0].target, frame.window, 'and the bridge is asked about the frame, not the parent');
  assert.equal(sends[0].targetOrigin, SITE, 'in the currency the page wrote it');
  frameWindow.addEventListener('message', () => {});
  assert.equal(typeof frame.calls.find(call => call.via === 'addEventListener').listener, 'function');
  assert.notEqual(frame.window.registered.get('message'), undefined, 'its listeners are gated too');
  assert.equal(new frame.MessageEvent(REALM).origin, SITE, 'and its events answer the sender\'s site origin');
  assert.equal(window.postMessage('parent still works', SITE), 'answered by the bridge');
});

test('a frame the door served, a frame that moved away, and a stranger are left alone', () => {
  const { globals } = installed();
  const sends = [];
  globals.vibetopPostMessage = () => { sends.push(1); return 'parent-answer'; };
  // Served: the bridge on its own window says its realm has its own bundle. Installing over it
  // would translate the same origin twice — the second pass reads the realm host as a stranger's.
  // Served: the bridge on its own window says its realm has its own bundle — even a frame that
  // still reads `about:blank` (a door-served document that has not committed yet). Installing
  // over it would translate the same origin twice — the second pass reads the realm host as a
  // stranger's and drops the message.
  const served = fakeFrameWindow('about:blank');
  served.window.vibetopPostMessage = () => 'its own bridge answers';
  served.window.postMessage = () => 'its own bridge answers';   // what its own bundle made of it
  const iframe = Object.create(globals.HTMLIFrameElement.prototype);
  iframe.frame = served.window;
  assert.equal(iframe.contentWindow.postMessage('m', SITE), 'its own bridge answers');
  assert.deepEqual(sends, [], 'the parent was not asked, once');
  // Moved away: a frame navigated to a real address has a window the door bannered.
  const moved = fakeFrameWindow('https://bl-u1000-3f.vt-proxy.example/8cpv/https://other.example/');
  iframe.frame = moved.window;
  iframe.contentWindow.postMessage('m', SITE);
  assert.deepEqual(sends, [], 'a served address is nobody else\'s to install');
  // A stranger: the browser will not let this document read its location at all.
  const stranger = { get location() { throw new Error('cross-origin'); }, postMessage() { return 'browser-answer'; } };
  iframe.frame = stranger;
  assert.equal(iframe.contentWindow, stranger, 'the window is still handed out');
  assert.equal(stranger.postMessage('m', SITE), 'browser-answer', 'and posts reach the browser as written');
});

test('a browser that keeps these names on the window itself is patched too', () => {
  // Measured on WebKit: `postMessage` and `onmessage` are own properties of the global object,
  // and `'postMessage' in Window.prototype` is false. A patch that looks only on the prototype
  // installs nothing there and says nothing about it — the quietest possible way to drop every
  // message a page sends.
  const globals = fakeWindow();
  for (const name of ['postMessage', 'onmessage']) {
    const found = Object.getOwnPropertyDescriptor(globals.Window.prototype, name);
    delete globals.Window.prototype[name];
    Object.defineProperty(globals.window, name, Object.assign({configurable: true}, found));
  }
  assert.equal('postMessage' in globals.Window.prototype, false, 'the fixture really is the other shape');
  const { window } = Object.assign({ window: globals.window }, createMessageShim({ globals }).patch(globals));
  assert.deepEqual(createMessageShim({ globals }).patch(globals).skipped, [], 'nothing is missing, so nothing is skipped');

  const sent = [];
  globals.vibetopPostMessage = (target, args, targetOrigin) => { sent.push(targetOrigin); return 'by-hook'; };
  assert.equal(window.postMessage('m', 'https://codemirror.net'), 'by-hook');
  assert.deepEqual(sent, ['https://codemirror.net']);

  const seen = [];
  const handler = event => seen.push(event.data);
  window.onmessage = handler;
  assert.equal(window.onmessage, handler, 'and the page still reads back what it assigned');
  window.stored.call(window, { type: 'message', data: 'arrived' });
  assert.deepEqual(seen, ['arrived']);
});

test('on the own-property engine, another window is handed out as a translating stand-in', () => {
  // Measured on WebKit in prod, 2026-12-30: from the Google launcher widget,
  // `(''+parent.postMessage)` is a native trampoline while `(''+window.postMessage)` is the
  // shim's — so the widget's `parent.postMessage(msg,'https://www.google.com')` reached the
  // browser untranslated and was dropped, and the launcher never opened. The answer is the
  // stand-in: the window this document is handed posts through the bridge.
  const globals = webkitShape();
  const parent = Object.create(globals.Window.prototype);
  parent.siteName = 'the parent window';
  globals.window.__parent = parent;
  const sent = [];
  globals.vibetopPostMessage = (target, args, targetOrigin) => {
    sent.push({ target, count: args.length, origin: targetOrigin });
    return 'by-hook';
  };
  const { window } = Object.assign({ window: globals.window }, createMessageShim({ globals }).patch(globals));
  const stand = window.parent;
  assert.notEqual(stand, parent, 'the page is handed the stand-in, not the raw window');
  assert.equal(window.parent, stand, 'and the same one every time it asks (identity survives the round trip)');
  assert.equal(stand.postMessage('open-the-panel', SITE), 'by-hook', 'posting to it goes through the bridge');
  assert.equal(sent[0].target, parent, 'and the bridge is given the REAL window, not the stand-in');
  assert.equal(sent[0].origin, SITE, 'with the origin the page wrote, before anyone converted it');
  assert.equal(sent[0].count, 2);
  assert.equal(globals.vibetopUnwrapWindow(stand), parent, 'the bridge can un-stand-in for its identity checks');
  assert.equal(stand.siteName, 'the parent window', 'and everything else is the window it stands for');
  assert.equal(window.top, null, 'a window that is not there is not stood in for');
});

test('a hand-out accessor that carries a setter still gets a stand-in, and keeps its setter', () => {
  // The bug this fixture now catches: on real WebKit `parent` is a `[Replaceable]` accessor
  // (configurable, with a setter), and the seam refused any accessor that had one — so it
  // skipped `parent` on exactly the engine the stand-in exists for, the launcher's
  // `parent.postMessage` stayed a raw trampoline, and the grid never opened.
  const globals = webkitShape();
  const parent = Object.create(globals.Window.prototype);
  globals.window.__parent = parent;
  globals.vibetopPostMessage = (target, args) => { globals.sentTo = target; return 'by-hook'; };
  const { window } = Object.assign({ window: globals.window }, createMessageShim({ globals }).patch(globals));
  const stand = window.parent;
  assert.notEqual(stand, parent, 'a setter does not stop the stand-in');
  assert.equal(stand.postMessage('open', SITE), 'by-hook', 'and it still translates');
  assert.equal(globals.sentTo, parent, 'the bridge is handed the real window');
  // The `[Replaceable]` setter must survive the patch: assigning wins, and the read stops
  // standing in (the accessor is gone), exactly as an unpatched browser behaves.
  const replacement = Object.create(globals.Window.prototype);
  window.parent = replacement;
  assert.equal(window.parent, replacement, 'the assignment replaced the accessor, stand-in and all');
});

test('a stand-in with no bridge yet still reaches the browser, as the patched property does', () => {
  const globals = webkitShape();
  const parent = Object.create(globals.Window.prototype);
  // The shape WebKit hands a cross-origin caller: the window's own native `postMessage`,
  // which in this fixture is the fake that records into `calls`.
  Object.defineProperty(parent, 'postMessage',
    Object.assign({ configurable: true }, Object.getOwnPropertyDescriptor(globals.window, 'postMessage')));
  globals.window.__parent = parent;
  const { window } = Object.assign({ window: globals.window }, createMessageShim({ globals }).patch(globals));
  window.parent.postMessage('early', SITE);
  assert.deepEqual(globals.calls.map(c => [c.via, c.target, c.targetOrigin]),
    [['postMessage', parent, SITE]], 'one native send, to the real window');
});

test('a dispatched message answers with the stand-in, so the page\'s reply translates too', () => {
  const globals = webkitShape();
  const sender = Object.create(globals.Window.prototype);
  globals.window.__parent = sender;
  const { window } = Object.assign({ window: globals.window }, createMessageShim({ globals }).patch(globals));
  let source = null;
  window.addEventListener('message', event => { source = event.source; });
  const event = { type: 'message', data: 'a-reply', source: sender };
  window.registered.get('message').call(window, event);
  assert.equal(source, window.parent, 'the listener saw the stand-in for the sender');
  assert.equal(globals.vibetopUnwrapWindow(event.source), sender, 'and the real window is still one lookup away');
});

test('one event reaching a second listener keeps the same source stand-in, not a stand-in of one', () => {
  // The launcher bug, made hermetic. A single `MessageEvent` is dispatched to every message
  // listener; the seam-3 wrapper rewrites `event.source` to a stand-in on that shared event.
  // The second listener's wrapper then wrapped the first's stand-in *again* — so a page that
  // compares `event.source` to a window it holds (Google's launcher does exactly
  // `event.source === iframe.contentWindow`) saw a stand-in-of-a-stand-in that matched nothing,
  // dropped the widget's `_ready`, and showed its error panel. Both engines, because both hand
  // `postMessage` as a window own property and so run the stand-ins.
  const globals = webkitShape();
  const sender = Object.create(globals.Window.prototype);
  globals.window.__parent = sender;
  const { window } = Object.assign({ window: globals.window }, createMessageShim({ globals }).patch(globals));
  const seen = [];
  window.addEventListener('message', event => { seen.push(event.source); });
  const wrapper = window.registered.get('message');
  const event = { type: 'message', data: 'a-reply', source: sender };
  wrapper.call(window, event);   // the first listener's dispatch
  wrapper.call(window, event);   // a second listener's dispatch, the SAME shared event
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1], 'both listeners are handed the same source stand-in');
  assert.equal(seen[1], window.parent, 'and it is the stand-in they would get for that window themselves');
  assert.equal(globals.vibetopUnwrapWindow(seen[1]), sender, 'unwrapping the second one still yields the real sender');
});

test('a name something else has frozen is reported, not thrown at', () => {
  const globals = fakeWindow();
  Object.defineProperty(globals.Window.prototype, 'postMessage', {value: () => 'frozen', configurable: false});
  const report = createMessageShim({ globals }).patch(globals);
  assert.ok(report.skipped.includes('Window.postMessage'), JSON.stringify(report));
  assert.ok(!report.patched.includes('Window.postMessage'));
});

test('invoke is the one place a listener is called', () => {
  const { shim } = installed();
  const seen = [];
  const event = { type: 'message' };
  shim.invoke(function (e) { seen.push(this.name + ':' + e.type); }, { name: 'window' }, [event]);
  shim.invoke({ handleEvent(e) { seen.push('object:' + e.type); } }, null, [event]);
  assert.deepEqual(seen, ['window:message', 'object:message']);
});

test('a bare `onmessage = f` names no object, and is still the window\'s', () => {
  // WebKit hands a strict accessor `undefined` there; the handler used to be lost to a TypeError.
  const globals = webkitShape(), { window } = globals;
  createMessageShim({ globals }).patch(globals);
  const { get, set } = Object.getOwnPropertyDescriptor(window, 'onmessage');
  const handler = () => {};
  set.call(undefined, handler);
  assert.equal(get.call(undefined), handler);
  assert.equal(window.onmessage, handler, 'the same handler under either spelling');
});

test('a bare `addEventListener` is the window\'s too', () => {
  const globals = webkitShape(), { window } = globals;
  createMessageShim({ globals }).patch(globals);
  const mine = () => {};
  try { globals.EventTarget.prototype.addEventListener.call(undefined, 'message', mine); } catch { /* the fake's own native */ }
  const added = globals.calls.find(call => call.via === 'addEventListener');
  assert.notEqual(added.listener, mine, 'the gate stands in front of it, as it does for `window.addEventListener`');
  assert.ok(window);
});

test('a constructor read off a frame keeps its statics, and a window method keeps its window', () => {
  const globals = webkitShape();
  createMessageShim({ globals }).patch(globals);
  const inner = { location: { href: 'https://other.example/' }, Object, getSelection() { return this === inner; },
    fetch: function () { return this === inner; }, jQuery: Object.assign(function () {}, { fn: {} }) };
  globals.window.__parent = inner;
  const other = globals.window.parent;
  assert.notEqual(other, inner, 'a stand-in');
  assert.equal(other.Object.getOwnPropertyNames, Object.getOwnPropertyNames);
  assert.equal(other.jQuery.fn, inner.jQuery.fn);
  assert.equal(other.getSelection(), true);
  assert.equal(other.fetch(), true);
});

test('a window read off a stand-in is a stand-in too, so posting to a sibling is translated', () => {
  const globals = webkitShape();
  const shim = createMessageShim({ globals });
  shim.patch(globals);
  const sibling = {}; sibling.window = sibling;
  const outer = { third: sibling }; outer.window = outer.self = outer.frames = outer;
  globals.window.__parent = outer;
  const parent = globals.window.parent;
  assert.equal(parent.frames, parent);
  assert.notEqual(parent.frames.third, sibling);
  assert.equal(parent.frames.third, shim.window(sibling), 'one stand-in per window, however it is reached');
  assert.equal(parent.third.window, parent.third);
});

test('a window Lite drives answers with what Lite gave for it', () => {
  const globals = webkitShape();
  const shim = createMessageShim({ globals });
  shim.patch(globals);
  const popup = { close() { throw new Error('the frame itself was closed'); } }; popup.window = popup;
  const went = [], closed = [];
  const held = globals.vibetopManageWindow(popup, { location: { set href(value) { went.push(value); } }, close() { closed.push(1); } });
  held.location = 'https://a.example/'; held.location.href = 'https://b.example/'; held.close();
  assert.deepEqual(went, ['https://a.example/', 'https://b.example/']);
  assert.deepEqual(closed, [1]);
  assert.equal(held, shim.window(popup), 'and it is the window `event.source` is');
  assert.equal(shim.managed(held), true);
});
