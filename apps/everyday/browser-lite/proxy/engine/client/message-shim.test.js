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
  // A window really is both: `Window.prototype` inherits from `EventTarget.prototype`, so the
  // same object answers `postMessage` and `addEventListener` — and so a patch on either
  // prototype reaches the one object the page holds.
  Object.setPrototypeOf(globals.Window.prototype, globals.EventTarget.prototype);
  globals.window = Object.create(globals.Window.prototype);
  globals.other = Object.create(globals.EventTarget.prototype);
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
    ['Window.postMessage', 'MessageEvent.origin', 'Window.message listeners', 'Window.onmessage']);
  const bare = createMessageShim({}).patch({});
  assert.deepEqual(bare.patched, []);
  assert.deepEqual(bare.skipped,
    ['Window.postMessage', 'MessageEvent.origin', 'Window.message listeners', 'Window.onmessage']);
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
