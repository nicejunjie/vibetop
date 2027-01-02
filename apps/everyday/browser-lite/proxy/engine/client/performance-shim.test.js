'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { createPerformanceShim } = require('./performance-shim.js');

// The browser's own record of how a document arrived, read in the currency the page speaks.

const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PROXY = codec.proxyUrl('https://site.example/a/b?x=1', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});

// Classes that refuse anything but their own objects, as a browser's do.
function fakeWindow(held) {
  class PerformanceEntry {
    #v;
    constructor(v) { this.#v = { startTime: 0, duration: 0, ...v }; }
    get name() { return this.#v.name; }
    get entryType() { return this.#v.entryType; }
    get duration() { return this.#v.duration; }
    toJSON() { return { ...this.#v }; }
  }
  class PerformanceNavigationTiming extends PerformanceEntry {
    #own = true;
    toJSON() { return { ...super.toJSON(), type: this.#own && 'navigate' }; }
  }
  const entries = held.map(v => new (v.entryType === 'navigation' ? PerformanceNavigationTiming : PerformanceEntry)(v));
  const reader = () => class {
    #held = entries;
    getEntries() { return this.#held.slice(); }
    getEntriesByType(type) { return this.#held.filter(e => e.entryType === type); }
    getEntriesByName(name) { return this.#held.filter(e => e.toJSON().name === name && e.entryType !== 'navigation'); }
  };
  const Performance = reader(), PerformanceObserverEntryList = reader();
  return { PerformanceEntry, PerformanceNavigationTiming, Performance, PerformanceObserverEntryList, performance: new Performance() };
}
const shim = () => createPerformanceShim({ resolve: value => codec.parseProxyUrl(value)?.destUrl || String(value) });
const SITE = 'https://site.example/a/b?x=1';
const NAV = { name: PROXY, entryType: 'navigation', duration: 7 };
const RESOURCE = { name: 'https://cdn.example/app.js', entryType: 'resource' };

test('the navigation entry says the site address however it is read, and is still the browser\'s', () => {
  const globals = fakeWindow([NAV, RESOURCE]);
  const clean = Object.getOwnPropertyDescriptor(globals.PerformanceEntry.prototype, 'name').get;
  const { getEntries } = globals.PerformanceObserverEntryList.prototype;
  assert.deepEqual(shim().patch(globals).skipped, []);
  const list = new globals.PerformanceObserverEntryList();
  for (const from of [globals.performance, list]) {
    const [entry, resource] = from.getEntries();
    assert.equal(entry.name, SITE);
    assert.equal(JSON.parse(JSON.stringify(entry)).name, SITE, 'an analytics pipeline that stringifies it');
    assert.equal(entry.toJSON().type, 'navigate');
    assert.equal(entry.duration, 7);
    assert.ok(entry instanceof globals.PerformanceNavigationTiming);
    assert.equal(clean.call(entry), PROXY, 'a page that kept the browser\'s getter may call it on the entry');
    assert.equal(resource.name, RESOURCE.name, 'a resource is left as the browser wrote it');
    assert.equal(resource.toJSON().name, RESOURCE.name);
    assert.equal(from.getEntriesByName(SITE)[0], entry, 'found by the address the page was served');
    assert.equal(from.getEntriesByName(SITE, 'resource').length, 0);
    assert.equal(from.getEntriesByName('https://nowhere.example/').length, 0);
  }
  assert.equal(getEntries.call(list).length, 2, 'and its own methods on the list it was handed');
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
