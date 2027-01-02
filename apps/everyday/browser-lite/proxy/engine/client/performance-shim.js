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
  // WHY THE ENTRY'S OWN GETTER AND NOT A COPY
  //
  // The entry and the observer's list used to be replaced by look-alikes that answered the site
  // address. A script that kept the browser's own functions calls them on what it was handed
  // (`getEntries.call(list)`, `name.call(entry)` — Transcend's consent script on grammarly.com), and
  // those refuse a look-alike: `Illegal invocation`. So the page keeps the browser's objects, and
  // the two places that say the address are what differs: the `name` getter and `toJSON`.

  function createPerformanceShim({resolve} = {}) {
    if (typeof resolve !== 'function') throw new Error('the performance shim needs the address reader');

    function patch(globals) {
      const patched = [];
      const skipped = [];
      const performance = globals && globals.performance;
      const base = globals && globals.PerformanceEntry && globals.PerformanceEntry.prototype;
      if (!performance || !base) return {patched, skipped: ['performance']};
      const typeOf = Object.getOwnPropertyDescriptor(base, 'entryType');
      const site = (entry, name) => {
        try { return typeOf.get.call(entry) === 'navigation' && resolve(name) || name; } catch { return name; }
      };
      const wrap = (owner, name, label, part, make) => {
        const found = owner && Object.getOwnPropertyDescriptor(owner, name);
        if (!found || typeof found[part] !== 'function' || !found.configurable) return skipped.push(label);
        Object.defineProperty(owner, name, Object.assign({}, found, {[part]: make(found[part])}));
        patched.push(label);
      };
      wrap(base, 'name', 'PerformanceEntry.name', 'get',
        native => function () { return site(this, native.call(this)); });
      for (const kind of ['PerformanceEntry', 'PerformanceResourceTiming', 'PerformanceNavigationTiming']) {
        const proto = globals[kind] && globals[kind].prototype;
        if (proto && Object.prototype.hasOwnProperty.call(proto, 'toJSON'))
          wrap(proto, 'toJSON', kind + '.toJSON', 'value', native => function () {
            const fields = native.call(this);
            if (fields && typeof fields.name === 'string') fields.name = site(this, fields.name);
            return fields;
          });
      }
      // The browser looks a name up in its own record, which has the realm address: a page asking for
      // its entry by the address it was served is answered from the navigation entries.
      const named = native => function (name, type) {
        const found = native.apply(this, arguments);
        if (found.length || (type !== undefined && type !== 'navigation')) return found;
        return Array.prototype.filter.call(this.getEntriesByType('navigation'), entry => entry.name === String(name));
      };
      wrap(globals.Performance && globals.Performance.prototype, 'getEntriesByName', 'Performance.getEntriesByName', 'value', named);
      wrap(globals.PerformanceObserverEntryList && globals.PerformanceObserverEntryList.prototype, 'getEntriesByName',
        'PerformanceObserverEntryList.getEntriesByName', 'value', named);
      return {patched, skipped};
    }

    return {patch};
  }

  return {createPerformanceShim};
});
