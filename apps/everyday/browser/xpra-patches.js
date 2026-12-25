/**
 * Patches for xpra HTML5 client.
 * Injected via nginx sub_filter. Designed to degrade gracefully if
 * xpra's API changes — each patch is wrapped in try/catch.
 */
(function() {
  'use strict';

  // Shared client-side view zoom — Safari-style magnification of the rendered
  // canvas (same remote layout, just bigger pixels + pan), applied as a CSS
  // transform on #screen (see patch 4). getMouse (patch 1) divides click
  // coordinates by .z so taps still land correctly while magnified.
  var VIEWZOOM = { z: 1, px: 0, py: 0, min: 1, max: 6 };

  // Exposed by patch 3 (native keyboard) for the paste patch (5).
  var kbdSendChar = null, kbdSendKey = null, kbdSendText = null;
  // CJK/Unicode text awaiting a clipboard-request round-trip (served by patch 3c).
  var pendingPaste = null, pendingPasteTs = 0, PENDING_PASTE_TTL = 3000;

  // Set by patch 10 (re-claim the shared display size); called by the touch
  // layer (patch 4) for the double-tap, and by patch 10 itself for desktop
  // double-click. Null until patch 10 runs, but a gesture can only fire later.
  var claimDisplaySize = null;
  // Is anyone at this device? Replaced by patch 10, asked by patch 11.
  var userIsHere = function() { return true; };

  // 0. Suppress "leave site?" confirmation on refresh/close.
  //    Neutralise the property-based handler, then add a capture-phase
  //    beforeunload listener that stops any other handler from running and
  //    clears returnValue — the browser only shows the prompt when a handler
  //    leaves a returnValue, so this suppresses the dialog WITHOUT the old
  //    override that replaced window.addEventListener and silently dropped
  //    EVERY beforeunload registration on the page (a global side effect).
  try {
    window.onbeforeunload = null;
    Object.defineProperty(window, 'onbeforeunload', { get: function() { return null; }, set: function() {}, configurable: true });
    window.addEventListener('beforeunload', function(e) {
      e.stopImmediatePropagation();
      delete e.returnValue;
    }, true);
  } catch(e) {
    console.warn('[xpra-patches] beforeunload patch failed:', e.message);
  }

  // 1. Mouse offset fix: getMouse uses clientX/clientY (viewport coords)
  //    but the canvas may not start at (0,0). Patch to use canvas-relative coords.
  try {
    var P = XpraClient.prototype;
    var origGM = P.getMouse;
    P.getMouse = function(e) {
      var r = origGM.call(this, e);
      if (e.target && e.target.getBoundingClientRect) {
        var b = e.target.getBoundingClientRect();
        // b reflects the CSS view-zoom transform, so divide the offset by the
        // zoom factor to recover real canvas coordinates (z=1 → unchanged).
        var z = VIEWZOOM.z || 1;
        r.x = this.last_mouse_x = Math.round((e.clientX - b.left) / z * (this.scale || 1));
        r.y = this.last_mouse_y = Math.round((e.clientY - b.top) / z * (this.scale || 1));
      }
      return r;
    };
  } catch(e) {
    console.warn('[xpra-patches] getMouse patch failed:', e.message);
  }

  // 2. Scroll fix: xpra's default scroll handler accumulates wheel deltas
  //    to 120 units before sending, which makes slow trackpad scrolling
  //    unresponsive. Replace with immediate per-event dispatch.
  try {
    var P = XpraClient.prototype;
    P.on_mousescroll = function(e, win) {
      if (this.server_readonly || this.mouse_grabbed || !this.connected || (!win && this.server_is_shadow))
        return false;
      var mouse = this.getMouse(e);
      var mx = Math.round(mouse.x), my = Math.round(mouse.y);
      var modifiers = this._keyb_get_modifiers(e);
      var wid = 0, coords = [mx, my];
      if (win) {
        wid = win.wid;
        var pos = win.get_internal_geometry();
        coords.push(Math.round(mouse.x - pos.x));
        coords.push(Math.round(mouse.y - pos.y));
      }
      var norm = Utilities.normalizeWheel(e);
      var dy = norm.pixelY, dx = norm.pixelX;
      // Cap clicks per event: a fast trackpad fling reports deltas in the
      // thousands, which would burst hundreds of packets down the (possibly
      // tunneled) websocket and lag everything behind them.
      var MAX_CLICKS = 10;
      // Pixels of scroll delta per emitted wheel click. The remote Chromium
      // amplifies each click by ~3 lines, so a small divisor scrolls very
      // fast; raise it to slow the trackpad down (higher = slower).
      var PX_PER_CLICK = 45;
      // Carry the sub-notch remainder BETWEEN events. A trackpad fires ~60
      // events/sec with small deltas; the old Math.max(1,…) floored EVERY one
      // to a full notch, so most scrolling ran at the floor and PX_PER_CLICK
      // barely mattered (this is the "acceleration" — really a per-event floor
      // stacking on top of the OS trackpad accel). Accumulating the remainder
      // makes total notches strictly proportional to pixels travelled, so the
      // divisor controls speed linearly and there's no floor inflation.
      var self = this;
      function emitWheel(delta, accKey, btnNeg, btnPos) {
        if (delta === 0) return;
        self[accKey] = (self[accKey] || 0) + delta / PX_PER_CLICK;
        var n = Math.min(MAX_CLICKS, Math.abs(self[accKey]) | 0);   // whole notches ready
        if (n === 0) return;
        var btn = self[accKey] > 0 ? btnPos : btnNeg;
        self[accKey] -= (self[accKey] > 0 ? n : -n);               // keep the fraction
        self._wheelMoved = true;                                   // see the idle flush below
        for (var i = 0; i < n; i++) {
          self.send([PACKET_TYPES.button_action, wid, btn, true, coords, modifiers, []]);
          self.send([PACKET_TYPES.button_action, wid, btn, false, coords, modifiers, []]);
        }
      }
      // A NEW gesture (no idle flush still pending) starts with a clean slate for
      // the "did this gesture actually move the page?" flag.
      if (!self._wheelIdle) self._wheelMoved = false;
      emitWheel(dy, '_wheelAccY', 4, 5);
      emitWheel(dx, '_wheelAccX', 6, 7);
      // Floor while the gesture is MOVING (above); round it up once at REST (here).
      // A gesture whose WHOLE travel stays under one notch — a fine trackpad nudge,
      // a Magic Mouse — floors to zero every event and the page never moves at all
      // ("slow scrolling does nothing"). Rounding in the hot path instead would
      // overshoot and leave a NEGATIVE remainder, so the next notch would cost 1.5x
      // and steady-state speed would no longer be the tuned PX_PER_CLICK; doing it
      // once, at rest, leaves every scroll that already works bit-identical.
      //
      // Deliberately guarded by _wheelMoved: only a gesture that emitted NOTHING is
      // rescued. Flushing after a normal scroll would add a notch ~120ms after the
      // user stopped, which reads as the page drifting on its own.
      //
      // FLUSH_MIN is half a notch (~22px). Lower is tempting but wrong: the remote
      // Chromium amplifies one click to ~3 lines, so a 9px twitch would become a
      // visible jump. Under the threshold the remainder is KEPT, so genuinely slow
      // scrolling still accumulates across events exactly as it does today.
      var IDLE_MS = 120, FLUSH_MIN = 0.5;
      clearTimeout(self._wheelIdle);
      self._wheelIdle = setTimeout(function() {
        self._wheelIdle = null;
        if (self._wheelMoved) return;                 // the gesture already scrolled
        var ay = self._wheelAccY || 0, ax = self._wheelAccX || 0, btn = null;
        if (Math.abs(ay) >= FLUSH_MIN && Math.abs(ay) >= Math.abs(ax)) {
          btn = ay > 0 ? 5 : 4; self._wheelAccY = 0;
        } else if (Math.abs(ax) >= FLUSH_MIN) {
          btn = ax > 0 ? 7 : 6; self._wheelAccX = 0;
        }
        if (btn === null) return;                     // under the bar — keep carrying
        self.send([PACKET_TYPES.button_action, wid, btn, true, coords, modifiers, []]);
        self.send([PACKET_TYPES.button_action, wid, btn, false, coords, modifiers, []]);
      }, IDLE_MS);
      e.preventDefault();
      return false;
    };
  } catch(e) {
    console.warn('[xpra-patches] scroll patch failed:', e.message);
  }

  // 3. Mobile keyboard — receive keystrokes from the parent desktop's keyboard
  //    button and forward them to the remote. The button + native <input> live
  //    in the TOP-LEVEL desktop page (landing/desktop.html), not here: iOS only
  //    raises the keyboard when you tap a real input directly, and a tap on an
  //    input inside this xpra page never reliably opened it (the canvas, xpra,
  //    and our own touch handlers all interfere — whereas a plain input in the
  //    top-level shell works, like the Notes app). The parent posts each typed
  //    character/key here; we dispatch it as a synthetic key event (xpra reads
  //    event.code/key/keyCode; its handlers don't check isTrusted).
  try {
    // Backstop only: the PRIMARY hide is the nginx sub_filter CSS in
    // browser/nginx/browser.conf (+ `keyboard = false` in default-settings.txt),
    // both of which apply even if THIS file fails to load — which it did once,
    // 404'd from the wrong web root after the /opt move, leaving the OSK visible.
    var css = document.createElement('style');
    css.textContent = '.simple-keyboard{display:none!important}';   // hide xpra's drawn keyboard
    document.head.appendChild(css);

    var sendKey = function(key, code, keyCode, shift) {
      ['keydown', 'keyup'].forEach(function(type) {
        document.dispatchEvent(new KeyboardEvent(type, {
          key: key, code: code || '', keyCode: keyCode || 0, which: keyCode || 0,
          shiftKey: !!shift, bubbles: true, cancelable: true
        }));
      });
    };
    var sendChar = function(ch) {   // ASCII only; non-ASCII goes via sendText (clipboard)
      var code = '', kc = ch.charCodeAt(0), shift = false, up = ch.toUpperCase();
      if (ch >= 'a' && ch <= 'z')      { code = 'Key' + up;  kc = up.charCodeAt(0); }
      else if (ch >= 'A' && ch <= 'Z') { code = 'Key' + ch;  kc = ch.charCodeAt(0); shift = true; }
      else if (ch >= '0' && ch <= '9') { code = 'Digit' + ch; kc = ch.charCodeAt(0); }
      else if (ch === ' ')             { code = 'Space'; kc = 32; }
      // Other ASCII symbols: leave code empty; xpra maps them from event.key.
      sendKey(ch, code, kc, shift);
    };
    var SPECIAL = { Enter: [13], Tab: [9], Backspace: [8], Escape: [27],
                    ArrowUp: [38], ArrowDown: [40], ArrowLeft: [37], ArrowRight: [39] };
    // Committed text runs (from the desktop shell's #kbd-input, read-and-clear).
    // ASCII types through the proven per-char key-event path. Non-ASCII (CJK from a
    // pinyin IME, emoji, accented Latin) CANNOT be typed as key events — the X
    // keymap has no keysym for it and the xpra server silently drops unmapped keys
    // (server keyboard.py: `if keycode >= 0`), which is the real reason "Chinese
    // types nothing". Inject it via the remote clipboard + one synthetic Ctrl+V —
    // the Unicode-clean mechanism the Mac Cmd+V paste path already uses. Accepted
    // side effect: the REMOTE clipboard then holds that text (that's what a paste
    // is); the local iOS clipboard is untouched (the token flows client->server).
    var ASCII_RE = /^[\x20-\x7e]*$/;
    var typeRun = function(s) {
      if (ASCII_RE.test(s)) { for (var i = 0; i < s.length; i++) sendChar(s.charAt(i)); return; }
      var c = window.client;
      if (!c || !c.connected || !c.send_clipboard_token) {
        console.warn('[xpra-patches] text inject: no client/clipboard'); return;
      }
      if (!c.topwindow) {   // same requirement as xpra's own tablet input (index.html:1029)
        // Fail LOUD (a silent per-char fallback types nothing for CJK). c.warn is
        // relayed to the SERVER journal, so this is diagnosable without the device.
        try { if (c.warn) c.warn('[vibetop] text inject: no top window'); } catch (e2) {}
        console.warn('[xpra-patches] text inject: no top window'); return;
      }
      try {
        // The token CARRIES the UTF-8 data: the server caches it and claims the X
        // CLIPBOARD selection, so the remote paste is answered server-side (no
        // navigator.clipboard round-trip). pendingPaste + patch 3c cover the case
        // where Chromium requests a target the token didn't wrap.
        pendingPaste = s; pendingPasteTs = Date.now();
        c.clipboard_buffer = s;              // keep client state consistent
        c.send_clipboard_token(s);
        // DIRECT key-action packets, never synthetic KeyboardEvents: swap_keys is
        // TRUE on iPad ("MacIntel") and would rewrite Control->Meta. Release carries
        // [] so Control isn't left logically held (else a following click = Ctrl+click).
        c.send(["key-action", c.topwindow, "v", true,  ["control"], 118, "v", 86, 0]);
        c.send(["key-action", c.topwindow, "v", false, [],          118, "v", 86, 0]);
      } catch (err) {
        console.warn('[xpra-patches] text inject failed:', err.message);
      }
    };
    var sendText = function(text) {
      if (!text) return;
      // Split Tab/Enter out so a committed/pasted run with newlines still works.
      var parts = String(text).split(/(\r\n|\n|\r|\t)/);
      for (var p = 0; p < parts.length; p++) {
        var seg = parts[p];
        if (!seg) continue;
        if (seg === '\t') sendKey('Tab', 'Tab', 9);
        else if (seg === '\n' || seg === '\r' || seg === '\r\n') sendKey('Enter', 'Enter', 13);
        else typeRun(seg);
      }
    };
    window.addEventListener('message', function(e) {
      var d = e.data; if (!d || !d.type) return;
      if (d.type === 'kbd-char' && typeof d.ch === 'string') sendChar(d.ch);           // legacy shell
      else if (d.type === 'kbd-text' && typeof d.text === 'string') sendText(d.text);   // new read-and-clear shell
      else if (d.type === 'kbd-key' && SPECIAL[d.key]) sendKey(d.key, d.key, SPECIAL[d.key][0]);
    });
    kbdSendChar = sendChar; kbdSendKey = sendKey; kbdSendText = sendText;   // for the paste patch (5)
  } catch(e) {
    console.warn('[xpra-patches] keyboard patch failed:', e.message);
  }

  // 3c. Answer a remote paste's clipboard-request from our pending injected text
  //     (CJK/Unicode). Normally the token (typeRun) carries the data and the
  //     server answers the paste entirely server-side; this covers the case where
  //     Chromium requests a target the token didn't wrap, whose stock handler
  //     hits navigator.clipboard.read() — blocked on iOS outside a user gesture.
  //     MUST wrap the PROTOTYPE: init_packet_handlers() captures
  //     this._process_clipboard_request into the dispatch map at client init, and
  //     we run before the client is constructed, so this wrapper is what's captured
  //     (an instance-level wrap installed later would never be consulted).
  try {
    var CRP = XpraClient.prototype;
    var origClipReq = CRP._process_clipboard_request;
    CRP._process_clipboard_request = function(packet) {
      if (pendingPaste && packet && packet[2] === 'CLIPBOARD' &&
          (Date.now() - pendingPasteTs) < PENDING_PASTE_TTL) {
        // send_clipboard_string(request_id, selection, text, datatype); never ''
        // (that sends clipboard-contents-none).
        this.send_clipboard_string(packet[1], packet[2], pendingPaste, 'UTF8_STRING');
        return;
      }
      return origClipReq.apply(this, arguments);
    };
  } catch(e) {
    console.warn('[xpra-patches] clipboard-request patch failed:', e.message);
  }

  // 4. Mobile zoom — Safari-style pinch magnification.
  //    The parent desktop disables iOS's own pinch-zoom, so we implement it
  //    here as a CSS transform on #screen: the remote layout is UNCHANGED
  //    (no font/zoom keystrokes to Chromium), we just magnify the rendered
  //    canvas and let the user pan around it — exactly how Safari zooms a page.
  //    Purely client-side; the remote never sees it. Pinch out to zoom, pinch
  //    back to return to 1× — no on-screen zoom buttons.
  try {
    var screenElGet = function() { return document.getElementById('screen'); };

    // Apply the current zoom/pan as a CSS transform on #screen, clamping the
    // pan so the magnified canvas can't be dragged off the viewport.
    var applyZoom = function() {
      var s = screenElGet(); if (!s) return;
      var vw = window.innerWidth, vh = window.innerHeight;
      var minPx = vw * (1 - VIEWZOOM.z), minPy = vh * (1 - VIEWZOOM.z);
      VIEWZOOM.px = Math.min(0, Math.max(minPx, VIEWZOOM.px));
      VIEWZOOM.py = Math.min(0, Math.max(minPy, VIEWZOOM.py));
      s.style.transformOrigin = '0 0';
      s.style.transform = VIEWZOOM.z === 1 ? '' :
        'translate(' + VIEWZOOM.px + 'px,' + VIEWZOOM.py + 'px) scale(' + VIEWZOOM.z + ')';
    };
    // Zoom to newZ while keeping the content point under (cx,cy) stationary.
    var zoomAt = function(cx, cy, newZ) {
      newZ = Math.max(VIEWZOOM.min, Math.min(VIEWZOOM.max, newZ));
      var contentX = (cx - VIEWZOOM.px) / VIEWZOOM.z;
      var contentY = (cy - VIEWZOOM.py) / VIEWZOOM.z;
      VIEWZOOM.px = cx - contentX * newZ;
      VIEWZOOM.py = cy - contentY * newZ;
      VIEWZOOM.z = newZ;
      applyZoom();
    };
    var zoomReset = function() { VIEWZOOM.z = 1; VIEWZOOM.px = 0; VIEWZOOM.py = 0; applyZoom(); };
    var midpoint = function(t) {
      return { x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 };
    };
    // Orientation flips invalidate the pan math — reset to 1x.
    window.addEventListener('orientationchange', zoomReset);

    // --- Unified touch handling: pinch-zoom, drag-pan/scroll, tap-click ---
    // Registered on window in CAPTURE phase so we run BEFORE xpra's own touch
    // handlers on #screen (which would otherwise translate every touch into a
    // mousedown+drag, breaking scroll and treating swipes as text-selection).
    //
    // We take over all touch events on the screen entirely:
    //   - 2 fingers → pinch magnifies the view (CSS transform, no remote zoom)
    //   - 1 finger drag, zoomed in → pan the magnified view
    //   - 1 finger drag, at 1x → wheel events sent to remote (scroll the page)
    //   - 1 finger, no movement → click at the touch point (the native keyboard
    //     is raised separately by the desktop shell's ⌨ button)
    //
    // xpra's wheel and mouse handlers on #screen forward synthetic events to
    // the remote just fine (its forwarders don't check event.isTrusted).
    // xpra attaches its wheel/mouse listeners to the <canvas> inside #screen,
    // not to the wrapper. Wheel/mouse events don't propagate down to children,
    // so we must dispatch directly on the canvas for xpra to forward them.
    var canvasGet = function() {
      var s = screenElGet();
      return s ? s.querySelector('canvas') : null;
    };
    var dist2 = function(t) {
      var dx = t[0].clientX - t[1].clientX, dy = t[0].clientY - t[1].clientY;
      return Math.sqrt(dx * dx + dy * dy);
    };
    var TAP_PX = 10;
    // SCROLL_TICK: pixels of finger travel per emitted wheel event. The remote
    // Chromium amplifies each wheel deltaY by ~3 lines (Chrome's default), so
    // dividing the raw finger delta keeps page scroll close to finger speed.
    // Higher value = slower scroll relative to finger.
    var SCROLL_TICK = 33;
    var touch = { mode: null, sx: 0, sy: 0, lx: 0, ly: 0, pinch: 0, accum: 0, accumX: 0 };
    var lastTapTs = 0, lastTapX = 0, lastTapY = 0;   // double-tap → re-claim size (patch 10)
    var fireWheel = function(x, y, dx, dy) {
      var c = canvasGet(); if (!c) return;
      c.dispatchEvent(new WheelEvent('wheel', {
        clientX: x, clientY: y, deltaX: dx, deltaY: dy, deltaMode: 0,
        bubbles: true, cancelable: true
      }));
    };
    var fireTap = function(x, y) {
      var c = canvasGet(); if (!c) return;
      var opts = { clientX: x, clientY: y, button: 0, buttons: 1,
                   bubbles: true, cancelable: true };
      c.dispatchEvent(new MouseEvent('mousedown', opts));
      opts.buttons = 0;
      c.dispatchEvent(new MouseEvent('mouseup', opts));
      c.dispatchEvent(new MouseEvent('click', opts));
    };

    window.addEventListener('touchstart', function(e) {
      if (e.touches.length === 2) {
        touch.mode = 'pinch';
        touch.pinch = dist2(e.touches);
        e.preventDefault(); e.stopPropagation();
      } else if (e.touches.length === 1) {
        var t = e.touches[0];
        touch.mode = null;            // undecided: tap vs scroll
        touch.sx = touch.lx = t.clientX;
        touch.sy = touch.ly = t.clientY;
        touch.accum = 0; touch.accumX = 0;
        e.preventDefault(); e.stopPropagation();
      }
    }, { passive: false, capture: true });

    window.addEventListener('touchmove', function(e) {
      if (touch.mode === 'pinch' && e.touches.length === 2) {
        e.preventDefault(); e.stopPropagation();
        // Continuous magnification anchored at the pinch midpoint, like Safari.
        var d = dist2(e.touches);
        if (touch.pinch > 0) {
          var mid = midpoint(e.touches);
          zoomAt(mid.x, mid.y, VIEWZOOM.z * (d / touch.pinch));
        }
        touch.pinch = d;
      } else if (e.touches.length === 1) {
        var t = e.touches[0];
        e.preventDefault(); e.stopPropagation();
        if (touch.mode === null) {
          if (Math.abs(t.clientY - touch.sy) > TAP_PX ||
              Math.abs(t.clientX - touch.sx) > TAP_PX) {
            touch.mode = 'scroll';
          }
        }
        if (touch.mode === 'scroll') {
          var ddx = t.clientX - touch.lx, ddy = t.clientY - touch.ly;
          touch.lx = t.clientX; touch.ly = t.clientY;
          if (VIEWZOOM.z > 1.001) {
            // Magnified: pan the view, canvas following the finger (grab-pan).
            VIEWZOOM.px += ddx; VIEWZOOM.py += ddy;
            applyZoom();
          } else {
            // At 1x: scroll the remote page on both axes (finger UP → page
            // scrolls DOWN; finger LEFT → scrolls RIGHT). Accumulate raw pixels
            // and emit one SCROLL_TICK-sized wheel event per tick so speed
            // tracks the finger (xpra/Chromium amplify each wheel event).
            touch.accum  += -ddy;
            touch.accumX += -ddx;
            while (touch.accum >= SCROLL_TICK)  { fireWheel(t.clientX, t.clientY, 0,  SCROLL_TICK); touch.accum  -= SCROLL_TICK; }
            while (touch.accum <= -SCROLL_TICK) { fireWheel(t.clientX, t.clientY, 0, -SCROLL_TICK); touch.accum  += SCROLL_TICK; }
            while (touch.accumX >= SCROLL_TICK) { fireWheel(t.clientX, t.clientY,  SCROLL_TICK, 0); touch.accumX -= SCROLL_TICK; }
            while (touch.accumX <= -SCROLL_TICK){ fireWheel(t.clientX, t.clientY, -SCROLL_TICK, 0); touch.accumX += SCROLL_TICK; }
          }
        }
      }
    }, { passive: false, capture: true });

    window.addEventListener('touchend', function(e) {
      e.preventDefault(); e.stopPropagation();
      if (e.touches.length === 0) {
        if (touch.mode === null) {
          // A tap (no movement). If it's the SECOND quick tap near the first,
          // it's a double-tap → re-claim the shared display for this device
          // (patch 10). The tap still fires to the remote as before — we only
          // ADD the re-claim, so ordinary tapping is unchanged.
          var tnow = e.timeStamp || 0;
          if (tnow - lastTapTs < 400 &&
              Math.abs(touch.sx - lastTapX) < 28 && Math.abs(touch.sy - lastTapY) < 28) {
            if (claimDisplaySize) claimDisplaySize();
            lastTapTs = 0;                              // consume — a 3rd tap starts fresh
          } else {
            lastTapTs = tnow; lastTapX = touch.sx; lastTapY = touch.sy;
          }
          fireTap(touch.sx, touch.sy);
        }
        touch.mode = null;
      } else if (e.touches.length === 1 && touch.mode === 'pinch') {
        // One finger lifted during pinch — switch to scroll mode using the
        // remaining finger, no tap on its eventual release.
        var t = e.touches[0];
        touch.mode = 'scroll';
        touch.sx = touch.lx = t.clientX;
        touch.sy = touch.ly = t.clientY;
        touch.accum = 0; touch.accumX = 0;
      }
    }, { passive: false, capture: true });

    window.addEventListener('touchcancel', function() {
      touch.mode = null;
    }, { passive: true, capture: true });
    // No on-screen zoom buttons — pinch to magnify, pinch back / orientation
    // flip to return to 1×.
  } catch(e) {
    console.warn('[xpra-patches] zoom patch failed:', e.message);
  }

  // 5. Paste on non-Mac. xpra uses Meta as its clipboard modifier on macOS but
  //    Control elsewhere, routed through the browser's `paste` event — which is
  //    unreliable on Windows (Cmd+V works on Mac, Ctrl+V often doesn't). On
  //    non-Mac we intercept Ctrl+V, read the local clipboard, and type it into
  //    the remote as key events. The working Mac Cmd+V path is left untouched.
  try {
    var isMacP = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
    if (!isMacP) {
      window.addEventListener('keydown', function(e) {
        if (!(e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'v' || e.key === 'V'))) return;
        if (!navigator.clipboard || !navigator.clipboard.readText || !kbdSendChar) return;
        e.preventDefault(); e.stopPropagation();   // block xpra's own (failing) handling
        navigator.clipboard.readText().then(function(text) {
          if (!text) return;
          // sendText handles ASCII (per-char keys), non-ASCII (remote clipboard +
          // Ctrl+V — so pasted CJK works too), and \n->Enter / \t->Tab.
          if (kbdSendText) { kbdSendText(text); return; }
          text = text.replace(/\r\n/g, '\n');
          for (var i = 0; i < text.length; i++) {
            var ch = text.charAt(i);
            if (ch === '\n' || ch === '\r') kbdSendKey('Enter', 'Enter', 13);
            else if (ch === '\t') kbdSendKey('Tab', 'Tab', 9);
            else kbdSendChar(ch);
          }
        }).catch(function() {});
      }, true);   // capture: run before xpra's document-level keydown
    }
  } catch(e) {
    console.warn('[xpra-patches] paste patch failed:', e.message);
  }

  // 6. Auto-reconnect — never leave the user stranded on xpra's disconnect
  //    screen. xpra's built-in reconnect only fires for *abnormal* WS close
  //    codes (1006, 1008, ...); a *clean* close (1000 — iOS suspending a
  //    backgrounded tab, or the server's ping-timeout eviction) does NOT
  //    reconnect, so the "connection lost" page sticks. We listen for xpra's
  //    own connection-lost / connection-established events (dispatched on
  //    document): on lost, schedule a reload of /browser/ (reconnects fresh —
  //    the remote session and its windows are untouched); if established fires
  //    first, xpra's own reconnect won, so cancel. A reload is deferred while
  //    the tab is hidden (no point reconnecting a backgrounded tab — retry when
  //    it's shown again), and an 8s floor via sessionStorage prevents a reload
  //    loop when the server is genuinely down. Mirrors the ttyd reconnect guard.
  try {
    var RECON_KEY = 'xpra-recon-ts';
    var reconLost = false, reconTimer = null;
    var armReload = function() {
      if (reconTimer) return;
      reconTimer = setTimeout(function() {
        reconTimer = null;
        if (!reconLost) return;             // reconnected in the meantime
        if (document.hidden) return;        // wait for foreground (retried on show)
        var now = Date.now(), last = +(sessionStorage.getItem(RECON_KEY) || 0);
        if (now - last < 8000) return;      // floor: don't reload-loop if down
        sessionStorage.setItem(RECON_KEY, String(now));
        window.location.reload();
      }, 2500);                             // let xpra's own reconnect win first
    };
    var cancelReload = function() {
      reconLost = false;
      if (reconTimer) { clearTimeout(reconTimer); reconTimer = null; }
    };
    document.addEventListener('connection-lost', function() { reconLost = true; armReload(); });
    document.addEventListener('connection-established', cancelReload);
    document.addEventListener('visibilitychange', function() {
      if (!document.hidden && reconLost) armReload();
    });
  } catch(e) {
    console.warn('[xpra-patches] reconnect patch failed:', e.message);
  }

  // 7. Force the server to re-apply our keymap on every (re)connect — fixes
  //    "a new computer can't type in the Browser (mouse works)". The HTML5
  //    client sends ["keymap-changed", {keymap}, false] on connect; that
  //    trailing `false` is the server's `force` flag. xpra's long-lived
  //    start-desktop session keeps the keyboard config from the FIRST client
  //    that ever connected, and since every HTML5 client hashes to the same
  //    keymap, a later client (a different computer/session) matches and is
  //    "skipped" (server log: "keyboard mapping already configured (skipped)").
  //    Its keystrokes are then translated against the stale config and dropped —
  //    mouse forwards fine, typing does nothing. We flip the flag to true so the
  //    server re-applies the keymap for whoever is connecting. send() takes the
  //    packet as arguments[0]; we only touch keymap-changed packets.
  try {
    var KSP = XpraClient.prototype;
    var origKSend = KSP.send;
    KSP.send = function() {
      try {
        var pkt = arguments[0];
        if (pkt && pkt[0] === 'keymap-changed') {
          if (pkt.length > 2) pkt[2] = true; else pkt.push(true);
        }
      } catch (e) {}
      return origKSend.apply(this, arguments);
    };
  } catch(e) {
    console.warn('[xpra-patches] keymap-force patch failed:', e.message);
  }

  // 8. Re-grab keyboard focus when the desktop switches BACK to the Browser.
  //    The Browser iframe stays loaded (display:none) while another app is
  //    active, so on switch-back the shell only does iframe.focus() + posts
  //    {type:'vibetop:active', active:'browser'} — that does NOT restore focus to
  //    xpra's keyboard-capture element (#pasteboard), so the mouse works but
  //    typing does nothing until a full refresh. (A fresh load works because xpra
  //    focuses itself on connect; a flapping/reconnecting WS used to re-focus on
  //    each reconnect and mask this — once the connection is stable, the bug
  //    shows.) On activation, focus #pasteboard (deferred a tick: the iframe was
  //    just un-hidden) so keystrokes flow again.
  try {
    var refocusKbd = function() {
      try {
        window.focus();
        var el = document.getElementById('pasteboard') ||
                 document.querySelector('#screen canvas') || document.body;
        if (el && el.focus) el.focus();
      } catch (e) {}
    };
    window.addEventListener('message', function(e) {
      // focused === false means "you are on screen" (window mode pumps every
      // VISIBLE window with its own id), not "you are the focused app". Taking
      // the keyboard on that is how a merely-visible Browser window stole it
      // from the app the user was clicking in. Absent means focused: an older
      // shell sends no flag and must keep working.
      if (e.data && e.data.type === 'vibetop:active' && e.data.active === 'browser' &&
          e.data.focused !== false) {
        setTimeout(refocusKbd, 0);
        setTimeout(refocusKbd, 150);   // again after layout/visibility settle
      }
    });
    // Any mouse click inside the Browser page must ALSO restore key capture.
    // xpra's own jQuery mousedown handler returns false (preventDefault), so a
    // click on the canvas never performs the browser's default focus transfer —
    // once top-level focus drifted to the parent shell (a taskbar click on the
    // already-active Browser, opening/closing the Start menu, a reconnect reload
    // while the parent held focus), clicking the page can't bring typing back:
    // the mouse still works (forwarding doesn't need focus) but keys target the
    // parent document. Re-focus #pasteboard after every non-touch pointerdown
    // (deferred so xpra's own handling of the event is untouched; touch input
    // rides xdotool and doesn't need this).
    window.addEventListener('pointerdown', function(ev) {
      if (ev.pointerType === 'touch') return;
      setTimeout(refocusKbd, 0);
    }, true);
    // After a (re)connect: a patch-6 reload can finish while the parent shell
    // holds focus, leaving xpra's own autofocus in an unfocused frame.
    document.addEventListener('connection-established', function() { setTimeout(refocusKbd, 150); });
  } catch(e) {
    console.warn('[xpra-patches] refocus patch failed:', e.message);
  }

  // 9. Dismiss the desktop's Start menu when the user clicks into the Browser.
  //    While the menu is open the shell lays a transparent scrim over apps so a
  //    click closes it — but xpra renders into a GPU-composited <canvas>, so the
  //    click reaches THIS iframe instead of the scrim (normal-HTML apps like Home
  //    Service are caught by the scrim fine). We run inside the iframe and always
  //    see the click, so tell the parent to close the menu. Capture phase, so it
  //    fires even if xpra consumes the event.
  try {
    var menuOpen = false;
    window.addEventListener('message', function(e) {
      if (e.data && e.data.type === 'vibetop:menu-open') menuOpen = !!e.data.open;
    });
    window.addEventListener('pointerdown', function(ev) {
      try { (window.top || window.parent).postMessage({ type: 'vibetop:dismiss-menu' }, '*'); } catch (e) {}
      // If the menu is open, CONSUME this click so it only dismisses the menu and
      // doesn't also act on the remote — matching how the scrim eats the dismiss-
      // click for other apps. Reset locally so a lost close-notification can
      // swallow at most this one click (never makes the Browser unclickable).
      if (menuOpen) { menuOpen = false; ev.preventDefault(); ev.stopPropagation(); }
    }, true);
  } catch(e) {
    console.warn('[xpra-patches] menu-dismiss patch failed:', e.message);
  }

  // 10. The display follows the device in use. (Until v1.38.250 you had to ask for
  //     it with a double-click / double-tap, which still works.) The Browser is a SINGLE shared xpra
  //     display (start-desktop :99), so its resolution belongs to whichever
  //     client connected/resized last: when the phone connects it advertises
  //     its small viewport and the display shrinks for EVERYONE, incl. the
  //     desktop — and xpra's _screen_resized() re-sends only when THIS client's
  //     container actually changed, so the desktop (whose window didn't change)
  //     can't get its resolution back on its own. This is the Browser analogue
  //     of the Terminal's double-click "claim the shape" (a shared PTY/display
  //     can only be one size; the other device sees it until IT re-claims).
  //
  //     So the first press, key or return on a device whose size it is not claims
  //     it. The claim: bust _screen_resized's no-op guard (desktop_width=-1) then
  //     call it, which sends configure_display with our real container size →
  //     the server RANDR-resizes the display to match. We re-claim ONLY when
  //     the display size DIFFERS from our viewport (either direction — the
  //     desktop grows it back, the phone shrinks it; detected from the largest
  //     mapped window's w/h, which tracks the display in start-desktop mode), so
  //     an ordinary double-click/tap doesn't spam server resizes. We never
  //     preventDefault the mouse path, so the double-click still reaches the
  //     remote (word select etc. keep working).
  try {
    var CLAIM_TOL = 40;   // px slack: ignore decoration/rounding differences
    // Does the shared display size differ from THIS client's viewport? True in
    // EITHER direction: the desktop wants to GROW it back (a phone shrank it),
    // the phone wants to SHRINK it (the desktop grew it) — so we compare
    // absolute difference, not just "smaller". The largest mapped window's w/h
    // tracks the display in start-desktop mode.
    var displayMismatch = function(c) {
      var maxW = 0, maxH = 0, id, w;
      for (id in c.id_to_window) {
        w = c.id_to_window[id];
        if (!w) continue;
        if (w.w > maxW) maxW = w.w;
        if (w.h > maxH) maxH = w.h;
      }
      if (!maxW) return false;                       // nothing mapped yet
      return Math.abs(maxW - c.container.clientWidth)  > CLAIM_TOL ||
             Math.abs(maxH - c.container.clientHeight) > CLAIM_TOL;
    };
    var claimSize = function() {
      var c = window.client;
      if (!c || !c.connected || !c.container || !c.container.clientWidth) return;   // hidden: we have no size
      if (window.__vtClaimShape) window.__vtClaimShape();   // re-assert THIS device's shape too
      if (!displayMismatch(c)) return;               // already our size → no-op
      c.desktop_width = -1; c.desktop_height = -1;   // bust _screen_resized's guard
      try { c._screen_resized(); } catch (e) {}      // re-send our size → server RANDR
    };
    claimDisplaySize = claimSize;                    // let the touch layer re-claim too
    // WHO MAY CLAIM, AND WHEN. Only something the user did on THIS device: two
    // screens that are merely both on must never take turns. A deploy or a dropped
    // socket reconnects every open tab, and an idle desktop at home used to win the
    // display (and restart Chromium in its shape) under the phone in the user's hand.
    // (xpra announces its own size on connect, which we leave alone: the next touch
    // on the device in use takes it back. The restart is what must not happen.)
    // The shell and this page both stamp the last touch in the tab's sessionStorage;
    // no stamp at all is a tab that was just opened, which is also a person.
    var RECENT_INPUT = 120000;
    var stampAt = 0;
    var noteInput = function() {
      if (Date.now() - stampAt < 5000) return;
      stampAt = Date.now();
      try { sessionStorage.setItem('vt-input-at', String(stampAt)); } catch (e) {}
    };
    userIsHere = function() {
      if (document.hidden) return false;
      try {
        var at = +(sessionStorage.getItem('vt-input-at') || 0);
        return !at || Date.now() - at < RECENT_INPUT;
      } catch (e) { return true; }
    };
    // At most one claim every 3s: the resize is a round trip, and until it lands the
    // display still looks wrong. A key held down must not send thirty. If the display
    // cannot take our size at all, ask again only every 30s.
    var claimedAt = 0, claimedFor = '';
    var sizeKey = function(c) {
      var m = c.container.clientWidth + 'x' + c.container.clientHeight;
      for (var id in c.id_to_window) { var w = c.id_to_window[id]; if (w) m += ',' + w.w + 'x' + w.h; }
      return m;
    };
    var followMe = function() {
      var c = window.client;
      if (!c || !c.connected || !c.container || !c.container.clientWidth) return;
      if (Date.now() - claimedAt < 3000 || !displayMismatch(c)) return;
      var key = sizeKey(c);
      if (key === claimedFor && Date.now() - claimedAt < 30000) return;
      claimedAt = Date.now(); claimedFor = key;
      claimSize();
    };
    ['pointerdown', 'keydown', 'wheel'].forEach(function(t) {
      window.addEventListener(t, function(ev) {
        if (ev.isTrusted === false) return;          // our own synthetic keys (patch 3)
        noteInput(); followMe();
      }, { capture: true, passive: true });
    });
    // Coming back to it: the app switched to, or the phone unlocked on it. After a
    // beat, because the frame has no size until it is laid out.
    var onScreen = true;
    window.addEventListener('message', function(e) {
      if (!e.data || e.data.type !== 'vibetop:active') return;
      var mine = e.data.focused !== false &&
                 (e.data.active === 'browser' || e.data.active === 'x11launcher');
      var arrived = mine && !onScreen;
      onScreen = mine;
      if (arrived) setTimeout(followMe, 250);
    });
    document.addEventListener('visibilitychange', function() {
      if (!document.hidden && onScreen) setTimeout(followMe, 250);
    });
    window.__vtFollow = { followMe: followMe, userIsHere: userIsHere };   // test hook
    // Detect the double-click from pointer timing (capture phase, never
    // preventDefault) so it's independent of how xpra/jQuery handle the mouse.
    var lastTs = 0, lastX = 0, lastY = 0;
    window.addEventListener('pointerdown', function(ev) {
      if (ev.pointerType === 'touch') return;        // desktop mouse only
      var now = ev.timeStamp || 0;
      if (now - lastTs < 400 && Math.abs(ev.clientX - lastX) < 12 && Math.abs(ev.clientY - lastY) < 12) {
        claimSize();
        lastTs = 0;                                  // consume — a 3rd click isn't a 2nd claim
      } else {
        lastTs = now; lastX = ev.clientX; lastY = ev.clientY;
      }
    }, true);
  } catch(e) {
    console.warn('[xpra-patches] size-claim patch failed:', e.message);
  }

  // 11. Device shape-claim. Browser page ONLY (this file is also injected into
  //     /x11-display/, which must not reshape). On a (re)connect with someone
  //     at this device (patch 10), tell the manager the SHAPE this device wants — mobile for touch, desktop otherwise
  //     — via POST /api/browser/shape. The manager respawns the host Chromium with
  //     a mobile UA + touch for a phone (sites serve their real phone layout, sized
  //     to the screen — no more desktop-page-crammed-on-a-phone) or desktop flags
  //     for a computer, from the SAME profile so tabs/logins follow across devices.
  //     Idempotent server-side (changed:false = no-op when already that shape).
  try {
    if (location.pathname.indexOf('/browser') === 0) {
      var IS_TOUCH_DEV = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      var claimShape = function() {
        try {
          fetch('/api/browser/shape', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shape: IS_TOUCH_DEV ? 'mobile' : 'desktop' })
          }).catch(function() {});
        } catch (e) {}
      };
      var claimOnConnect = function() { if (userIsHere()) claimShape(); };
      document.addEventListener('connection-established', claimOnConnect);
      window.__vtClaimShape = claimShape;   // patch 10's re-claim gesture asserts shape too
      claimOnConnect();                     // and once now (idempotent) in case we're already connected
    }
  } catch(e) {
    console.warn('[xpra-patches] shape patch failed:', e.message);
  }

  // 12. Repaint on wake/activate — fixes "Browser stays black after long idle
  //     until you click it". The app is a <canvas> painted ONLY when the server
  //     sends damage; a long-idle page loses its canvas backing store (GPU
  //     eviction while hidden/occluded/screen-off) and an idle remote desktop
  //     produces no damage, so the canvas stays black until the first click
  //     reaches the server and generates some. Stock xpra only refreshes on
  //     visibilitychange (client.resume()), which misses the paths we actually
  //     idle through: monitor sleep usually keeps visibilityState 'visible',
  //     and the shell switching apps toggles the iframe display:none with no
  //     visibility event at all. Ask the server for a full buffer refresh on
  //     every wake-ish signal: visibility-restore, window focus, pageshow, the
  //     shell's vibetop:active activation, and a timer-gap watchdog (system
  //     sleep stalls our interval; the gap on resume is the wake signal the
  //     browser never gives us). Throttled — a refresh is a full-screen encode.
  //
  //     BUT NOT ON EVERY SWITCH. A server refresh is a full-screen encode and
  //     it SHOWS: the user (2026-09-11) — "every time I click another window
  //     and click back, the browser flashes, very annoying". A canvas that was
  //     off screen for a few seconds is intact; only a LONG absence loses the
  //     backing store. So a return after less than LONG_AWAY gets a local
  //     recomposite (a transform nudge — nothing on the wire, nothing on
  //     screen), and only a return after a long absence, a pageshow, or the
  //     watchdog's sleep gap asks the server.
  try {
    var lastRefresh = 0, awayAt = 0;
    var LONG_AWAY = 30000;
    var forceRepaint = function() {
      var c = window.client;
      if (!c || !c.connected) return;
      var now = Date.now();
      if (now - lastRefresh < 3000) return;
      lastRefresh = now;
      try { c.resume(); } catch (e) {}   // per-window resume + buffer-refresh(q100) + redraw
    };
    var nudge = function() {
      try {
        var s = screenElGet(), cs = s ? s.querySelectorAll('canvas') : [];
        for (var i = 0; i < cs.length; i++) cs[i].style.transform = 'translateZ(0)';
        requestAnimationFrame(function() { for (var j = 0; j < cs.length; j++) cs[j].style.transform = ''; });
      } catch (e) {}
    };
    var away = function() { if (!awayAt) awayAt = Date.now(); };
    var back = function() {
      var gone = awayAt ? Date.now() - awayAt : 0;
      awayAt = 0;
      if (gone >= LONG_AWAY) forceRepaint(); else nudge();
    };
    window.__xpraWake = { back: back, away: away, LONG_AWAY: LONG_AWAY, forceRepaint: forceRepaint };   // test hook
    document.addEventListener('visibilitychange', function() { if (document.hidden) away(); else back(); });
    window.addEventListener('blur', away);
    window.addEventListener('focus', back);
    window.addEventListener('pageshow', forceRepaint);
    // Shell activation (Browser AND /x11-display/, which this file is also
    // injected into): our own id means we are on screen again; another app's
    // id means we just went behind it. Deferred a tick on the way back: the
    // iframe was display:none until now.
    var MINE = { browser: 1, x11launcher: 1, x11: 1 };
    window.addEventListener('message', function(e) {
      if (!e.data || e.data.type !== 'vibetop:active') return;
      if (MINE[e.data.active]) setTimeout(back, 50); else away();
    });
    var lastTick = Date.now();
    setInterval(function() {
      var now = Date.now();
      if (now - lastTick > 30000 && !document.hidden) forceRepaint();
      lastTick = now;
    }, 5000);
  } catch(e) {
    console.warn('[xpra-patches] wake-repaint patch failed:', e.message);
  }

  // 11. A mouse button released OUTSIDE the Browser frame never reaches xpra,
  //     so the remote Chromium keeps the button held: a tab torn off its strip
  //     follows the cursor forever, a drag-select never ends ("the entire
  //     browser tab follows my cursor and I can't get it to stop",
  //     2026-09-11). This frame only sees events over itself, so two signals
  //     stand in for the missing release: the desktop shell forwards its own
  //     pointerup as `vibetop:pointerup`, and the first mousemove back over
  //     the frame reports `buttons === 0`. Either releases, on the remote,
  //     every button this frame last saw pressed. Packet shape as patch 2.
  try {
    var pressed = 0;                          // DOM `buttons` bitmask this frame last saw down
    var releaseStuck = function(c) {
      c = c || window.client;
      if (!pressed || !c || !c.connected || c.server_readonly) { pressed = 0; return 0; }
      var mouse = c.getMouse ? c.getMouse({}) : { x: 0, y: 0 };
      var coords = [Math.round(mouse.x), Math.round(mouse.y)];
      var wid = c.topwindow || 0;
      var win = wid && c.id_to_window ? c.id_to_window[wid] : null;
      if (win && win.get_internal_geometry) {
        var pos = win.get_internal_geometry();
        coords.push(Math.round(mouse.x - pos.x)); coords.push(Math.round(mouse.y - pos.y));
      }
      var mods = c._keyb_get_modifiers ? c._keyb_get_modifiers({}) : [];
      var n = 0;
      // DOM `buttons` bit -> xpra button number: left 1->1, middle 4->2, right 2->3.
      [[1, 1], [4, 2], [2, 3]].forEach(function(m) {
        if (pressed & m[0]) { c.send([PACKET_TYPES.button_action, wid, m[1], false, coords, mods, []]); n++; }
      });
      pressed = 0;
      return n;
    };
    window.__xpraStuckButtons = { release: releaseStuck, set: function(b) { pressed = b | 0; }, get: function() { return pressed; } };
    document.addEventListener('mousedown', function(e) { pressed = e.buttons; }, true);
    document.addEventListener('mouseup', function(e) { pressed = e.buttons; }, true);
    document.addEventListener('mousemove', function(e) {
      if (pressed && e.buttons === 0) releaseStuck(); else pressed = e.buttons;
    }, true);
    window.addEventListener('message', function(e) {
      if (e.data && e.data.type === 'vibetop:pointerup') releaseStuck();
    });
    window.addEventListener('blur', function() { releaseStuck(); });
  } catch(e) {
    console.warn('[xpra-patches] stuck-button patch failed:', e.message);
  }
})();
