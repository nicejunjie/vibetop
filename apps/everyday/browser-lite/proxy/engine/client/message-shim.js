(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopMessageShim=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Cross-frame `postMessage`, seen from both ends, on the native engine.
  //
  // WHAT THIS IS FOR
  //
  // A realm document lives at a proxy origin and believes it lives at the site's. Every
  // other address the page touches is converted at one of the two ends this engine already
  // owns — a URL going out through the attribute builders, a URL coming back through the
  // codec. A `postMessage` is an address too, and it is converted at *both* ends:
  //
  //   * the page posts with the **site** origin of its recipient, while the browser checks
  //     the targetOrigin against the recipient's **realm** origin;
  //   * the page reads `event.origin` and expects the sender's **site** origin, while the
  //     browser reports the **realm** one.
  //
  // Neither end is translated here yet, which is what makes a same-site iframe stop working:
  // measured on codemirror.net/try/, the page's own sandbox document starts its message
  // handler with `if (e.origin != document.location.origin) return`, the JS pass has already
  // turned `document.location` into the site's address, and `e.origin` answers the realm host
  // — so the program handed to the sandbox is dropped on the floor and the editor the check
  // looks for is never built. The engine being replaced answers `https://codemirror.net`
  // there, and its own page-side gate is what keeps the lookup off the page's thread.
  //
  // WHY THE KNOWLEDGE IS NOT HERE
  //
  // Mapping a realm host back to a site origin, and a site origin forward to the right realm
  // host, needs the door's tables — which realm, which context, which relationship (parent,
  // child, sibling, popup). Lite's bridge owns that (`client-bridge.js` defines
  // `vibetopMessageOrigin`, `vibetopPostMessage` and `vibetopMessageGate` over
  // `message-gate.js`), and it loads *after* this bundle. So this file owns the two seams and
  // nothing else: it puts a patch over the browser's `postMessage`, over `MessageEvent`'s
  // `origin`, and around the window's `message` listeners, and it asks the bridge — at call
  // time, not at install time — what to hand over. A window with no bridge behind it behaves
  // exactly as it did before this file existed, which is also what a bare VM reports.
  //
  // WHY THE LISTENERS ARE WRAPPED RATHER THAN THE EVENT
  //
  // The gate's job is to keep a synchronous origin lookup off the page's thread: a message
  // from a sender nobody has met yet is *held* and delivered when the lookup lands, and
  // `message-gate.js` re-delivers it by calling back into whatever asked to hold it. That is
  // a decision about *dispatch*, so it belongs where dispatch is registered — over
  // `addEventListener` and `onmessage` for `message` on the window. The bridge registers its
  // own three listeners through the natives it captured, so they are never held: the
  // listener that prefetches a sender's origin must run before the listeners it prefetches for.
  //
  // THE WAY OUT ON WEBKIT: STAND-INS
  //
  // Patching `postMessage` covers the calls made *on this window* — `postMessage(...)` and
  // `window.postMessage(...)`. It does not cover `parent.postMessage(...)`: where Chromium's
  // WindowProxy hands a cross-origin caller this window's patched property, WebKit synthesises
  // a fresh native trampoline in the CALLER's realm (measured 2026-12-30: from a realm iframe,
  // `(''+parent.postMessage)` is `function postMessage() {` while `(''+window.postMessage)` is
  // the shim's), so the target's patch is never reached and the site origin the page passed
  // meets the recipient's realm origin raw — the browser drops the message. That is what made
  // Google's app launcher unreachable in Safari: the launcher widget and the toolbar bar post
  // to each other with site origins, every post was dropped, and the bar's 8 s handshake timer
  // opened the panel with "Can't seem to load the app launcher right now".
  //
  // A call WebKit will not let us patch at the destination we patch at the source: where this
  // document is handed another window (`parent`, `top`, `opener`, `contentWindow`), it is handed
  // a stand-in — a memoised `Proxy` that forwards everything to the real window except
  // `postMessage`, which goes through the same bridge hook the patched property uses. Memoised
  // per real window, so `window.parent === window.parent` and `event.source === parent` stay
  // true. The stand-in exists only where the bypass exists — engines that keep `postMessage`
  // as an own property of the window (WebKit); where it sits on `Window.prototype`
  // (Chromium), the patched property is what a cross-origin caller gets and no stand-in is
  // made. The bridge knows: it reads `vibetopUnwrapWindow` and compares against the real
  // window wherever it identity-checks a sender.
  //
  // `event.source` on a DISPATCH to a page listener is the same stand-in, for the same reason:
  // a page that answers a reply with `event.source.postMessage(...)` must not get the raw
  // trampoline back. The bridge's own listeners register through the captured natives, so they
  // keep seeing the real window, and its sender table stays keyed by real windows.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // `MessagePort.postMessage` takes no targetOrigin, and a `MessageChannel` never crosses a
  // realm, so ports need nothing. And a `MessageEvent` the page constructs itself now answers
  // through the same hook as a dispatched one: the lookup recognises a value that is not one of
  // ours and returns it, so the answer is right and the cost is one cached request.

  /**
   * `createMessageShim({globals})`
   *
   * - `globals` — the window, which is where the bridge hangs the three hooks this file
   *               calls: `vibetopPostMessage(target, args, targetOrigin)` for the way out,
   *               `vibetopMessageOrigin(physical)` for the way in, and
   *               `vibetopMessageGate(event, listener, sandbox)` to hold a dispatch. It is
   *               read at call time, never captured, because this bundle is installed before
   *               the bridge exists — a window with no bridge is a window that behaves as it
   *               did before this file, which is what a bare VM reports too.
   */
  function createMessageShim({globals} = {}) {
    const win = globals;   // the window this shim was built for — the one `patch` installs on

    // Set by `patch` where windows are handed out as stand-ins: the one for a window found otherwise.
    let handOut = value => value, isManaged = () => false;
    /** The bridge's hook, or null while the bundle is the only thing that has loaded. */
    function hook(name, where) {
      const host = where || win;
      return host && typeof host[name] === 'function' ? host[name] : null;
    }

    /** A listener the browser can call, whether the page passed a function or a `handleEvent` object. */
    function invoke(listener, self, args) {
      return typeof listener === 'function' ? listener.apply(self, args) : listener.handleEvent(args[0]);
    }

    /**
     * Install over a `globals`-like object. Each seam is reported by name, patched or
     * skipped, because a context without `MessageEvent` (a bare VM, a worker-ish global) is a
     * reason not to translate something, and the report is where that reason is written down.
     */
    function patch(globals) {
      const patched = [], skipped = [];
      const windowObject = globals.window || globals;

      // What `message-gate.js` calls back into when a held message is ready: the page's own
      // listener, with the window as `this`, as dispatch would have done it.
      const sandbox = {
        _onWindowMessage(event, listener) { invoke(listener, windowObject, [event]); },
      };

      // One wrapper per page listener and phase, keyed by the listener's identity — which is
      // what makes registering the same function twice still register it once, and what lets
      // `removeEventListener`, called with the page's own function, find the wrapper to take
      // off. A `WeakMap` because a page's listener can be any object, and two of them stringise
      // to the same `[object Object]`.
      const wrappers = new WeakMap();
      const phase = capture => (capture ? 'capture' : 'bubble');
      function wrapperFor(listener, capture) {
        const slot = wrappers.get(listener) || {};
        if (!slot[phase(capture)]) {
          slot[phase(capture)] = function (event) {
            // The page's answer to a reply goes out through `event.source`, and on WebKit the
            // raw window would hand it the bypassing trampoline — so a page listener is
            // dispatched the stand-in. The bridge's own listeners never come through here.
            if (standIns && event && event.source) {
              try {
                const source = standIn(event.source);
                if (source !== event.source) Object.defineProperty(event, 'source', { value: source, configurable: true });
              } catch { /* an event whose source will not take the stand-in keeps the real one */ }
            }
            const gate = hook('vibetopMessageGate', globals);
            // True means held: the gate owns delivery now, and this dispatch is over.
            if (gate && gate(event, listener, sandbox)) return undefined;
            return invoke(listener, this, arguments);
          };
          wrappers.set(listener, slot);
        }
        return slot[phase(capture)];
      }
      const existing = (listener, capture) => {
        const slot = wrappers.get(listener);
        return slot ? slot[phase(capture)] || null : null;
      };

      // Where a browser keeps a Window member is its own business. `Window.prototype` in one;
      // an **own property of the window object** in another — measured on WebKit, where both
      // `postMessage` and `onmessage` sit on the global itself and `'postMessage' in
      // Window.prototype` is false. A patch that looks in one place silently installs nothing
      // on the other, which is the failure this file must not have: a skipped seam reads as a
      // page that works and drops messages. So: find the owner, and patch there.
      const ownerOf = name => {
        for (let object = windowObject; object; object = Object.getPrototypeOf(object)) {
          const found = Object.getOwnPropertyDescriptor(object, name);
          if (found) return found.configurable ? object : null;   // frozen by something else
        }
        return null;
      };

      // `onmessage = f` and `postMessage(m, o)` name no object, and WebKit hands a strict accessor
      // `undefined` for `this` there. The browser's own members read that as the global object;
      // these keep the handler under it in a `WeakMap`, which threw instead — so the page's handler
      // was never installed at all (stackoverflow.com, zhihu.com, 2026-12-31).
      const owner = self => (self === undefined || self === null ? windowObject : self);

      // 1. The way out. The page's targetOrigin is a site origin; the browser is about to
      // compare it against the recipient's realm one, so the bridge picks the destination.
      const postHost = ownerOf('postMessage');
      const post = postHost && Object.getOwnPropertyDescriptor(postHost, 'postMessage');
      if (post && typeof post.value === 'function') {
        const native = post.value;
        Object.defineProperty(postHost, 'postMessage', {
          configurable: true, enumerable: post.enumerable, writable: post.writable,
          value: function postMessage(message, targetOrigin, transfer) {
            // The browser's own guards, kept: `postMessage` is not a constructor, and with no
            // argument at all the page gets the browser's TypeError rather than a silent send.
            if (new.target) throw new TypeError('postMessage cannot be called as a constructor');
            const translate = hook('vibetopPostMessage', globals);
            if (translate && arguments.length > 0) return translate(owner(this), arguments, targetOrigin);
            return native.apply(this, arguments);
          },
        });
        patched.push('Window.postMessage');
      } else skipped.push('Window.postMessage');

      // 1b. The stand-ins (see "THE WAY OUT ON WEBKIT" above). The bypass exists exactly where
      // `postMessage` is an own property of the window object — the seam above found its owner
      // there — so that is the gate; on a `Window.prototype` engine a cross-origin caller
      // receives the patched property itself and wrapping the hand-out would only add risk.
      const standIns = postHost === windowObject;
      const issued = new WeakMap();   // real window -> the stand-in this document sees
      const originals = new WeakMap(); // stand-in -> the real window (the bridge's unwrap)
      const posters = new WeakMap();   // real window -> its translating postMessage
      const bound = new WeakMap();     // real window -> prop -> the bound method a read returns
      function unwrapWindow(w) { return originals.get(w) || w; }
      function posterFor(real) {
        let post = posters.get(real);
        if (!post) {
          post = function postMessage(message, targetOrigin, transfer) {
            if (new.target) throw new TypeError('postMessage cannot be called as a constructor');
            const translate = hook('vibetopPostMessage', globals);
            if (translate && arguments.length > 0) return translate(real, arguments, targetOrigin);
            // No bridge yet: the same fallback the patched property above makes, through the
            // native this window answers with — on a cross-origin window that is WebKit's own
            // trampoline, which is exactly what an unpatched page would have called.
            const native = Reflect.get(real, 'postMessage');
            return typeof native === 'function' ? Reflect.apply(native, real, arguments) : undefined;
          };
          posters.set(real, post);
        }
        return post;
      }
      // Only a window's own operation has to be called on the window. A constructor or a library read
      // off a frame must be the thing itself: a bound copy has no statics, and `frame.contentWindow
      // .Object.getOwnPropertyNames` — reCAPTCHA taking a clean builtin — was `undefined`. The
      // browser's operations have no `prototype`; the names listed are the ones Lite has wrapped.
      const WRAPPED = /^(?:fetch|open|setTimeout|setInterval|(?:add|remove)EventListener|dispatchEvent)$/;
      const needsWindow = (prop, value) => prop !== 'Proxy' && (WRAPPED.test(String(prop))
        || !Object.prototype.hasOwnProperty.call(value, 'prototype'));
      // A popup is a frame of Lite's app: its address, `close()` and `focus()` are the app's to carry
      // out, so the bridge names what stands in for them (`client-bridge.js`'s `open`).
      const managed = new WeakMap();
      if (standIns) globals.vibetopManageWindow = (real, held) => { managed.set(unwrapWindow(real), held); return standIn(unwrapWindow(real)); };
      isManaged = value => managed.has(unwrapWindow(value));
      const isWindow = value => { try { return value.window === value; } catch { return false; } };
      handOut = value => standIn(value);
      function standIn(real) {
        if (!standIns || real === null || typeof real !== 'object' || real === windowObject) return real;
        // Idempotent: a value we already handed out as a stand-in stays itself. One `MessageEvent`
        // is dispatched to every message listener, and the seam-3 wrapper rewrites `event.source`
        // to a stand-in on the shared event — so the second listener's wrapper used to wrap the
        // first's stand-in again, and a page that compares `event.source` to a window it holds
        // (Google's launcher: `event.source === iframe.contentWindow`) saw a stand-in-of-a-stand-in
        // that matched nothing, dropped the widget's `_ready`, and fell back to its error panel.
        // Only ever reached for a stand-in, since a real window is never a key in `originals`.
        if (originals.has(real)) return real;
        const known = issued.get(real);
        if (known) return known;
        let methods = bound.get(real);
        if (!methods) { methods = new Map(); bound.set(real, methods); }
        const proxy = new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === 'postMessage') return posterFor(target);
            const held = managed.get(target);
            if (held && Object.prototype.hasOwnProperty.call(held, prop)) return held[prop];
            const value = Reflect.get(target, prop, target);
            // `parent.frames['ad'].postMessage`: a window read off a stand-in is posted to as well.
            if (value !== null && typeof value === 'object') return value === target ? proxy : isWindow(value)
              ? ((prop === 'parent' || prop === 'top') && ownRealm(value) ? value : standIn(value)) : value;
            if (typeof value !== 'function' || !needsWindow(prop, value)) return value;
            // A method read off the stand-in stays callable: bound to the window it came from,
            // once per property, so `parent.addEventListener === parent.addEventListener`.
            let fn = methods.get(prop);
            if (!fn) { fn = value.bind(target); methods.set(prop, fn); }
            return fn;
          },
          set(target, prop, value) {
            const held = managed.get(target);
            if (prop === 'location' && held) { held.location.href = value; return true; }
            return Reflect.set(target, prop, value, target);
          },
          has(target, prop) { return Reflect.has(target, prop); },
          getPrototypeOf(target) { return Reflect.getPrototypeOf(target); },
          setPrototypeOf(target, proto) { return Reflect.setPrototypeOf(target, proto); },
          getOwnPropertyDescriptor(target, prop) { return Reflect.getOwnPropertyDescriptor(target, prop); },
          defineProperty(target, prop, desc) { return Reflect.defineProperty(target, prop, desc); },
          deleteProperty(target, prop) { return Reflect.deleteProperty(target, prop); },
          ownKeys(target) { return Reflect.ownKeys(target); },
          isExtensible(target) { return Reflect.isExtensible(target); },
          preventExtensions(target) { return Reflect.preventExtensions(target); },
        });
        issued.set(real, proxy); originals.set(proxy, real);
        return proxy;
      }
      // The bridge identity-checks senders against real windows; this is how it un-stands-in.
      globals.vibetopUnwrapWindow = unwrapWindow;
      // Where a browser keeps `parent`/`top`/`opener` is its own business, as with
      // `postMessage`; the same owner walk finds them, and a frozen accessor is left alone.
      // Only where the stand-ins exist at all: on a `Window.prototype` engine the hand-out is
      // already the patched window, and wrapping it would add a layer for nothing.
      // An ancestor on this very realm runs this shim itself, so its own `postMessage` translates —
      // and a page compares it (`frame.contentWindow.parent === window`), which a stand-in fails.
      // Only an ancestor: a frame or a popup held today may be on another site tomorrow. Asked
      // once per window, because WebKit writes every refusal to the console.
      const ownRealms = new WeakMap();
      function ownRealm(real) {
        if (!real || typeof real !== 'object') return false;
        if (!ownRealms.has(real)) {
          let own = false;
          try { own = !!real.document; } catch { /* another origin */ }
          ownRealms.set(real, own);
        }
        return ownRealms.get(real);
      }
      if (standIns) for (const name of ['parent', 'top', 'opener']) {
        const host = ownerOf(name);
        const accessor = host && Object.getOwnPropertyDescriptor(host, name);
        if (!accessor || typeof accessor.get !== 'function' || !accessor.configurable) {
          skipped.push('Window.' + name); continue;
        }
        const read = accessor.get;
        // Keep the accessor's own setter. On WebKit `parent`/`opener` are `[Replaceable]` — a
        // real setter that overwrites the accessor with a data property on assignment — and
        // measured there `parent` carries one (`{configurable:true, get:true, set:true}`). A
        // getter-only patch would turn `window.parent = x` from a working assignment into a
        // silent no-op (or a strict-mode throw) and, once replaced, the read must stop standing
        // in — which the native setter gives us for free: it drops this accessor entirely.
        Object.defineProperty(host, name, {
          configurable: true, enumerable: accessor.enumerable,
          get: function () { const real = read.call(this); return name !== 'opener' && ownRealm(real) ? real : standIn(real); },
          set: accessor.set,
        });
        patched.push('Window.' + name);
      }

      // 2. The way in. One read, one translation: whatever asks `event.origin` — the page's
      // handler, a framework's origin check, a diagnostics panel — gets the sender's site
      // origin, which is the currency the page's own `location` is written in.
      const eventProto = globals.MessageEvent && globals.MessageEvent.prototype;
      const origin = eventProto && Object.getOwnPropertyDescriptor(eventProto, 'origin');
      if (origin && typeof origin.get === 'function') {
        const read = origin.get;
        Object.defineProperty(eventProto, 'origin', {
          configurable: true, enumerable: origin.enumerable,
          get: function () {
            const physical = read.call(this);
            const translate = hook('vibetopMessageOrigin', globals);
            return translate ? translate(physical) : physical;
          },
        });
        patched.push('MessageEvent.origin');
      } else skipped.push('MessageEvent.origin');

      // 3. The hold. Only `message` on a window, because that is the dispatch the gate was
      // written for; every other registration reaches the browser untouched.
      const targetProto = globals.EventTarget && globals.EventTarget.prototype;
      const add = targetProto && Object.getOwnPropertyDescriptor(targetProto, 'addEventListener');
      const remove = targetProto && Object.getOwnPropertyDescriptor(targetProto, 'removeEventListener');
      // `owner` again: a bare `addEventListener('message', f)` is how most pages spell it.
      const gated = (target, type) => type === 'message' && owner(target) === windowObject;
      const captureOf = options => options === true || (!!options && options.capture === true);
      if (add && typeof add.value === 'function' && remove && typeof remove.value === 'function') {
        const nativeAdd = add.value, nativeRemove = remove.value;
        Object.defineProperty(targetProto, 'addEventListener', {
          configurable: true, enumerable: add.enumerable, writable: add.writable,
          value: function addEventListener(type, listener, options) {
            if (!gated(this, type) || (typeof listener !== 'function' && typeof (listener || {}).handleEvent !== 'function'))
              return nativeAdd.apply(this, arguments);
            return nativeAdd.call(this, type, wrapperFor(listener, captureOf(options)), options);
          },
        });
        Object.defineProperty(targetProto, 'removeEventListener', {
          configurable: true, enumerable: remove.enumerable, writable: remove.writable,
          value: function removeEventListener(type, listener, options) {
            const wrapper = gated(this, type) ? existing(listener, captureOf(options)) : null;
            if (!wrapper) return nativeRemove.apply(this, arguments);
            return nativeRemove.call(this, type, wrapper, options);
          },
        });
        patched.push('Window.message listeners');
      } else skipped.push('Window.message listeners');

      // 4. The frame this document made that the door never served. An `about:blank` or
      // `srcdoc` frame has no bundle of its own, and it stands in *this* document's origin —
      // so a `postMessage` made on its own window carries the page's site origin into a
      // browser that compares against the realm's (measured on the realm fixture 2026-12-30:
      // WebKit refuses it as `Unable to post message to http://a.source-one.test. Recipient
      // has origin https://bl-u1000-…`), and its listeners would read the realm host where
      // the page expects the site. The engine being replaced sandboxes every window the page
      // touches; this one patches where the page first touches the frame, because handing out
      // the window is the last moment the parent still owns it — and a blank frame belongs to
      // its parent's engine (`blank-frame.cjs` says as much for the engine being replaced).
      // The seams read their hooks off the window they stand on, so the three bridge answers
      // travel with the install, and the parent's bridge decides the frame's destinations.
      const prepared = new WeakSet();
      function prepare(frameWindow) {
        if (!frameWindow || prepared.has(frameWindow)) return frameWindow;
        try {
          // A served frame has the bridge (and its own bundle, installed at load); a frame
          // navigated away has a fresh window the door bannered. Neither needs this. A
          // cross-origin frame throws on the read, which is its own answer: nothing here can
          // translate a window the browser will not let this document see.
          if (/^about:(blank|srcdoc)$/.test(frameWindow.location.href) && !frameWindow.vibetopPostMessage) {
            for (const name of ['vibetopPostMessage', 'vibetopMessageOrigin', 'vibetopMessageGate'])
              if (typeof win[name] === 'function') { try { frameWindow[name] = win[name]; } catch { /* a frozen frame stays as it is */ } }
            createMessageShim({ globals: frameWindow }).patch(frameWindow);
          }
        } catch { prepared.add(frameWindow); /* unreadable, or one that refuses the install: it posts as it always did */ }
        return frameWindow;
      }
      const frameProto = globals.HTMLIFrameElement && globals.HTMLIFrameElement.prototype;
      for (const name of ['contentWindow', 'contentDocument']) {
        const accessor = frameProto && Object.getOwnPropertyDescriptor(frameProto, name);
        if (!accessor || typeof accessor.get !== 'function' || !accessor.configurable) {
          skipped.push('HTMLIFrameElement.' + name);
          continue;
        }
        const read = accessor.get;
        Object.defineProperty(frameProto, name, {
          configurable: true, enumerable: accessor.enumerable,
          get: function () {
            const value = read.call(this);
            try { prepare(name === 'contentWindow' ? value : value && value.defaultView); }
            catch { /* a frame the browser will not let this document see posts as it always did */ }
            // A frame's window is the other window this document posts to; on the stand-in
            // engine it is handed out as one, so `f.contentWindow.postMessage` translates.
            return name === 'contentWindow' ? standIn(value) : value;
          },
        });
        patched.push('HTMLIFrameElement.' + name);
      }

      // The other way a page registers the same thing. Gating it too is what keeps the first
      // message from a stranger off the page's thread — the reason `message-gate.js` exists.
      const messageHost = ownerOf('onmessage');
      const onMessage = messageHost && Object.getOwnPropertyDescriptor(messageHost, 'onmessage');
      const handlers = new WeakMap();
      if (onMessage && typeof onMessage.get === 'function' && typeof onMessage.set === 'function') {
        const read = onMessage.get, write = onMessage.set;
        Object.defineProperty(messageHost, 'onmessage', {
          configurable: true, enumerable: onMessage.enumerable,
          get: function () {
            const held = handlers.get(owner(this));
            return held ? held.original : read.call(owner(this));
          },
          set: function (handler) {
            if (typeof handler !== 'function' && handler !== null) return write.call(owner(this), handler);
            const wrapper = handler === null ? null : wrapperFor(handler, false);
            handlers.set(owner(this), {original: handler, wrapper});
            return write.call(owner(this), wrapper);
          },
        });
        patched.push('Window.onmessage');
      } else skipped.push('Window.onmessage');

      return {patched, skipped};
    }

    return {patch, invoke, hook, window: value => handOut(value), managed: value => isManaged(value)};
  }

  return {createMessageShim};
});
