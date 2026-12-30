(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopPerformance=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // What the browser remembers about how this document arrived, answered in site currency.
  //
  // WHY THIS EXISTS
  //
  // The navigation timing entry is the one URL a page reads that no shim had touched: it is
  // not an attribute, not `location`, not an argument the page passed in — it is the browser's
  // own record of the address it navigated to, which for a realm document is the whole proxy
  // URL, signed capability included. Analytics code reads it as the page's *entry* address and
  // validates it against the site's own origin. Measured 2026-12-30 on ChatGPT:
  // `unauth-mweb/events/page-view` posts `entryUrl` from this entry, the site answers
  // `400 Invalid app entry URL` to the realm host, and the event is dropped — while the engine
  // being replaced, whose page records the site address there, posts the same event with a
  // 204.
  //
  // WHY ONLY THE NAVIGATION ENTRY
  //
  // Resource entries are left exactly as the browser wrote them, because that is what the
  // engine being replaced does too — measured on Wikipedia, both columns answer resource
  // timings with proxy URLs, and only the navigation entry differs. Translating the rest would
  // be a third answer nobody has, and a perf pipeline that groups by URL does not care whose
  // host it groups under.
  //
  // WHY A COPY AND NOT AN EDIT
  //
  // `PerformanceEntry.name` is a getter on the prototype: assigning to an entry would throw in
  // strict mode and silently do nothing in sloppy code. The translated entry is a new object
  // over the same prototype — `toJSON()` supplies every field, `name` is overridden — so
  // `instanceof PerformanceNavigationTiming` and the entry's methods survive while the address
  // changes.

  function createPerformanceShim({resolve} = {}) {
    if (typeof resolve !== 'function') throw new Error('the performance shim needs the address reader');

    function translate(entry) {
      try {
        if (!entry || entry.entryType !== 'navigation') return entry;
        const name = resolve(entry.name);
        if (!name || name === entry.name) return entry;
        // Defined, not assigned: every field of a real entry is a getter on the prototype, and
        // assigning to a getter with no setter throws in strict code — which the catch below
        // would answer with the untranslated entry, the exact bug this file exists for.
        const copy = Object.create(Object.getPrototypeOf(entry));
        const fields = Object.assign({}, typeof entry.toJSON === 'function' ? entry.toJSON() : {}, {name});
        for (const key of Object.keys(fields))
          Object.defineProperty(copy, key, {value: fields[key], enumerable: true, writable: true, configurable: true});
        // The copy wears the entry's prototype but is not one, and WebKit's `toJSON` brand-checks
        // its `this`: `JSON.stringify(performance.getEntriesByType('navigation'))` — which is what
        // analytics pipelines do before they POST timings — calls `entry.toJSON()` and the impostor
        // answered `TypeError: Can only call PerformanceNavigationTiming.toJSON on instances of
        // PerformanceNavigationTiming` (measured 2026-12-30 on linkedin.com and the Microsoft site
        // behind fastly.net, both untitled). An own `toJSON` answering the same fields is what the
        // prototype method would have said about the real entry, in the one field that matters.
        Object.defineProperty(copy, 'toJSON',
          {value: () => Object.assign({}, fields), enumerable: false, writable: true, configurable: true});
        return copy;
      } catch {
        return entry;
      }
    }

    function patch(globals) {
      const patched = [];
      const skipped = [];
      const performance = globals && globals.performance;
      if (!performance || typeof performance.getEntriesByType !== 'function')
        return {patched, skipped: ['performance']};
      const byType = performance.getEntriesByType;
      performance.getEntriesByType = function (type) {
        return Array.prototype.map.call(byType.call(this, type), translate);
      };
      patched.push('performance.getEntriesByType');
      if (typeof performance.getEntries === 'function') {
        const all = performance.getEntries;
        performance.getEntries = function () {
          return Array.prototype.map.call(all.call(this), translate);
        };
        patched.push('performance.getEntries');
      }
      if (typeof performance.getEntriesByName === 'function') {
        const byName = performance.getEntriesByName;
        performance.getEntriesByName = function (name, type) {
          const found = byName.call(this, name, type);
          const translated = found.map(translate);
          // A page that was served the site address asks for its own entry by that address, and
          // the browser — which recorded the realm address — answers with nothing. The
          // translated navigation entries are the same records read the other way.
          if (!translated.length && (!type || type === 'navigation'))
            return performance.getEntriesByType('navigation').filter(entry => entry.name === name);
          return translated;
        };
        patched.push('performance.getEntriesByName');
      }
      // Buffered delivery, so an observer registered for `navigation` sees the same address a
      // synchronous read does. Resource observers (`largest-contentful-paint`, LCP, CLS) see
      // their entries unchanged — `translate` only touches navigation entries.
      const Native = globals.PerformanceObserver;
      if (typeof Native === 'function') {
        function VtPerformanceObserver(callback) {
          return new Native((list, observer) => callback({
            getEntries: () => list.getEntries().map(translate),
            getEntriesByName: (name, type) => list.getEntriesByName(name, type).map(translate),
            getEntriesByType: type => list.getEntriesByType(type).map(translate),
          }, observer));
        }
        VtPerformanceObserver.prototype = Native.prototype;
        Object.setPrototypeOf(VtPerformanceObserver, Native);
        globals.PerformanceObserver = VtPerformanceObserver;
        patched.push('PerformanceObserver');
      } else skipped.push('PerformanceObserver');
      return {patched, skipped};
    }

    return {translate, patch};
  }

  return {createPerformanceShim};
});
