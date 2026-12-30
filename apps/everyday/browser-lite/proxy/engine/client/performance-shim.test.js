'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { createPerformanceShim } = require('./performance-shim.js');

// The browser's own record of how a document arrived, read in the currency the page speaks.
// The fixture is the shape WebKit has, not a sketch of it: fields are getters on the
// prototype (so an assignment to `name` would throw, which is why the shim copies), and the
// entry carries its class, which a perf pipeline reads with `instanceof`.

const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PROXY = codec.proxyUrl('https://site.example/a/b?x=1', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});

// WebKit brand-checks `toJSON` against real entries, not against the prototype: an object that
// merely wears `PerformanceNavigationTiming.prototype` answers a TypeError. The fixture models
// that, because it is the difference between a shim's copy surviving `JSON.stringify` and the
// analytics pipeline that stringifies entries throwing on the page.
const REAL_ENTRIES = new WeakSet();
class PerformanceEntry {
  constructor({ name, entryType, startTime = 0, duration = 0 }) {
    Object.defineProperty(this, '_v', { value: { name, entryType, startTime, duration } });
    REAL_ENTRIES.add(this);
  }
  get name() { return this._v.name; }
  get entryType() { return this._v.entryType; }
  get startTime() { return this._v.startTime; }
  get duration() { return this._v.duration; }
  toJSON() {
    if (!REAL_ENTRIES.has(this)) throw new TypeError('Can only call PerformanceNavigationTiming.toJSON on instances of PerformanceNavigationTiming');
    return { name: this.name, entryType: this.entryType, startTime: this.startTime, duration: this.duration };
  }
}
class PerformanceNavigationTiming extends PerformanceEntry {}

function shim() {
  return createPerformanceShim({ resolve: value => codec.parseProxyUrl(value)?.destUrl || String(value) });
}

function fakeWindow({ entries = [], observer = true } = {}) {
  const globals = {
    performance: {
      entries,
      getEntriesByType(type) { return this.entries.filter(entry => entry.entryType === type); },
      getEntries() { return this.entries.slice(); },
      getEntriesByName(name) { return this.entries.filter(entry => entry.name === name); },
    },
  };
  if (observer) {
    globals.PerformanceObserver = function PerformanceObserver(callback) {
      globals.observed = callback;
      this.observe = () => {};
    };
  }
  return globals;
}

const NAV = () => new PerformanceNavigationTiming({ name: PROXY, entryType: 'navigation' });
const RESOURCE = () => new PerformanceEntry({ name: 'https://cdn.example/app.js', entryType: 'resource' });

test('the navigation entry answers the site address and keeps its kind', () => {
  const { translate } = shim();
  const entry = NAV();
  const read = translate(entry);
  assert.equal(read.name, 'https://site.example/a/b?x=1', 'the page reads the address it was served, not the realm: ' + read.name);
  assert.ok(read instanceof PerformanceNavigationTiming, 'the copy is still the entry class a perf pipeline checks');
  assert.equal(read.toJSON().name, 'https://site.example/a/b?x=1', 'and the serialised view agrees with the property');
  assert.equal(JSON.parse(JSON.stringify(read)).name, 'https://site.example/a/b?x=1',
    'the analytics pipeline that stringifies entries reaches `toJSON` on the copy, which the brand-checked prototype method would have refused');
  assert.equal(read.duration, entry.duration, 'the timings travel untouched');
  assert.equal(entry.name, PROXY, 'the browser\'s own record is not edited');
});

test('a resource entry is left exactly as the browser wrote it', () => {
  // Both engines answer resource timings in realm currency — measured on Wikipedia — so the
  // shim translating these too would be a third answer nobody has.
  const { translate } = shim();
  const entry = RESOURCE();
  assert.equal(translate(entry), entry);
  assert.equal(translate(new PerformanceEntry({ name: PROXY, entryType: 'resource' })).name, PROXY,
    'even a proxy URL is left alone when the entry is not the navigation');
});

test('every synchronous read answers the same address', () => {
  const globals = fakeWindow({ entries: [NAV(), RESOURCE()] });
  const { patch } = shim();
  const report = patch(globals);
  for (const name of ['performance.getEntriesByType', 'performance.getEntries', 'performance.getEntriesByName'])
    assert.ok(report.patched.includes(name), name + ' should be patched: ' + report.patched.join(', '));
  assert.equal(globals.performance.getEntriesByType('navigation')[0].name, 'https://site.example/a/b?x=1');
  assert.equal(globals.performance.getEntries().find(e => e.entryType === 'navigation').name, 'https://site.example/a/b?x=1');
  assert.equal(globals.performance.getEntries().find(e => e.entryType === 'resource').name, 'https://cdn.example/app.js',
    'the resource entry passes through the same read unchanged');
});

test('a page that asks for its entry by the site address still finds it', () => {
  // The browser recorded the realm address; the page was served the site one and looks up its
  // own entry with that. An empty answer here is the same bug wearing a different hat.
  const globals = fakeWindow({ entries: [NAV()] });
  shim().patch(globals);
  const bySite = globals.performance.getEntriesByName('https://site.example/a/b?x=1');
  assert.equal(bySite.length, 1, 'the site address finds the one navigation entry');
  assert.equal(bySite[0].name, 'https://site.example/a/b?x=1');
  assert.equal(globals.performance.getEntriesByName('https://nowhere.example/').length, 0,
    'and a stranger\'s address is still nothing');
});

test('an observer registered for navigation sees the same address a read does', () => {
  const globals = fakeWindow({ entries: [NAV(), RESOURCE()] });
  shim().patch(globals);
  const list = {
    getEntries: () => globals.performance.entries.slice(),
    getEntriesByName: name => globals.performance.entries.filter(e => e.name === name),
    getEntriesByType: type => globals.performance.entries.filter(e => e.entryType === type),
  };
  let seen = null;
  const Observer = globals.PerformanceObserver;
  new Observer((entries) => { seen = entries; });
  globals.observed(list, {});
  assert.equal(seen.getEntriesByType('navigation')[0].name, 'https://site.example/a/b?x=1');
  assert.equal(seen.getEntries().find(e => e.entryType === 'resource').name, 'https://cdn.example/app.js',
    'a resource observer\'s entries are the browser\'s own');
  assert.ok(new Observer(() => {}) instanceof Observer, 'the wrapped constructor still answers instanceof');
});

test('a window with no performance reports the skip rather than throwing', () => {
  const { patch } = shim();
  const report = patch({});
  assert.deepEqual(report.skipped, ['performance']);
  assert.deepEqual(report.patched, []);
});

test('the shim needs the address reader, because guessing one is how a realm host leaks', () => {
  assert.throws(() => createPerformanceShim({}), /needs the address reader/);
});
