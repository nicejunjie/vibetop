/* Mobile keyboard/dictation for the terminal.
 *
 * Loaded into every /tN/ page (via the sub_filter <script src>). NO-OP on
 * non-touch devices — desktops keep xterm's native textarea (all keys, tap to
 * focus, selection). On touch we lay our OWN transparent FULL-HEIGHT <textarea>
 * over the terminal: tapping it focuses it, so iOS raises the keyboard and
 * dictation buffers into a real field natively (like Notes) instead of streaming
 * half-finished revisions to the PTY (the pile-up). We forward a debounced
 * value-diff to the PTY via coreService.triggerDataEvent.
 *
 * The textarea's caret is parked on the actual xterm cursor row (dynamic
 * padding-top, positionCaret) and this document is deliberately unscrollable;
 * keeping the active line above the soft keyboard / key bar is the DESKTOP's
 * job (a translateY it applies to terminals.html's .frames — see
 * shell/desktop.html syncBar and docs/design-decisions.md). xterm's
 * own textarea is blocked from taking focus on touch (the focusin guard in the
 * sub_filter), so only this input raises the keyboard. Vertical drags pass
 * through as scrollback.
 *
 * A debug overlay (postMessage {type:'xdbg'}) prints the raw input events.
 */
(function () {
  var isTouch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;

  // Loading bar — a thin animated bar across the top of the terminal while it
  // (re)connects and replays its ring buffer, so a slow replay (a busy session, a
  // phone waking several tabs at once) never just looks like a blank/frozen/dead
  // screen. Runs on EVERY device (this is above the touch-only branch). It's shown
  // per ttyd WebSocket (each (re)connect replays), after a short delay so an instant
  // connect doesn't flash it, and hidden the moment the replay burst goes idle — or
  // after a cap, so a terminal producing continuous output can't pin it up.
  var _bar = null, _barCss = false;
  function _barEl() {
    if (!_barCss) {
      _barCss = true;
      var st = document.createElement('style');
      st.textContent =
        '#vt-load{position:fixed;top:0;left:0;right:0;height:3px;z-index:2147483600;' +
        'background:rgba(255,255,255,.06);overflow:hidden;pointer-events:none;opacity:0;transition:opacity .18s}' +
        '#vt-load.on{opacity:1}' +
        '#vt-load::before{content:"";position:absolute;top:0;bottom:0;left:0;width:35%;border-radius:3px;' +
        'background:#0a84ff;animation:vt-ld 1.1s ease-in-out infinite}' +
        '@keyframes vt-ld{0%{left:-35%}55%{left:70%}100%{left:105%}}';
      (document.head || document.documentElement).appendChild(st);
    }
    if (!_bar) { _bar = document.createElement('div'); _bar.id = 'vt-load'; (document.body || document.documentElement).appendChild(_bar); }
    return _bar;
  }
  function _barShow() { try { _barEl().classList.add('on'); } catch (_) {} }
  function _barHide() { try { if (_bar) _bar.classList.remove('on'); } catch (_) {} }
  var followLatestUntil = 0;
  var followLatestTimer = null;
  var highestLatestRequest = 0;
  var cancelledLatestThrough = 0;
  function atLatest() {
    try {
      var b = window.term && window.term.buffer && window.term.buffer.active;
      return !b || (b.baseY - b.viewportY) <= 1;
    } catch (_) { return true; }
  }
  var reader = null, readerMarker = null, readerRestoring = false, readerQueued = false;
  var readerNavigating = false, readerNavigationTimer = null, readerDragging = false;
  var readerSnapshot = null, readerSnapshotTimer = null, readerImage = null, readerSnapshotEpoch = 0, readerFallbackPending = false;
  var readerKey = 'vt-terminal-reader:' + (window.location && window.location.pathname || '');
  // A new frame/connection starts at latest. Reading anchors are live-only;
  // remove any anchor saved by an older client rather than restoring it.
  try { sessionStorage.removeItem(readerKey); } catch (_) {}
  function releaseReaderSnapshot() {
    if (readerSnapshotTimer) clearTimeout(readerSnapshotTimer);
    readerSnapshotTimer = null;
    if (readerSnapshot) readerSnapshot.remove();
    readerSnapshot = null;
  }
  function copyReaderScreen(t) {
    var screen = t.element && t.element.querySelector('.xterm-screen');
    if (!screen) return null;
    var snapshot = screen.cloneNode(true);
    snapshot.className = '';
    snapshot.setAttribute('aria-hidden', 'true');
    snapshot.setAttribute('data-vt-reader-snapshot', '');
    snapshot.style.cssText = 'position:absolute;inset:0;z-index:20;pointer-events:none;overflow:hidden;background:' +
      getComputedStyle(screen).backgroundColor;
    var original = screen.querySelectorAll('canvas'), copies = snapshot.querySelectorAll('canvas');
    for (var i = 0; i < original.length; i++) copies[i].getContext('2d').drawImage(original[i], 0, 0);
    return snapshot;
  }
  function holdReaderSnapshot(t) {
    if (!reader || !t.element) return;
    readerSnapshotEpoch++;
    if (!readerSnapshotTimer) readerSnapshotTimer = setTimeout(function () {
      readerSnapshotTimer = null;
      readerFallbackPending = true;
      traceScroll('reader-redraw-timeout');
      // A redraw may replace transient status/prompt text entirely. Exposing
      // viewport zero is not a recovery: preserve distance from the new bottom
      // when the saved text is gone, then render before uncovering the screen.
      if (!restoreReader(true)) releaseReaderSnapshot();
    }, 2000);
    if (readerSnapshot || document.hidden) return;
    var screen = t.element.querySelector('.xterm-screen');
    if (!screen) return;
    try {
      // WebGL drawing buffers may be discarded after a frame. Keep a copy at
      // onRender time, while its pixels are available, rather than reading it
      // later when an erase command arrives.
      var snapshot = readerImage || copyReaderScreen(t);
      if (!snapshot) return;
      screen.appendChild(snapshot); readerSnapshot = snapshot; readerImage = null;
      traceScroll('reader-redraw-hold');
    } catch (_) {
      // Screen copying is optional; the reading-position recovery is not.
      if (readerSnapshot) readerSnapshot.remove();
      readerSnapshot = null;
    }
  }
  function clearReader() {
    releaseReaderSnapshot(); readerImage = null; readerFallbackPending = false;
    if (readerMarker) readerMarker.dispose();
    readerMarker = null; reader = null;
  }
  function markReader(t, row) {
    if (readerMarker) readerMarker.dispose();
    readerMarker = t.registerMarker ? t.registerMarker(row - t.buffer.active.baseY - t.buffer.active.cursorY) : null;
  }
  function captureReader() {
    var t = window.term, b = t && t.buffer && t.buffer.active;
    if (!b || b.type === 'alternate' || atLatest()) { clearReader(); return; }
    var samples = [];
    for (var i = 0; i < Math.min(32, t.rows); i++) {
      var line = b.getLine(b.viewportY + i), text = line && line.translateToString(true);
      if (text) samples.push({offset: i, text: text});
      if (samples.length === 12) break;
    }
    readerImage = null;
    reader = {distance: b.baseY - b.viewportY, cols: t.cols, samples: samples};
    markReader(t, b.viewportY);
  }
  function readerNavigation() {
    releaseReaderSnapshot(); readerFallbackPending = false;
    readerNavigating = true;
    if (readerNavigationTimer) clearTimeout(readerNavigationTimer);
    // Native xterm wheel/key handlers run after this capture handler. Capture
    // their resulting viewport, not the position before the gesture.
    readerNavigationTimer = setTimeout(function () {
      readerNavigating = false; vtFollowOnReconnect = atLatest(); captureReader();
    }, 0);
  }
  function traceScroll(reason, data) {
    try { if (window.__vibetopTraceTerminalScroll) window.__vibetopTraceTerminalScroll(reason, data); } catch (_) {}
  }
  window.__vibetopTerminalReading = function () {
    return {reader_revision: 3, following: !!vtFollowOnReconnect, anchored: !!reader, navigating: readerNavigating,
      dragging: readerDragging, restoring: readerRestoring,
      marker_row: readerMarker && !readerMarker.isDisposed ? readerMarker.line : null,
      anchor_distance: reader ? reader.distance : null};
  };
  function restoreReader(fallback) {
    var t = window.term, b = t && t.buffer && t.buffer.active;
    if (!reader || !b || b.type === 'alternate' || document.hidden || !t.element || t.element.clientWidth <= 0) return;
    var row = readerMarker && !readerMarker.isDisposed ? readerMarker.line : null;
    function matches(row) {
      return reader.samples.length && reader.samples.every(function (sample) {
        var line = b.getLine(row + sample.offset);
        return line && line.translateToString(true) === sample.text;
      });
    }
    // An application may overwrite rows without disposing xterm's marker.
    // A surviving row number alone does not identify the same passage.
    if (row != null && reader.samples.length && !matches(row)) {
      readerMarker.dispose(); readerMarker = null; row = null;
    }
    if (row == null && reader.samples.length) {
      var expected = Math.max(0, b.baseY - reader.distance), best = Infinity;
      for (var i = 0; i <= b.baseY; i++) {
        var match = matches(i);
        if (match && Math.abs(i - expected) < best) { row = i; best = Math.abs(i - expected); }
      }
    }
    var distanceFallback = row == null && fallback;
    if (distanceFallback) row = Math.max(0, b.baseY - reader.distance);
    if (row == null) return;  // replay has not reached the saved passage yet
    readerRestoring = true;
    try {
      if (b.viewportY !== row) {
        traceScroll('reader-restore', {target: row});
        t.scrollToLine(row);
      }
      if (!readerMarker || readerMarker.isDisposed) markReader(t, row);
      reader.distance = b.baseY - row;
      if (distanceFallback) {
        traceScroll('reader-redraw-fallback', {target: row});
        // The previous fingerprint no longer exists. Anchor the replacement
        // passage so subsequent writes do not repeatedly search for stale text.
        captureReader();
        if (!reader) vtFollowOnReconnect = true;
      }
      readerFallbackPending = false;
      if (readerSnapshot) {
        var snapshot = readerSnapshot, epoch = readerSnapshotEpoch;
        t.refresh(0, t.rows - 1);
        requestAnimationFrame(function () { requestAnimationFrame(function () {
          if (readerSnapshot === snapshot && readerSnapshotEpoch === epoch) {
            traceScroll('reader-redraw-resume'); releaseReaderSnapshot();
          }
        }); });
      } else if (readerSnapshotTimer) {
        clearTimeout(readerSnapshotTimer); readerSnapshotTimer = null;
      }
      return true;
    } finally { readerRestoring = false; }
  }
  function restoreReaderSoon() {
    if (readerQueued || readerNavigating || readerDragging) return;
    readerQueued = true;
    requestAnimationFrame(function () {
      readerQueued = false;
      // Recheck after the frame: a user gesture may have cancelled following
      // since this callback was queued. Live redraws can reset viewportY even
      // long after the connection's short settle interval has ended.
      if (readerNavigating || readerDragging) return;
      if (reader) restoreReader(readerFallbackPending);
      else if (vtFollowOnReconnect && !document.hidden && !atLatest()) revealLatest();
    });
  }
  function revealLatest() {
    try {
      if (window.term) {
        if (!atLatest()) traceScroll('latest-reveal');
        window.term.scrollToBottom();
      }
    } catch (_) {}
  }
  function cancelLatest() {
    traceScroll('navigation');
    vtFollowOnReconnect = false;
    readerNavigation();
    followLatestUntil = 0;
    // More than one reveal request can overlap (tab activation + outer app
    // activation + resize). Cancel every request already seen, not merely the
    // last one, so none of their delayed retries can take control back.
    cancelledLatestThrough = Math.max(cancelledLatestThrough, highestLatestRequest);
    if (followLatestTimer) clearInterval(followLatestTimer);
    followLatestTimer = null;
  }
  function armLatest(requestId) {
    // A same-connection resize preserves deliberate reading. Reconnect clears
    // the live anchor before arming latest; new frames never restore old anchors.
    if (reader && requestId == null) return;
    // showLatest retries one activation while a new iframe/replay comes up. Once
    // the user scrolls, ignore the remaining retries from THAT activation; a
    // later tab/app activation gets a new id and may reveal latest normally.
    if (requestId != null) {
      requestId = +requestId;
      if (requestId <= cancelledLatestThrough) return;
      highestLatestRequest = Math.max(highestLatestRequest, requestId);
    }
    clearReader(); vtFollowOnReconnect = true;
    followLatestUntil = Date.now() + 10000;
    revealLatest();
    if (followLatestTimer) clearInterval(followLatestTimer);
    // Reflow and full-screen TUIs can repaint well after FitAddon reports its
    // resize. Follow continuously through the settle window so no late repaint
    // can restore an obsolete viewport row.
    followLatestTimer = setInterval(function () {
      if (Date.now() >= followLatestUntil) {
        clearInterval(followLatestTimer); followLatestTimer = null; return;
      }
      revealLatest();
    }, 100);
  }
  // Yield to deliberate history navigation immediately. Without this, the
  // short post-resize/replay settle loop wins every 100ms and makes scrollback
  // unusable while a TUI such as Claude Code is actively repainting.
  function returnToTypingLine() {
    if (!document.hidden && (reader || !vtFollowOnReconnect || !atLatest())) {
      if (readerNavigationTimer) clearTimeout(readerNavigationTimer);
      readerNavigating = false; readerDragging = false;
      clearReader();
      armLatest();
    }
  }
  window.addEventListener('keydown', function (e) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (typeof e.key === 'string' && (e.key.length === 1 ||
        /^(Enter|Backspace|Delete|Tab|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/.test(e.key))) {
      returnToTypingLine();
    }
  }, true);
  // Native desktop input/paste can arrive without a printable keydown (IME,
  // dictation, context-menu paste). Mobile committed bytes use the fwd hook below.
  function nativeTyping(e) {
    var t = window.term;
    if (!e.isComposing && t && t.element && t.element.contains && t.element.contains(e.target)) returnToTypingLine();
  }
  window.addEventListener('input', nativeTyping, true);
  window.addEventListener('compositionend', nativeTyping, true);
  window.addEventListener('paste', nativeTyping, true);
  window.addEventListener('wheel', cancelLatest, { capture: true, passive: true });
  window.addEventListener('keydown', function (e) {
    if (e.key === 'PageUp' || e.key === 'PageDown' || e.key === 'Home' || e.key === 'End') cancelLatest();
  }, true);
  window.addEventListener('pointerdown', function (e) {
    var vp = document.querySelector('.xterm-viewport');
    if (!vp) return;
    var r = vp.getBoundingClientRect();
    if (e.clientX >= r.right - 20) { readerDragging = true; cancelLatest(); }   // scrollbar click/drag
  }, true);
  window.addEventListener('pointermove', function () { if (readerDragging) readerNavigation(); }, true);
  window.addEventListener('pointerup', function () { if (readerDragging) { readerDragging = false; readerNavigation(); } }, true);
  // xterm can treat Page Up/Down as viewport navigation after reconnect.
  // In an application screen these keys belong to the PTY, even when focus
  // is on the iframe body rather than xterm's hidden textarea.
  window.addEventListener('keydown', function (e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
        (e.key !== 'PageUp' && e.key !== 'PageDown')) return;
    var t = window.term;
    var app = t && ((t.buffer && t.buffer.active.type === 'alternate') ||
      (t.modes && t.modes.mouseTrackingMode !== 'none'));
    if (!app) return;
    cancelLatest();
    e.preventDefault();
    e.stopImmediatePropagation();
    sendRaw(e.key === 'PageUp' ? '\x1b[5~' : '\x1b[6~');
  }, true);

  function scrollGesture(t, lines, x, y) {
    var app = (t.buffer && t.buffer.active.type === 'alternate') ||
      (t.modes && t.modes.mouseTrackingMode !== 'none');
    if (app && t.element) {
      // Use xterm's own protocol/coordinate encoder (SGR, legacy mouse or
      // alternate-scroll arrows). Never hard-code Codex-specific input here.
      var target = t.element.querySelector('.xterm-screen') || t.element;
      target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true,
        deltaY: lines, deltaMode: 1, clientX: x, clientY: y }));
    } else {
      t.scrollLines(lines);
    }
  }
  window.__vibetopShowLatest = armLatest;

  // Live reading stays anchored; each new connection explicitly resets latest.
  var vtFollowOnReconnect = !reader;
  (function watchUserScroll() {
    var t = window.term;
    if (!t || !t.onScroll) { setTimeout(watchUserScroll, 500); return; }
    t.onScroll(function () {
      if (readerRestoring) return;
      if (readerNavigating || readerDragging) {
        vtFollowOnReconnect = atLatest(); captureReader();
      } else restoreReaderSoon();
    });
    if (t.onRender) t.onRender(function () {
      if (!reader || readerSnapshot || document.hidden || readerNavigating || readerDragging) return;
      var b = t.buffer.active;
      if (b.type !== 'normal' || !readerMarker || readerMarker.isDisposed || b.viewportY !== readerMarker.line) return;
      if (!reader.samples.every(function (sample) {
        var line = b.getLine(b.viewportY + sample.offset);
        return line && line.translateToString(true) === sample.text;
      })) return;
      try { readerImage = copyReaderScreen(t); } catch (_) { readerImage = null; }
    });
    if (t.parser && t.parser.registerCsiHandler) {
      t.parser.registerCsiHandler({final: 'J'}, function (params) {
        if (params[0] === 3 && t.buffer.active.type === 'normal') holdReaderSnapshot(t);
        return false;  // preserve xterm's normal erase semantics
      });
    }
    if (t.onWriteParsed) t.onWriteParsed(restoreReaderSoon);
    if (t.onResize) t.onResize(restoreReaderSoon);
  })();
  function resumeReader() {
    if (document.hidden) return;
    restoreReader(readerFallbackPending);
    restoreReaderSoon();
  }
  // Redraws also arrive in background tabs. Recover before showing a buffer
  // whose saved passage disappeared while frame callbacks were suspended.
  if (document.addEventListener) document.addEventListener('visibilitychange', resumeReader);
  window.addEventListener('focus', resumeReader);
  // Shared by desktop and touch. This must stay ABOVE the desktop early return
  // below; putting it with the touch-only message handlers made desktop tab
  // activation silently ignore the request.
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'vibetop-show-latest') armLatest(e.data.requestId);
  }, false);
  // A genuine viewport resize can reach /tN/ without the wrapper's synthetic
  // nudge. Ignore synthetic resize events (used by reFit itself) to avoid a
  // feedback loop. Preserve history when the user was already scrolled up.
  window.addEventListener('resize', function (e) {
    if (e.isTrusted && atLatest()) armLatest();
  });
  function loadingBar(ws) {
    var idle = null, cap = null, done = false;
    var show = setTimeout(_barShow, 160);   // don't flash on an instant connect
    function fin() {
      if (done) return; done = true;
      clearTimeout(show); if (idle) clearTimeout(idle); if (cap) clearTimeout(cap);
      _barHide();
      // The claim below sends THIS grid to the shared PTY, so the grid must be
      // right first (see the fit invariant further down).
      if (ws === ttydWS) fitNow('replay');
      // A reconnect is passive on the shared PTY. Replay can therefore contain
      // another device's geometry until this visible mobile client claims it.
      // Do this after replay, not on the first touch; never let an old socket,
      // hidden tab, or deliberate history reader take ownership here.
      if (isTouch && ws === ttydWS && ws.readyState === 1 && !document.hidden &&
          vtFollowOnReconnect && !reader && window.term && window.term.element &&
          window.term.element.clientWidth > 0) {
        try { claimSize(); } catch (_) {}
      }
      if (Date.now() < followLatestUntil) revealLatest();
      try { ws.removeEventListener('message', onmsg); } catch (_) {}
    }
    function onmsg() {
      if (idle) clearTimeout(idle);
      if (Date.now() < followLatestUntil) requestAnimationFrame(revealLatest);
      idle = setTimeout(fin, 300);
    }  // replay burst ended
    try {
      ws.addEventListener('message', onmsg);
      ws.addEventListener('close', fin);
      ws.addEventListener('error', fin);
    } catch (_) {}
    cap = setTimeout(fin, 8000);   // backstop: never pin the bar on continuous output
  }

  // Auto-refit self-heal (desktop). Re-run ttyd's FitAddon by dispatching a
  // 'resize' — the SAME heal the desktop already does on app-activation — but fire
  // it automatically on the events that let the terminal drift to a wrong width
  // WHILE you're looking at it: after a (re)connect's ring-buffer replay (which can
  // render at a stale width — the "the screen wrapped itself, I did nothing" bug),
  // a layout/scrollbar change, and the tab returning to the foreground. So you no
  // longer have to switch apps and back to un-wrap it. Guarded to non-zero size;
  // ttyd only resizes the PTY when the computed cols/rows ACTUALLY change, so a
  // steady terminal sees no churn (no "shake") and a same-size refit is a no-op.
  // Desktop-only; the fit itself is no longer (see the fit invariant below, which
  // covers every device). (function declarations → hoisted, usable below.)
  function reFit() {
    traceScroll('fit');
    try {
      var t = window.term;
      if (t && t.element && t.element.clientWidth > 0) {
        var follow = atLatest();
        // Fit directly first: ttyd's own 'resize' listener only exists while
        // its socket is open (see the fit invariant below), so the dispatch
        // alone re-fits nothing during a reconnect.
        fitNow('refit');
        window.dispatchEvent(new Event('resize'));
        // A same-size FitAddon call is a no-op. Explicitly invalidate the
        // canvas after layout changes instead of relying on a grid resize.
        t.refresh(0, t.rows - 1);
        if (follow) armLatest();
      }
    } catch (_) {}
  }
  var _refitT = null;
  function reFitSoon() { if (_refitT) clearTimeout(_refitT); _refitT = setTimeout(reFit, 180); }

  // Capture ttyd's WebSocket (this script runs at end of <head>, before ttyd opens
  // the socket on load) so claimSize can re-send the terminal size straight to the
  // PTY without resizing the visible terminal.
  var ttydWS = null;
  (function () {
    var Native = window.WebSocket; if (!Native) return;
    function WS(url, proto) {
      var ws = (proto === undefined) ? new Native(url) : new Native(url, proto);
      try {
        ttydWS = ws; loadingBar(ws);
        try {
          ws.addEventListener('open', function () {
            // Reconnect is an explicit return to latest, even when the previous
            // connection was scrolled into history. Follow the ring-buffer replay
            // as it fills; manual scrolling can cancel following immediately.
            clearReader();
            vtFollowOnReconnect = true;
            // This listener is registered before ttyd's own, so it runs first:
            // ttyd's handshake then carries the corrected cols/rows to the PTY.
            fitNow('connect');
            try { armLatest(); } catch (_) {}
          });
        } catch (_) {}
        // Re-fit after a (re)connect's replay settles so the buffer isn't left
        // rendered at a stale width. Desktop only.
        if (!isTouch) ws.addEventListener('open', function () { setTimeout(reFit, 500); });
      } catch (_) {}
      return ws;
    }
    WS.prototype = Native.prototype;
    WS.CONNECTING = Native.CONNECTING; WS.OPEN = Native.OPEN;
    WS.CLOSING = Native.CLOSING; WS.CLOSED = Native.CLOSED;
    try { window.WebSocket = WS; } catch (_) {}
  })();

  // ---- The fit invariant ------------------------------------------------
  // While this terminal is visible, its grid must be exactly what FitAddon
  // proposes for its container. Too many rows and the bottom of the terminal
  // (usually the prompt) is cut off below the frame; too few and a blank band
  // is left underneath. Both were long-running reports, mostly from phones.
  //
  // Cause: ttyd fits once when xterm opens and after that only from a window
  // 'resize' listener that it ADDS when its socket opens and REMOVES when the
  // socket closes — and it does not fit when it reconnects. So any change of
  // the frame's size during a connection gap is lost for good: while the page
  // loads, while a phone is in the background, while a background tab waits
  // to reconnect, during a network blip. On a phone the frame changes height
  // at those very moments (the usage strips arrive and re-wrap on the
  // heartbeat). The desktop was mostly rescued by its own observer + re-fit;
  // touch had nothing.
  //
  // So the fit no longer depends on ttyd's listener or on any one event
  // reaching this page. fitNow() calls the FitAddon directly (ttyd exposes it
  // as term.fit, which works with the socket closed) and is a no-op when the
  // grid is already right. It runs from every signal that can change the
  // container — an observer on the container, window resize, becoming
  // visible, the socket opening, the end of a replay — and from a slow
  // watchdog, because the property is cheap to check and an event that never
  // arrives cannot be handled. It reads only the container and the cell size,
  // neither of which depends on the grid, so it cannot feed back into itself.
  // A correction is reported (geometry only) with the signal that caught it.
  var lastFitLog = 0;
  function fitNow(reason) {
    try {
      var t = window.term;
      if (!t || typeof t.fit !== 'function' || !t.element) return false;
      // A hidden terminal has no size to fit to, and must not reshape the
      // shared PTY for a tab nobody is looking at.
      if (document.hidden || t.element.clientWidth <= 0 || t.element.clientHeight <= 0) return false;
      var c = t.cols, r = t.rows, follow = atLatest();
      t.fit();
      if (t.cols === c && t.rows === r) return false;
      traceScroll('fit-correct');
      if (follow) armLatest();
      var now = Date.now();
      if (now - lastFitLog > 5000) {
        lastFitLog = now;
        try {
          fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ua: navigator.userAgent, guard: [{ k: 'terminal-fit', reason: reason,
              path: location.pathname, from: [c, r], to: [t.cols, t.rows],
              height: Math.round(t.element.getBoundingClientRect().height),
              socket: ttydWS ? ttydWS.readyState : null }] }) }).catch(function () {});
        } catch (_) {}
      }
      return true;
    } catch (_) { return false; }
  }
  var _fitT = null;
  function fitSoon(reason) {
    if (_fitT) clearTimeout(_fitT);
    _fitT = setTimeout(function () { _fitT = null; fitNow(reason); }, 60);
  }
  window.addEventListener('resize', function () { fitSoon('resize'); });
  window.addEventListener('pageshow', function () { fitSoon('pageshow'); });
  if (document.addEventListener) document.addEventListener('visibilitychange', function () {
    if (!document.hidden) fitSoon('visible');
  });
  (function watchFit() {
    var t = window.term;
    if (!t || !t.element) { setTimeout(watchFit, 100); return; }
    fitNow('ready');
    try {
      if (window.ResizeObserver) {
        var ro = new ResizeObserver(function () { fitSoon('observer'); });
        ro.observe(t.element);
        if (t.element.parentElement) ro.observe(t.element.parentElement);
      }
    } catch (_) {}
    setInterval(function () { fitNow('watchdog'); }, 2000);
  })();

  // Re-claim the shared PTY's shape for THIS device (double-click on desktop,
  // double-tap on touch). Terminal N is ONE shared vibetop-session PTY, so its
  // rows×cols are owned by whichever device resized last — the other device then
  // sees mis-shaped (too-narrow / too-wide) output until it re-claims.
  function claimSize() {
    traceScroll('claim-size');
    var t = window.term; if (!t) return;
    // The SIGWINCH redraw triggered by a two-finger/mobile or double-click/
    // desktop claim can restore an old viewport row. This is the resize action
    // itself, so arm bottom-following here rather than relying on outer layout
    // resize events that the gesture does not emit.
    if (atLatest()) armLatest();
    var c = t.cols, r = t.rows, c0 = Math.max(2, c - 1);
    // Send the resize STRAIGHT to ttyd's socket (RESIZE_TERMINAL="1" +
    // {columns,rows}) so the PTY is re-shaped without resizing the visible xterm
    // grid — resizing the grid makes the content jump ("shake").
    //
    // It must NUDGE: ttyd applies each frame via TIOCSWINSZ, yet the kernel raises
    // SIGWINCH (the signal that actually propagates the size down to the shared
    // vibetop-session PTY) ONLY when the size CHANGES. This client's ttyd PTY is
    // already c×r, so re-sending c×r is a silent no-op and re-claims nothing — so
    // send a DIFFERENT size and back, then two SIGWINCHes carry this device's
    // shape to the shared PTY.
    //
    // Nudge the COLUMN, not the row, keeping ROWS CONSTANT: the intermediate frame
    // still streams back to this device's xterm (one redraw at the nudged size),
    // and a 1-row change makes a bottom-anchored TUI (e.g. a prompt/input box)
    // bounce up a row then back — the residual "shake". A 1-column change keeps
    // every row in place, so the bottom line doesn't move; the blip is just one
    // column of width for a single frame, far less perceptible.
    try {
      if (ttydWS && ttydWS.readyState === 1) {
        var enc = new TextEncoder();
        ttydWS.send(enc.encode('1' + JSON.stringify({ columns: c0, rows: r })));
        ttydWS.send(enc.encode('1' + JSON.stringify({ columns: c, rows: r })));
        return;
      }
    } catch (_) {}
    // Fallback if the socket wasn't captured: nudge via xterm (visible, but works).
    try { t.resize(c0, r); t.resize(c, r); } catch (_) {}
  }

  // Size ownership follows deliberate interaction, not the smallest connected
  // browser. Throttle sustained typing; the first key/click after an idle gap
  // claims immediately. No keystrokes are synthesized or swallowed.
  var lastInteractionClaim = 0;
  function claimForInteraction(e) {
    if (document.hidden) return;
    // On phones the terminal tap claims geometry. Soft-keyboard input must
    // only follow the typing line; nudging width here repaints the whole TUI.
    if (isTouch && e && (e.type === 'input' || e.type === 'keydown')) return;
    var t = window.term;
    if (!t || !t.element || t.element.clientWidth <= 0) return;
    if (e && e.type === 'keydown' && /^(PageUp|PageDown|Home|End)$/.test(e.key)) return;
    var now = Date.now();
    if (now - lastInteractionClaim < 1000) return;
    lastInteractionClaim = now;
    claimSize();
  }
  window.addEventListener('pointerdown', claimForInteraction, true);
  window.addEventListener('keydown', claimForInteraction, true);
  window.addEventListener('input', claimForInteraction, true);

  // Geometry only: never record terminal text or keystrokes. A blank canvas,
  // empty viewport, and missing PTY data need different fixes.
  var lastGeometryLog = 0, geometryTimer = null;
  function geometrySnapshot() {
    var t = window.term;
    if (!t || !t.buffer || !t.element) return null;
    var b = t.buffer.active, nonblank = 0;
    for (var i = 0; i < t.rows; i++) {
      var line = b.getLine(b.viewportY + i);
      if (line && line.translateToString(true).trim()) nonblank++;
    }
    var rect = t.element.getBoundingClientRect();
    var screen = t.element.querySelector('.xterm-screen');
    var canvas = t.element.querySelector('.xterm-text-layer');
    // Read dimensions only. getImageData on the live canvas can make Chrome
    // switch rendering backends; diagnostics must not alter the renderer.
    return { rows: t.rows, cols: t.cols, mode: b.type, base: b.baseY,
      viewport: b.viewportY, cursor: b.cursorY, visibleLines: nonblank,
      width: rect.width, height: rect.height, screenHeight: screen ? screen.clientHeight : null,
      focused: document.hasFocus(), hidden: document.hidden,
      socket: ttydWS ? ttydWS.readyState : null,
      dpr: window.devicePixelRatio, canvasWidth: canvas ? canvas.width : null,
      canvasHeight: canvas ? canvas.height : null,
      renderPaused: t._core && t._core._renderService ? t._core._renderService._isPaused : null,
      scrollTop: t.element.querySelector('.xterm-viewport') ? t.element.querySelector('.xterm-viewport').scrollTop : null };
  }
  window.__vibetopTerminalGeometry = geometrySnapshot;
  function geometrySoon() {
    if (geometryTimer) clearTimeout(geometryTimer);
    geometryTimer = setTimeout(function () {
      if (document.hidden || Date.now() - lastGeometryLog < 10000) return;
      var data = geometrySnapshot();
      if (!data || !data.width || !data.height) return;
      lastGeometryLog = Date.now();
      data.k = 'terminal-geometry'; data.path = location.pathname;
      try {
        fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ua: navigator.userAgent, guard: [data] }) }).catch(function () {});
      } catch (_) {}
    }, 800);
  }
  window.addEventListener('resize', geometrySoon);

  // Touch: re-claim the shared PTY when this device comes back to the foreground.
  //
  // Terminal N is ONE PTY owned by whichever device resized last, and on touch
  // NOTHING re-claimed automatically — the self-heal below is gated to non-touch
  // (it is bundled with the desktop dblclick gesture and the Windows-Chromium focus
  // fix, both genuinely desktop-only; the heal was swept in by proximity). So after
  // desktop → phone the terminal renders at the desktop's shape, and a TUI's
  // bottom-anchored prompt lands half-cut under the taskbar until you two-finger
  // tap. Switching tabs/apps cured it only because that hides and re-shows the
  // iframe, which is a REAL size change.
  //
  // It must be claimSize(), not reFit(): this device's xterm is already fitted to
  // its own container, so a re-fit computes the same cols/rows and ttyd sends
  // nothing (see claimSize on why same-size is a silent no-op). Only the nudge
  // carries this device's shape to the shared PTY.
  //
  // Two guards keep it from doing harm:
  //  - clientWidth > 0 — a terminal that is merely OPEN but not the visible tab is
  //    display:none, and must NOT steal the shape for a terminal you aren't looking
  //    at (document visibility is page-level, so every loaded /tN/ iframe sees this
  //    event, not just the active one).
  //  - debounced, and foreground-only — no ResizeObserver on touch, deliberately:
  //    iOS Safari's URL-bar collapse resizes the viewport constantly and would
  //    reshape a shared PTY on every scroll.
  if (isTouch) {
    var _claimT = null;
    function claimSoon() {
      if (_claimT) clearTimeout(_claimT);
      _claimT = setTimeout(function () {
        try {
          var t = window.term;
          if (!document.hidden && t && t.element && t.element.clientWidth > 0) claimSize();
        } catch (_) {}
      }, 300);
    }
    document.addEventListener('visibilitychange', function () { if (!document.hidden) claimSoon(); });
    window.addEventListener('pageshow', claimSoon);

    // Also re-claim when THIS terminal's tab becomes the visible one. Switching
    // between the vibetop desktop's IN-APP tabs (each /tN/ is an iframe) fires
    // neither visibilitychange nor pageshow — the inactive iframe is display:none
    // (clientWidth 0) and simply flips back to a positive width. Without a claim
    // here, flipping to a terminal that a WIDER device shaped last leaves a TUI
    // (Claude Code) rendered at that foreign width — the mis-wrapped-history the
    // screenshot showed — until you two-finger tap. Re-claiming on the width
    // 0 -> >0 edge sends a SIGWINCH so the TUI repaints its live frame at THIS
    // phone's shape the instant you look at it.
    //
    // This is the one narrow exception to the "no ResizeObserver on touch" ban
    // above (iOS URL-bar collapse resizing the viewport constantly): the URL bar
    // changes HEIGHT and never takes clientWidth to 0, so it never crosses the
    // 0-edge and never triggers a claim. Rotation (positive -> different positive)
    // is likewise ignored here; the existing gestures cover it.
    try {
      if (window.ResizeObserver) {
        var _arm = setInterval(function () {
          var t = window.term;
          if (!t || !t.element) return;
          clearInterval(_arm);
          var wasVisible = t.element.clientWidth > 0;
          var lastH = t.element.clientHeight;
          try {
            new ResizeObserver(function () {
              var vis = t.element.clientWidth > 0;
              var h = t.element.clientHeight;
              if (vis && wasVisible === false) {
                claimSoon();                                  // hidden -> shown
              } else if (vis && lastH > 0 && h > 0) {
                // THE KEYBOARD CHANGES HEIGHT, NOT WIDTH — so it never crosses
                // the 0-edge above and, before this, never triggered a claim at
                // all. Sending a prompt closes the keyboard, the terminal was
                // left shaped for keyboard-OPEN geometry, and the TUI kept
                // painting its frame at that stale shape: the reported "jumped
                // to old content".
                //
                // The reporter found the workaround themselves and it is the
                // proof: switching to another tab and back fixes it every time —
                // because THAT crosses the 0-edge and claims. This just makes the
                // same claim happen without the detour.
                //
                // Scale is what separates this from the URL bar the ban above is
                // about: a collapsing iOS URL bar moves the height by a few tens
                // of pixels, a keyboard by a third of the screen. Requiring a
                // 25% change keeps the URL bar ignored, which is why that ban
                // existed, while catching every keyboard transition.
                if (Math.abs(h - lastH) >= lastH * 0.25) claimSoon();
              }
              if (h > 0) lastH = h;
              wasVisible = vis;
            }).observe(t.element);
          } catch (_) {}
        }, 60);
      }
    } catch (_) {}
  }

  // Brief toast (used to confirm a touch double-tap registered).
  function flash(msg) {
    if (!document.body) return;
    var el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;left:50%;top:14%;transform:translateX(-50%);z-index:2147483647;' +
      'background:rgba(45,108,192,.95);color:#fff;font:600 13px system-ui,sans-serif;padding:6px 14px;' +
      'border-radius:14px;pointer-events:none;box-shadow:0 2px 10px rgba(0,0,0,.4)';
    document.body.appendChild(el);
    setTimeout(function () { try { el.remove(); } catch (_) {} }, 900);
    return el;
  }

  // ---- Text size: a pinch on touch, Ctrl + wheel (or a trackpad pinch) elsewhere --------------
  // Kept for this device: the page reads it when it opens, other open terminals hear of it
  // through `storage`.
  var FONT_KEY = 'vibetop:term-font', FONT = 13, fontToast = null;
  function setFont(n) {
    var t = window.term;
    if (!t || !t.options || !(n >= 8 && n <= 24) || t.options.fontSize === n) return false;
    t.options.fontSize = n;
    fitNow('font');
    return true;
  }
  function chooseFont(n) {
    if (!setFont(n)) return false;
    try { localStorage.setItem(FONT_KEY, String(n)); } catch (_) {}
    if (fontToast) fontToast.remove();
    fontToast = flash('Text size ' + n);
    return true;
  }
  window.addEventListener('storage', function (e) { if (e.key === FONT_KEY) setFont(+e.newValue || FONT); });

  if (!isTouch) {
    var fontAcc = 0, fontAt = 0;
    window.addEventListener('wheel', function (e) {
      var t = window.term;
      if (!(e.ctrlKey || e.metaKey) || !e.deltaY || !t || !t.options) return;
      e.preventDefault(); e.stopImmediatePropagation();      // not the browser's page zoom
      // A mouse sends a notch at a time, a trackpad pinch many small moves.
      var px = e.deltaMode ? e.deltaY * 40 : e.deltaY, now = Date.now();
      if (now - fontAt > 400 || fontAcc * px < 0) fontAcc = 0;
      fontAt = now; fontAcc += Math.abs(px) >= 40 ? (px > 0 ? 12 : -12) : px;
      if (Math.abs(fontAcc) < 12) return;
      chooseFont(t.options.fontSize + (fontAcc > 0 ? -1 : 1));
      fontAcc = 0;
    }, { capture: true, passive: false });
    // The browser's own key for it. At the usual size it is still the browser's.
    window.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '0' && chooseFont(FONT)) {
        e.preventDefault(); e.stopImmediatePropagation();
      }
    }, true);

    // Desktop: double-click re-claims the shared PTY's shape for THIS device
    // (see claimSize) — needed because terminal N is one shared PTY owned by
    // whichever device resized last, so the desktop otherwise shows the phone's
    // shape (and vice-versa) until app re-activation.
    window.addEventListener('dblclick', claimSize);

    // The catch on Windows Chromium: ANY t.resize() (claimSize's, OR the
    // desktop's re-fit on activation/refresh, OR a window resize) blurs xterm's
    // hidden input textarea and it never regains focus, so the terminal goes
    // untypable — which is why double-click broke typing AND a plain refresh
    // broke typing on Windows while macOS/touch were fine (they restore focus).
    // Cure the root: re-focus xterm right after any resize, but only while this
    // page actually has focus so we never steal focus from another app. This is
    // what makes the reshape gesture safe to keep.
    var pollTries = 0;
    var poll = setInterval(function () {
      var t = window.term;
      // Give up after ~30s (500 × 60ms) if ttyd never sets window.term, rather
      // than polling forever on a page where xterm never initialised.
      if (!t) { if (++pollTries > 500) clearInterval(poll); return; }
      clearInterval(poll);
      try {
        t.onResize(function () {
          setTimeout(function () {
            try { if (document.hasFocus()) t.focus(); } catch (_) {}
          }, 0);
        });
      } catch (_) {}
      // Auto-refit self-heal (see reFit above): re-fit when the terminal's own box
      // resizes (a scrollbar appearing, any layout shift) or the tab comes back to
      // the foreground — so a width drift un-wraps itself without switching apps.
      try {
        if (window.ResizeObserver && t.element) {
          var ro = new ResizeObserver(function () { reFitSoon(); });
          ro.observe(t.element);
          if (t.element.parentElement) ro.observe(t.element.parentElement);
        }
      } catch (_) {}
      document.addEventListener('visibilitychange', function () { if (!document.hidden) reFitSoon(); });
      window.addEventListener('pageshow', function () { reFitSoon(); });
    }, 60);
    return;
  }

  // ---- debug overlay (dormant unless something posts {type:'xdbg'}) ----
  var dbgEl = null, dbgBuf = [];
  function dbg(s) {
    if (!dbgEl) return;
    dbgBuf.push(s); if (dbgBuf.length > 200) dbgBuf.shift();
    dbgEl.textContent = dbgBuf.join(''); dbgEl.scrollTop = dbgEl.scrollHeight;
  }
  window.addEventListener('message', function (e) {
    if (!e.data) return;
    if (e.data.type !== 'xdbg') return;
    if (dbgEl) { dbgEl.remove(); dbgEl = null; return; }
    dbgEl = document.createElement('div');
    dbgEl.style.cssText = 'position:fixed;top:0;left:0;right:0;max-height:34vh;overflow:auto;z-index:2147483647;background:rgba(0,0,0,.9);color:#6f6;font:11px ui-monospace,monospace;padding:6px;white-space:pre-wrap;word-break:break-all';
    document.body.appendChild(dbgEl); dbg('[kbd debug on] ');
  }, false);

  // Send raw bytes to the PTY (bypasses bracketed-paste so Enter executes).
  function sendRaw(d) {
    var t = window.term; if (!t) return;
    try {
      if (t.input) { t.input(d, true); return; }
      var cs = t._core && t._core.coreService;
      if (cs && cs.triggerDataEvent) cs.triggerDataEvent(d, true);
    } catch (_) {}
  }

  function init() {
    var ov = document.createElement('textarea');
    ov.setAttribute('autocapitalize', 'off');
    ov.setAttribute('autocomplete', 'off');
    ov.setAttribute('autocorrect', 'off');
    ov.setAttribute('spellcheck', 'false');
    ov.setAttribute('aria-hidden', 'true');
    // Transparent overlay: this is the terminal's real input on touch. Its caret
    // rides the xterm cursor row via a dynamic padding-top (positionCaret). It is
    // EXACTLY frame-height, so this document has no scroll range at all — keeping
    // the active line clear of the desktop's key bar is the DESKTOP's job now (a
    // translateY on terminals.html's .frames; see shell/desktop.html syncBar).
    // Only the top frame can see the soft keyboard (a nested iframe's
    // visualViewport never shrinks for it), and every design that relayed a
    // measured figure down here for this document to scroll went stale the
    // moment iOS flipped viewport regimes — the per-tab under/over-scroll bug.
    // Full history: docs/design-decisions.md, the key-bar saga.
    // Field instrumentation (POST /api/client-debug -> manager log): this page's
    // caret/scroll state, so an on-device repro reads out server-side. st MUST
    // stay 0 now — a nonzero scrollTop here means something regressed the
    // no-scroll contract. Throttled; remove when confirmed dead.
    var vtDbgLast = 0;
    function vtDbg(tag, data) {
      var now = Date.now();
      if (now - vtDbgLast < 1000) return;
      vtDbgLast = now;
      data = data || {};
      data.src = location.pathname; data.tag = tag;
      data.ih = window.innerHeight;
      try {
        var se = document.scrollingElement || document.documentElement;
        data.st = Math.round(se.scrollTop); data.sh = se.scrollHeight; data.ch = se.clientHeight;
      } catch (_) {}
      try {
        var t = window.term, ba = t && t.buffer && t.buffer.active;
        if (t && t.element) data.eh = Math.round(t.element.getBoundingClientRect().height);
        if (t) data.rows = t.rows;
        if (ba) { data.baseY = ba.baseY; data.vpY = ba.viewportY; data.cy = ba.cursorY; }
        data.pad = ov.style.paddingTop || '0px';
      } catch (_) {}
      try {
        fetch('/api/client-debug', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                     body: JSON.stringify(data) }).catch(function () {});
      } catch (_) {}
    }
    ov.style.cssText = 'position:absolute;left:0;right:0;top:0;height:100%;box-sizing:border-box;' +
      'z-index:2147482000;background:transparent;color:transparent;caret-color:transparent;' +
      'border:0;outline:0;resize:none;margin:0;padding:0 6px;font-size:16px;overflow:hidden;' +
      '-webkit-user-select:none;user-select:none;-webkit-touch-callout:none';  // stop iOS's own long-press selection/loupe
    document.body.appendChild(ov);
    // Fingers land on this plain layer, never on the textarea. iOS starts its own text
    // gestures (menu with Paste, caret, raising the keyboard) exactly when the element
    // under the finger is the focused or an editable one, and nothing done in the event
    // handlers stops them. So the textarea only ever gets focus from our own tap.
    var shield = document.createElement('div');
    shield.style.cssText = 'position:absolute;left:0;right:0;top:0;height:100%;z-index:2147482001;' +
      '-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent';
    shield.addEventListener('mousedown', function (e) { e.preventDefault(); });   // would take the focus away
    shield.addEventListener('click', function () { ov.focus({ preventScroll: true }); });   // a mouse, or VoiceOver
    document.body.appendChild(shield);
    try { window.__termShield = shield; } catch (_) {}

    // This overlay is THE terminal input on touch. xterm's hidden helper textarea
    // keeps grabbing focus (on WS-connect, renders, etc.); the focusin guard in
    // server/install.sh bounces that stolen focus BACK here — but ONLY while
    // "armed" (after the user has genuinely tapped to type), so the keyboard
    // doesn't pop up on page load. Before this, the guard blurred the helper to
    // <body>, leaving NO focused input, so keystrokes were silently dropped (the
    // terminal-only typing-fails / first-char-lost bug). Disarm on app-switch.
    try { window.__termOverlay = ov; } catch (_) {}
    ov.addEventListener('focus', function () { try { window.__termArmed = true; } catch (_) {} });
    window.addEventListener('blur', function () { try { window.__termArmed = false; } catch (_) {} });

    // Park the transparent caret on the xterm cursor row (dynamic padding-top).
    // THAT IS ALL THIS DOES. This document never scrolls (the overlay is exactly
    // frame-height, so there is no scroll range) — the keyboard lift is the
    // desktop's translateY on terminals.html's .frames, applied synchronously
    // with the key bar from ONE viewport reading, so by the time iOS looks for
    // the focused caret it already sits inside the visible band and there is
    // nothing for iOS's reveal-scroll to fight (the "content jumps to the top
    // then drops" transient came from that fight: a caret parked below the
    // incoming keyboard while the scroll figure was still in flight across
    // three frames). History: docs/design-decisions.md, the key-bar saga.
    //
    // `lifted` is how much of the top the desktop has lifted out of sight. The caret never
    // goes up there with the cursor (vim on its first lines, a cleared screen before the lift
    // follows): holding the space bar with an unseen caret leaves iOS's keyboard dead.
    // Going back down is a short animation (applyLift): the caret waits for its end.
    var lifted = 0, liftTo = 0;
    function parkCaret(px) {
      if (px === liftTo) return;
      liftTo = px;
      if (px > lifted) { lifted = px; positionCaret(); return; }
      setTimeout(function () { if (liftTo === px) { lifted = px; positionCaret(); } }, 250);
    }
    window.__termParkCaret = parkCaret;
    function positionCaret() {
      if (pads) return;                                // the space bar is held: padClose() does it
      var t = window.term;
      try {
        // If the user has scrolled UP into scrollback, do NOTHING: a TUI repaints
        // in place, so the cursor moves on every frame → re-parking the caret
        // under them would let iOS yank the view back down mid-read.
        var ba = t.buffer && t.buffer.active;
        if (ba && (ba.baseY - ba.viewportY) > 1) return;
        var rows = t.rows || 24;
        var h = t.element ? t.element.getBoundingClientRect().height : window.innerHeight;
        var rh = h / rows;
        var cy = ba ? ba.cursorY : rows - 1;
        // Clamp a bottom-row caret one row up from the box edge: a focused caret
        // iOS considers clipped triggers its reveal-scroll, which would fight
        // the desktop's lift.
        var y = Math.max(0, Math.min(Math.max(cy * rh, lifted ? lifted + rh / 2 : 0), h - 2 * rh));
        var p = Math.round(y) + 'px';
        // Only write when it actually changes. cursorY changes on a newline/wrap,
        // NOT on every character, so same-row typing never mutates paddingTop —
        // which stops iOS reveal-scrolling on every keystroke (the typing-lag
        // cause back when the overlay was taller than the viewport).
        if (ov.style.paddingTop !== p) ov.style.paddingTop = p;
      } catch (_) {}
    }
    // Re-anchor the caret to the cursor row ONLY when the cursor actually moves
    // (i.e. when you type) — NOT on every render. Render fires on scroll too, and
    // re-anchoring there made iOS yank the view back to the prompt the instant you
    // dragged, so you couldn't scroll while the keyboard was up. Typing moves the
    // cursor → re-anchor → your line stays visible; scrolling doesn't → the view
    // stays where you put it.
    try { if (window.term.onCursorMove) window.term.onCursorMove(positionCaret); } catch (_) {}
    window.addEventListener('resize', positionCaret);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', positionCaret);
    positionCaret();

    var lastInputTs = 0;
    // Input-forwarding state machine (value-diff + IME/dictation gating) — DOM-free
    // and UNIT-TESTED in terminal/lib/kbd-input.test.js, loaded here via the
    // <script src="/kbd-input.js"> the sub_filter injects before this file. It is the
    // single source of truth for "which bytes reach the PTY", so the IME rule (raw
    // pinyin is NEVER echoed mid-composition) can't silently regress again. sendRaw
    // emits to the PTY; dbg mirrors each byte into the debug overlay when enabled.
    var fwd = (window.TerminalKbdInput && window.TerminalKbdInput.create)
      ? window.TerminalKbdInput.create(function (b) {
          returnToTypingLine();
          sendRaw(b);
          if (dbgEl) dbg(b === String.fromCharCode(127) ? '<BS>' : b);
        })
      : { input: function () {}, compositionStart: function () {}, compositionEnd: function () {},
          enter: function () {}, tab: function () {}, backspaceEmpty: function () {}, reset: function () {} };
    // Mobile keyboards can repeat Backspace through input events alone (iOS also
    // stops repeating if the initial keydown is canceled). Keep a zero-width
    // space in the empty overlay so the keyboard still has something to delete.
    var emptyOverlay = '\u200b', hadOnlyPlaceholder = true, composing = false;
    // Wherever it ended up: a caret in front of it puts typed text before it.
    function overlayText() {
      var v = ov.value.split(emptyOverlay).join('');
      return pads ? v.split(PAD).join('').split('\n').join('') : v;
    }
    function clearOverlay() { if (pads) { padStyle(false); positionCaret(); } ov.value = emptyOverlay; hadOnlyPlaceholder = true; }

    // --- holding the space bar (iOS) moves the cursor ---------------------------------------
    // A page is not told about that gesture, it only sees the caret of the focused field move,
    // to the character under the point iOS has in mind. In the terminal that point hits the
    // shield, so the caret jumps to the very start and stays: that jump is how it is noticed.
    // Only then is the field filled with blanks as wide as terminal cells and the shield let
    // through (rows of them: with a single one a finger drifting up or down lands at its start).
    // Every blank the caret passes sideways is one Ctrl+B / Ctrl+F, the same keys as
    // sliding on an arrow. A moment after the last move all is as before. Nothing is different
    // while typing, except that the invisible caret rests mid-row to have room on both sides.
    var PAD = '\u00a0', PAD_ROW = 20, pads = 0, padAt = 0, padFrom = 0, padFirst = false, padTimer = null;
    var isPhoneOS = /iPhone|iPad|iPod/.test(navigator.userAgent || '') ||
      (/Macintosh/.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1);
    function padStyle(on, cell) {
      pads = on ? pads : 0;
      clearTimeout(padTimer); padTimer = null;
      ov.style.letterSpacing = on ? cell + 'px' : '';
      ov.style.whiteSpace = on ? 'pre' : '';
      ov.style.lineHeight = on ? PAD_ROW + 'px' : '';
      ov.style.paddingLeft = on ? '0px' : isPhoneOS ? '50%' : '6px';
      if (window.__termShield) window.__termShield.style.pointerEvents = on ? 'none' : '';
    }
    function padWidth() {                              // one blank in the field's own font
      try {
        var c = document.createElement('canvas').getContext('2d');
        c.font = getComputedStyle(ov).font; return c.measureText(PAD).width || 4.5;
      } catch (e) { return 4.5; }
    }
    function padOpen() {
      var g = scrGeom(), w = ov.clientWidth, cell = (g && g.colW) || 8;
      if (!(w > 0)) return;
      resetBaseline();
      pads = Math.max(3, Math.floor(w / cell) - 1);
      padStyle(true, cell - padWidth());
      var top = parseFloat(ov.style.paddingTop) || 0, above = Math.floor(top / PAD_ROW);
      var all = Math.max(above + 1, Math.floor((ov.clientHeight || 0) / PAD_ROW) - 1);
      ov.style.paddingTop = (top - above * PAD_ROW) + 'px';
      ov.value = new Array(all + 1).join(new Array(pads + 1).join(PAD) + '\n');
      padAt = Math.min(pads - 1, Math.round(w / 2 / cell));
      var at = above * (pads + 1) + padAt;
      padFrom = at; padFirst = true;
      ov.setSelectionRange(at, at);
      padSoon();
    }
    function padSoon() { clearTimeout(padTimer); padTimer = setTimeout(padClose, 700); }
    function padClose() {
      if (!pads) return;
      if (composing) { padSoon(); return; }            // never touch the field under a pinyin draft
      var text = overlayText();
      padStyle(false);
      ov.value = emptyOverlay + text; hadOnlyPlaceholder = !text;
      positionCaret();
    }
    // Holding the space bar leaves the caret before the placeholder, and from there iOS puts no
    // key into the field any more, until the caret is set again: the keyboard looks dead.
    var caretTimer = null;
    function caretBack() {
      caretTimer = null;
      if (composing || pads || document.activeElement !== ov) return;
      if (ov.selectionStart === 0 && ov.selectionEnd === 0 && ov.value) ov.setSelectionRange(ov.value.length, ov.value.length);
    }
    document.addEventListener('selectionchange', function () {
      if (document.activeElement !== ov || composing) return;
      if (!pads && ov.selectionStart === 0 && ov.selectionEnd === 0 && ov.value) {
        clearTimeout(caretTimer); caretTimer = setTimeout(caretBack, 150);
      }
      if (!isPhoneOS) return;
      var at = ov.selectionStart, to = ov.selectionEnd;
      if (!pads) {
        if (at === 0 && to === 0 && ov.value && Date.now() - lastInputTs > 300) padOpen();
        return;
      }
      // A quick slide makes iOS select from where it began instead of moving the caret: one end
      // stays, the other is under the finger.
      if (at !== to && Math.abs(to - padFrom) > Math.abs(at - padFrom)) at = to;
      // Past the first or last row the caret is thrown to the very start or end; no finger does that.
      var thrown = at === 0 || at >= ov.value.length - 1;
      at %= pads + 1;                                  // which row does not matter
      if (at === padAt) return;
      if (thrown && Math.abs(at - padAt) > 3) { padSoon(); return; }
      var n = at - padAt, first = padFirst; padAt = at; padFirst = false;
      // After a rest iOS goes on from where the finger is, not from the middle of the new row.
      if (first && Math.abs(n) > 3) { padSoon(); return; }
      returnToTypingLine();
      sendRaw(new Array(Math.abs(n) + 1).join(n < 0 ? KBD_KEY_BYTES.CtrlB : KBD_KEY_BYTES.CtrlF));
      padSoon();
    });
    padStyle(false); clearOverlay();
    // In front of the placeholder Backspace would have nothing to delete.
    ov.addEventListener('focus', function () {
      if (ov.value === emptyOverlay) try { ov.setSelectionRange(1, 1); } catch (e) {}
    });
    // resetBaseline: reset the value-diff mirror AND empty the overlay so the next
    // keystroke is a clean delta from the shell's real cursor. Call whenever the line
    // changed out-of-band (cursor moved by trackpad/arrows, ^C/Esc/Tab, or the tab
    // returned from the background). Without it the next diff emits spurious
    // backspaces or dumps a bundle (the "slide breaks typing / wrong place" reports).
    function resetBaseline() { fwd.reset(); composing = false; clearOverlay(); hidePreedit(); }
    // IME draft ("preedit") preview. The overlay is transparent and nothing is
    // forwarded to the PTY until a candidate is chosen (see kbd-input.js), so
    // without this the pinyin being typed ("ke yi" on the way to 可以) is visible
    // nowhere — every native iOS field shows it inline. Draw it at the terminal
    // cursor, where the chosen text will land. It is display only: it never
    // touches the overlay's value or what reaches the PTY. iOS dictation
    // composes too, so its draft shows the same way.
    var preedit = null;
    function hidePreedit() { if (preedit) preedit.style.display = 'none'; }
    function showPreedit(text) {
      if (!text) { hidePreedit(); return; }
      var t = window.term, g = scrGeom();
      if (!t || !g) return;
      if (!preedit) {
        preedit = document.createElement('div');
        preedit.id = 'vt-preedit';
        preedit.setAttribute('aria-hidden', 'true');
        // flex-end keeps the END of an over-long draft visible (the part being typed).
        preedit.style.cssText = 'position:fixed;z-index:2147483000;display:none;pointer-events:none;' +
          'box-sizing:border-box;overflow:hidden;white-space:pre;justify-content:flex-end;' +
          'background:#1d3557;color:#fff;border-bottom:2px solid #6ea8fe;border-radius:2px;padding:0 2px';
        preedit.appendChild(document.createElement('span'));
        document.body.appendChild(preedit);
      }
      preedit.firstChild.textContent = text;
      var ba = t.buffer && t.buffer.active;
      // Scrolled into history: the cursor row is off screen, so pin to the last row.
      var live = ba && (ba.baseY - ba.viewportY) <= 0;
      var cy = live ? ba.cursorY : g.rows - 1, cx = live ? ba.cursorX : 0;
      var st = preedit.style;
      st.font = (t.options.fontSize || 13) + 'px ' + (t.options.fontFamily || 'monospace');
      st.lineHeight = g.rowH + 'px'; st.height = g.rowH + 'px';
      st.maxWidth = g.r.width + 'px';
      st.top = (g.r.top + cy * g.rowH) + 'px';
      st.left = '0px'; st.display = 'flex';
      // Start at the cursor; a draft too wide for the rest of the row slides left.
      var w = preedit.getBoundingClientRect().width;
      st.left = Math.max(g.r.left, Math.min(g.r.left + cx * g.colW, g.r.right - w)) + 'px';
    }

    // On a GENUINE (re)focus — the start of a new typing session — reset the
    // value-diff baseline so the first char is sent as-is. Stale lastSent/ov.value
    // from a prior session made the first letter's diff wrong (spurious backspaces
    // or a swallowed char): the occasional dropped-first-letter. SKIP this on the
    // focusin guard's bounce re-focus (window.__termBouncing), which fires every
    // time xterm steals focus mid-typing — resetting then would wipe in-flight
    // input. Always re-anchor the caret either way.
    ov.addEventListener('focus', function () {
      positionCaret();
      vtDbg('focus', {});   // one throttled geometry snapshot per typing session (field beacon)
      // Preserve the in-flight baseline ONLY for a rapid bounce DURING active typing
      // (xterm keeps stealing focus mid-keystroke and the focusin guard bounces it
      // back here — resetting then would wipe the char in flight). A bounce that
      // arrives after an idle gap — a WS reconnect, or the tab returning from the
      // background on a device switch — is NOT mid-typing, so the mirror is stale and
      // MUST be reset or the next diff corrupts the line. Time since the last real
      // keystroke distinguishes the two (active typing bounces within milliseconds).
      if (window.__termBouncing && (Date.now() - lastInputTs) < 1500) return;
      resetBaseline();
    });

    // IME/dictation + value-diff forwarding — all in kbd-input.js (the fwd machine),
    // where the rules are pinned by unit tests. The handlers here only translate DOM
    // events into fwd calls + drive the debug overlay. The cardinal rule lives in
    // fwd: during composition (pinyin/zhuyin/kana) NOTHING is forwarded until
    // compositionend, so the raw pinyin never echoes into the shell before selection.
    ov.addEventListener('compositionstart', function () { dbg(' (cs)'); composing = true; fwd.compositionStart(); });
    ov.addEventListener('compositionupdate', function (e) { showPreedit(e && e.data); });
    ov.addEventListener('compositionend', function () {
      dbg(' (ce)'); composing = false; hidePreedit(); fwd.compositionEnd(overlayText());
      if (ov.value === '') clearOverlay();
      hadOnlyPlaceholder = ov.value === emptyOverlay;
    });
    ov.addEventListener('blur', hidePreedit);
    ov.addEventListener('blur', padClose);
    ov.addEventListener('input', function (e) {
      lastInputTs = Date.now();
      var text = overlayText(), inComposition = composing || e.isComposing;
      if (pads && !inComposition) {                     // typed right after moving the cursor
        padClose();
        if (!text && /^delete/.test(e.inputType)) { fwd.backspaceEmpty(); return; }
      }
      var deletedPlaceholder = !inComposition && hadOnlyPlaceholder && ov.value === '' &&
        /^delete(?:Content|Word|SoftLine|HardLine)Backward$/.test(e.inputType);
      if (!inComposition && ov.value === '') clearOverlay();
      hadOnlyPlaceholder = ov.value === emptyOverlay;
      if (dbgEl) dbg(' i[' + JSON.stringify(text) + ' c=' + !!inComposition + ']');
      fwd.input(text, !!inComposition);
      if (deletedPlaceholder) fwd.backspaceEmpty();
    });
    ov.addEventListener('keydown', function (e) {
      lastInputTs = Date.now();
      if (e.key === 'Enter') { e.preventDefault(); fwd.enter(overlayText()); clearOverlay(); dbg(' <ENTER> '); }
      else if (e.key === 'Tab') { e.preventDefault(); fwd.tab(); dbg(' <TAB> '); }
    });
    // Returning from the background (the common "device switch" path on iOS) may have
    // reconnected the WS and redrawn the shell line — the mirror is stale, so reset it.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') resetBaseline();
    });

    // System key bar: rendered AND shown/hidden/positioned by the desktop, which
    // watches its OWN top-level visualViewport for the keyboard. The nested-iframe
    // visualViewport here does NOT shrink when the keyboard appears on iOS
    // (confirmed on-device: vvH stays at the iframe height, inset always 0), so
    // the terminal can't detect or position the keyboard — the top frame can. We
    // just receive the taps and turn them into PTY bytes (arrows = normal-mode
    // cursor sequences).
    var KBD_KEY_BYTES = {
      Escape: '\x1b', Tab: '\x09', CtrlC: '\x03', Enter: '\r', Backspace: '\x7f',
      ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
      CtrlB: '\x02', CtrlF: '\x06'   // emacs/readline backward-char / forward-char (cursor move, NOT the arrow-menu)
    };
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (d && d.type === 'kbd-key' && KBD_KEY_BYTES[d.key]) {
        returnToTypingLine();
        sendRaw(KBD_KEY_BYTES[d.key]); dbg(' <' + d.key + '> ');
        // The system key bar / arrow-key trackpad just moved the shell cursor or
        // reshaped the line (Ctrl+F/B, arrows, ^C, Esc, Tab) — the overlay's mirror
        // no longer matches, so reset it. Without this a slide followed by typing
        // diffs against a stale baseline and corrupts the line (the reported
        // "touch slide interferes with the keyboard").
        resetBaseline();
      }
    });

    // --- paste --------------------------------------------------------------
    // iOS's own long-press menu cannot appear over the shield, so Paste has to be ours. xterm's paste() brackets the text when the program
    // asked for that, so a multi-line paste is not run line by line.
    function pasteText(s) {
      if (!s) { flash('Nothing to paste'); return; }
      returnToTypingLine();
      var t = window.term;
      if (t && t.paste) t.paste(s); else sendRaw(s.replace(/\r?\n/g, '\r'));
      resetBaseline();
    }
    // iOS answers with its own small "Paste" button to confirm. A refusal that comes back
    // at once is the browser's, not a person tapping elsewhere: offer the box instead.
    function pasteFromClipboard() {
      var clip = navigator.clipboard, t0 = Date.now();
      if (!clip || !clip.readText) { openPasteBox(); return; }    // plain http
      try { if (!document.hasFocus()) window.focus(); } catch (_) {}
      clip.readText().then(pasteText, function () { if (Date.now() - t0 < 300) openPasteBox(); });
    }
    // For when the page may not read the clipboard: a box the system can paste into.
    // inputmode none keeps the keyboard down.
    var pasteBox = null, pasteRefocus = false;
    function closePasteBox() {
      if (!pasteBox) return;
      pasteBox.remove(); pasteBox = null;
      if (pasteRefocus) try { ov.focus(); } catch (_) {}
    }
    function openPasteBox() {
      if (pasteBox) return;
      pasteRefocus = document.activeElement === ov;
      pasteBox = document.createElement('div');
      pasteBox.style.cssText = 'position:fixed;left:12px;right:12px;top:12%;z-index:2147483600;padding:12px;' +
        'background:#1f2733;border:1px solid #3a4a62;border-radius:12px;box-shadow:0 6px 28px rgba(0,0,0,.6)';
      var ta = document.createElement('textarea');
      ta.setAttribute('inputmode', 'none');
      ta.setAttribute('aria-label', 'Paste here');
      ta.placeholder = 'Press and hold here, then tap Paste';
      ta.style.cssText = 'display:block;width:100%;height:84px;box-sizing:border-box;resize:none;padding:10px;' +
        'font:16px system-ui,sans-serif;color:#e6edf5;background:#0e1117;border:1px solid #3a4a62;border-radius:8px';
      ta.addEventListener('paste', function (e) {
        e.preventDefault(); e.stopPropagation();
        var s = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        closePasteBox(); pasteText(s);
      });
      var no = document.createElement('button');
      no.textContent = 'Cancel';
      no.style.cssText = 'display:block;margin:10px 0 0 auto;padding:9px 18px;font:600 14px system-ui,sans-serif;' +
        'color:#d4d8de;background:#2a3442;border:0;border-radius:8px';
      no.addEventListener('click', closePasteBox);
      pasteBox.appendChild(ta); pasteBox.appendChild(no);
      document.body.appendChild(pasteBox);
      try { ta.focus(); } catch (_) {}
    }
    // A hardware keyboard's Cmd+V, or iOS's three-finger paste.
    ov.addEventListener('paste', function (e) {
      if (!e.clipboardData) return;
      e.preventDefault();
      pasteText(e.clipboardData.getData('text/plain'));
    });

    // The overlay covers xterm and would eat every touch, so route by gesture:
    // quick tap → keyboard; vertical drag → scrollback; long-press → select the
    // WORD under the finger (drag to extend), then floating Copy and Paste buttons.
    function cellAt(x, y) {
      var t = window.term, el = t && t.element;
      if (!el) return null;
      // Measure the .xterm-screen (the actual rows), NOT .element — the latter
      // includes ~5px top + ~8px bottom padding, which skews both the origin and
      // the per-row height (drifts up to a row toward the bottom).
      var scr = el.querySelector('.xterm-screen') || el;
      var r = scr.getBoundingClientRect();
      var col = Math.max(0, Math.min(t.cols - 1, Math.floor((x - r.left) / (r.width / t.cols))));
      var vr = Math.max(0, Math.min(t.rows - 1, Math.floor((y - r.top) / (r.height / t.rows))));
      var base = (t.buffer && t.buffer.active && t.buffer.active.viewportY) || 0;
      return { col: col, row: base + vr };   // row = absolute buffer line
    }
    function applySel(a, b) {
      var t = window.term;
      if (!t || !t.select) return;
      var s = a, e = b;
      if (e.row < s.row || (e.row === s.row && e.col < s.col)) { s = b; e = a; }
      try { t.select(s.col, s.row, Math.max(1, (e.row - s.row) * t.cols + (e.col - s.col) + 1)); } catch (_) {}
    }
    function wordAt(cell) {   // word boundaries around a long-pressed cell
      try {
        var line = window.term.buffer.active.getLine(cell.row);
        if (!line) return { s: cell, e: cell };
        var str = line.translateToString(true), c = cell.col, ws = /\s/;
        if (c >= str.length || ws.test(str[c])) return { s: cell, e: cell };
        var a = c, b = c;
        while (a > 0 && !ws.test(str[a - 1])) a--;
        while (b < str.length - 1 && !ws.test(str[b + 1])) b++;
        return { s: { col: a, row: cell.row }, e: { col: b, row: cell.row } };
      } catch (_) { return { s: cell, e: cell }; }
    }
    // Reassemble the LOGICAL line a cell sits on — a long URL wraps across several
    // visual rows (isWrapped), so we walk back to the wrap start and forward
    // through the continuations, using full-width (untrimmed) rows so column
    // offsets stay aligned. Returns { str, offset } (offset = the cell's index
    // into str), or null.
    function logicalLineAt(cell) {
      try {
        var buf = window.term.buffer.active, start = cell.row;
        while (start > 0) { var ln = buf.getLine(start); if (ln && ln.isWrapped) start--; else break; }
        var str = '', offset = -1, r = start;
        while (true) {
          var line = buf.getLine(r);
          if (!line) break;
          if (r === cell.row) offset = str.length + cell.col;
          str += line.translateToString(false);   // full width → predictable offsets
          var nx = buf.getLine(r + 1);
          if (nx && nx.isWrapped) r++; else break;
        }
        return offset < 0 ? null : { str: str, offset: offset };
      } catch (_) { return null; }
    }
    // The http(s) URL the tapped cell falls inside, or null. Mirrors the desktop
    // web-links behaviour so a tap opens the same link a Cmd/Ctrl+click would.
    function urlAt(cell) {
      var L = logicalLineAt(cell);
      if (!L) return null;
      var re = /https?:\/\/[^\s"'<>`(){}\[\]]+/g, m;
      while ((m = re.exec(L.str))) {
        if (L.offset >= m.index && L.offset < m.index + m[0].length) {
          return m[0].replace(/[.,;:!?'")\]]+$/, '');   // trim trailing punctuation
        }
      }
      return null;
    }

    // Floating Copy button shown after a touch selection (auto-copy via
    // execCommand doesn't work on touch, so give an explicit, tappable copy).
    // Paste sits next to it: this gesture is also the one that raises no keyboard.
    var selBar = document.createElement('div');
    selBar.style.cssText = 'position:fixed;z-index:2147483647;display:none;gap:1px;border-radius:9px;overflow:hidden;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.45);-webkit-user-select:none;user-select:none';
    function selButton(label) {
      var b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'padding:0 18px;height:40px;font:600 15px system-ui,sans-serif;background:#2d6cc0;color:#fff;' +
        'border:0;border-radius:0;margin:0;-webkit-user-select:none;user-select:none';
      selBar.appendChild(b);
      return b;
    }
    // On touchend and not on click: a tap that runs its course takes the focus, and with
    // it the keyboard, away from the terminal. The click is for a mouse.
    function onPress(b, fn) {
      function run(e) { e.preventDefault(); e.stopPropagation(); fn(); }
      b.addEventListener('touchend', run, { passive: false });
      b.addEventListener('click', run);
    }
    var copyBtn = selButton('Copy'), pasteBtn = selButton('Paste');
    document.body.appendChild(selBar);
    function hideCopy() { selBar.style.display = 'none'; }
    function showCopy(x, y) {
      var some = !!(window.term && window.term.hasSelection() && window.term.getSelection().trim());
      copyBtn.style.display = some ? '' : 'none';
      var w = some ? 160 : 84;
      selBar.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2)) + 'px';
      // Clear of the round handles, which reach 34px above and below the selected row.
      selBar.style.top = (y >= 100 ? y - 92 : y + 56) + 'px';
      selBar.style.display = 'flex';
    }
    onPress(pasteBtn, function () {
      pasteFromClipboard();
      hideCopy(); hideHandles();
      try { window.term.clearSelection(); } catch (_) {}
    });
    function doCopy(s) {
      if (!s) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(s).catch(execCopy);
      } else { execCopy(s); }
    }
    function execCopy(s) {
      try {
        var ta = document.createElement('textarea'); ta.value = s || '';
        ta.style.cssText = 'position:fixed;top:-9999px;opacity:0'; ta.readOnly = true;
        document.body.appendChild(ta); ta.select();
        // try/finally so a throwing execCommand can't leave __allowCopy stuck true
        // (which would re-enable ttyd's copy-on-select clipboard clobber for the
        // rest of the page's life — the gate exists precisely to suppress that).
        try { window.__allowCopy = true; document.execCommand('copy'); }
        finally { window.__allowCopy = false; }
        document.body.removeChild(ta);
      } catch (_) {}
    }
    onPress(copyBtn, function () {
      var t = window.term;
      doCopy(t && t.hasSelection() ? t.getSelection() : '');
      hideCopy(); hideHandles();
      try { t.clearSelection(); } catch (_) {}
    });

    // --- iOS-style draggable selection handles -----------------------------
    // Each end gets an iOS-style handle: a thin 2px stem the height of the edge
    // cell (marks the boundary, hides no content) capped by a small knob that
    // sits ABOVE the start / BELOW the end, off the text line. Dragging a knob
    // moves that endpoint. selStart/selEnd are absolute buffer cells so the
    // handles track scrollback (onScroll -> positionHandles) and hide off-screen.
    var selStart = null, selEnd = null, hStart = null, hEnd = null, handlesOn = false, KNOB = 34;
    function scrGeom() {
      var t = window.term, el = t && t.element; if (!el) return null;
      var scr = el.querySelector('.xterm-screen') || el, r = scr.getBoundingClientRect();
      return { r: r, rowH: r.height / t.rows, colW: r.width / t.cols,
               vpY: (t.buffer && t.buffer.active && t.buffer.active.viewportY) || 0, rows: t.rows };
    }
    function edgePx(cell, atEnd) {   // buffer cell -> {x, yTop, rowH} of its left/right edge (null if off-view)
      var g = scrGeom(); if (!g) return null;
      var vr = cell.row - g.vpY;
      if (vr < 0 || vr >= g.rows) return null;
      return { x: g.r.left + (cell.col + (atEnd ? 1 : 0)) * g.colW, yTop: g.r.top + vr * g.rowH, rowH: g.rowH };
    }
    function cellCenterY(cell) { var e = edgePx(cell, false); return e ? e.yTop + e.rowH / 2 : null; }
    function before(a, b) { return a.row < b.row || (a.row === b.row && a.col < b.col); }
    function placeHandle(h, cell, isEnd) {
      var e = cell && edgePx(cell, isEnd);
      if (!e) { h.style.display = 'none'; return; }
      h.style.display = 'block';
      h.style.left = e.x + 'px'; h.style.top = e.yTop + 'px';
      h._stem.style.height = e.rowH + 'px';
      h._grab.style.top = (isEnd ? e.rowH : -KNOB) + 'px';
    }
    function positionHandles() {
      if (!handlesOn || !hStart) return;
      if (!hStart._dragging) placeHandle(hStart, selStart, false);
      if (!hEnd._dragging) placeHandle(hEnd, selEnd, true);
    }
    function hideHandles() { handlesOn = false; if (hStart) hStart.style.display = 'none'; if (hEnd) hEnd.style.display = 'none'; }
    function makeHandle(isEnd) {
      var h = document.createElement('div');   // anchor at the cell edge; stem + knob overflow it
      h.style.cssText = 'position:fixed;z-index:2147483646;width:0;height:0;display:none;pointer-events:none';
      var stem = document.createElement('div');
      stem.style.cssText = 'position:absolute;left:-1px;top:0;width:2px;background:#2d6cc0;pointer-events:none';
      var grab = document.createElement('div');   // transparent hit target holding the visible knob
      grab.style.cssText = 'position:absolute;left:' + (-KNOB / 2) + 'px;width:' + KNOB + 'px;height:' + KNOB + 'px;' +
        'pointer-events:auto;touch-action:none;-webkit-user-select:none;user-select:none';
      var dot = document.createElement('div');   // small knob capping the stem (above start / below end)
      dot.style.cssText = 'position:absolute;left:' + ((KNOB - 13) / 2) + 'px;' + (isEnd ? 'top:1px;' : 'bottom:1px;') +
        'width:13px;height:13px;border-radius:50%;background:#2d6cc0;box-shadow:0 0 0 1.5px #fff,0 1px 3px rgba(0,0,0,.4)';
      grab.appendChild(dot); h.appendChild(stem); h.appendChild(grab);
      document.body.appendChild(h);
      h._stem = stem; h._grab = grab;
      var offY = 0;
      grab.addEventListener('touchstart', function (e) {
        e.preventDefault(); e.stopPropagation(); h._dragging = true; hideCopy();
        var refY = cellCenterY(isEnd ? selEnd : selStart);   // pin the finger's offset from the cell center → no jump on grab
        offY = (refY != null) ? (e.touches[0].clientY - refY) : 0;
      }, { passive: false });
      grab.addEventListener('touchmove', function (e) {
        if (!h._dragging) return; e.preventDefault(); e.stopPropagation();
        var c = e.touches[0], cell = cellAt(c.clientX, c.clientY - offY);   // track the same point on the cell we grabbed
        if (!cell) return;
        if (isEnd) { if (before(cell, selStart)) cell = selStart; selEnd = cell; }   // clamp: never cross
        else       { if (before(selEnd, cell)) cell = selEnd; selStart = cell; }
        try { applySel(selStart, selEnd); } catch (_) {}
        placeHandle(h, cell, isEnd);
      }, { passive: false });
      grab.addEventListener('touchend', function (e) {
        if (!h._dragging) return; e.preventDefault(); e.stopPropagation(); h._dragging = false;
        var ct = e.changedTouches[0];
        if (window.term && window.term.hasSelection()) showCopy(ct.clientX, ct.clientY);
        positionHandles();
      }, { passive: false });
      return h;
    }
    function showHandles(s, en) {
      if (!hStart) { hStart = makeHandle(false); hEnd = makeHandle(true); }
      selStart = s; selEnd = en;
      if (before(selEnd, selStart)) { var t = selStart; selStart = selEnd; selEnd = t; }   // order start<=end
      handlesOn = true; hStart._dragging = false; hEnd._dragging = false;
      positionHandles();
    }
    try { window.term.onScroll(positionHandles); } catch (_) {}   // follow scrollback

    var startX = 0, startY = 0, prevY = 0, acc = 0, moved = false, lpTimer = null, selecting = false, anchor = null, startCell = null;
    var didScroll = false;   // did this gesture actually scroll the scrollback (vs a tap)
    // Resize gesture is the TWO-FINGER tap: it raises NO keyboard, so it's safe with
    // the keyboard hidden. Single-finger double-tap is deliberately NOT a resize —
    // it belongs to iOS's native text selection / Paste bubble on the editable
    // overlay, and fighting it (the old keyboard-up double-tap) also popped that menu.
    var twoFinger = false, twoFingerStart = 0;
    // Two fingers moving apart or together change the text size.
    var pinch = null, lastTwoTap = 0;
    function apart(e) {
      var a = e.touches[0], b = e.touches[1];
      return Math.sqrt(Math.pow(a.clientX - b.clientX, 2) + Math.pow(a.clientY - b.clientY, 2));
    }
    function pinchMove(e) {
      if (!pinch || e.touches.length !== 2) return;
      var by = apart(e) / pinch.from;
      if (!pinch.on && Math.abs(by - 1) < 0.12) return;      // still a two-finger tap
      pinch.on = true;
      var now = Date.now();
      if (now - pinch.at < 80) return;                       // each step redraws what runs in the shell
      if (chooseFont(Math.max(8, Math.min(24, Math.round(pinch.size * by))))) pinch.at = now;
    }
    shield.addEventListener('touchstart', function (e) {
      if (e.touches.length >= 2) {                 // two fingers → resize gesture (no keyboard)
        twoFinger = true; twoFingerStart = Date.now();
        if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
        selecting = false;
        var size = window.term && window.term.options && window.term.options.fontSize;
        pinch = e.touches.length === 2 && size ? { from: Math.max(1, apart(e)), size: size, at: 0, on: false } : null;
        return;
      }
      twoFinger = false;
      var c = e.touches[0];
      startX = c.clientX; startY = prevY = c.clientY; acc = 0; moved = false; selecting = false; anchor = null;
      // Capture the cell NOW, while the finger position and the layout agree. If
      // this becomes a long-press the keyboard animates up and scrolls the
      // terminal, so re-measuring later (at the 450ms timer) would map the stale
      // finger-y onto the shifted rows and select ~2 rows too low.
      startCell = cellAt(startX, startY);
      didScroll = false;
      hideCopy();
      if (lpTimer) clearTimeout(lpTimer);
      lpTimer = setTimeout(function () {            // held still ~0.45s → select the word
        if (moved) return;
        selecting = true;
        hideHandles();                              // drop any prior selection's handles
        var cell = startCell;                       // captured at touchstart, before any keyboard-driven scroll
        if (cell) {
          var w = wordAt(cell);
          anchor = w.s; selStart = w.s; selEnd = w.e;
          try { window.term.clearSelection(); } catch (_) {}
          applySel(w.s, w.e);
        }
      }, 450);
    }, { passive: true });
    shield.addEventListener('touchmove', function (e) {
      if (twoFinger) { e.preventDefault(); pinchMove(e); return; }   // no scroll or select with two fingers
      var c = e.touches[0], y = c.clientY;
      if (!moved && (Math.abs(c.clientX - startX) > 8 || Math.abs(y - startY) > 8)) {
        moved = true; if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
      }
      if (selecting) {                              // extend selection to the finger
        var cur = cellAt(c.clientX, y);
        if (cur && anchor) { applySel(anchor, cur); selStart = anchor; selEnd = cur; }
        e.preventDefault(); return;
      }
      var dy = y - prevY; prevY = y; acc += dy;     // else scroll the scrollback
      var t = window.term;
      if (t && t.scrollLines) {
        while (acc > 18) { cancelLatest(); scrollGesture(t, -1, c.clientX, y); acc -= 18; didScroll = true; }
        while (acc < -18) { cancelLatest(); scrollGesture(t, 1, c.clientX, y); acc += 18; didScroll = true; }
      }
      if (moved) e.preventDefault();
    }, { passive: false });
    shield.addEventListener('touchend', function (e) {
      if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
      var ct = e.changedTouches[0], now = Date.now();
      // No mouse events after the touch: they would move the focus, and the keyboard.
      e.preventDefault();

      // TWO-FINGER TAP → re-claim the terminal shape. Two fingers never focus the
      // textarea, so the keyboard never rises — this is the reliable way to resize
      // when the keyboard is HIDDEN (a single-finger double-tap there raises the
      // keyboard, and the 2nd tap lands on the just-risen keyboard and types a stray
      // key). preventDefault every touchend of the gesture so no stray focus; fire
      // once ALL fingers have lifted.
      if (twoFinger) {
        e.preventDefault();
        if (e.touches.length === 0) {              // last finger up → gesture complete
          var d2 = now - twoFingerStart; twoFinger = false;
          var pinched = pinch && pinch.on; pinch = null;
          if (pinched) lastTwoTap = 0;
          else if (d2 < 600) {
            // A second one right after it: back to the usual text size.
            var again = now - lastTwoTap < 450 && chooseFont(FONT);
            lastTwoTap = again ? 0 : now;
            if (!again) flash('↔ resized');
            claimSize();
          }   // hint stays until the user taps it (or the max-showings cap)
        }
        return;
      }

      // Long-press selection just ended → finalize it; it is never a tap.
      if (selecting) {
        selecting = false;
        var ts = window.term;
        showCopy(ct.clientX, ct.clientY);
        if (ts && ts.hasSelection() && ts.getSelection().trim()) showHandles(selStart, selEnd);
        else try { ts.clearSelection(); } catch (_) {}      // on empty space there is only Paste
        return;
      }

      // A gesture that actually SCROLLED the scrollback is not a tap — skip the tap
      // handling below. We gate on a real scroll (didScroll), not finger drift, so a
      // brief tap that merely drifted (e.g. the keyboard animating in) still counts.
      if (didScroll) return;

      // A tap ON a URL opens it in the Browser (no keyboard).
      var url = startCell && urlAt(startCell);
      if (url) {
        e.preventDefault();
        try { ov.blur(); } catch (_) {}
        try { window.open(url); } catch (_) {}
        flash('↗ opening link');
        return;
      }

      // SINGLE tap: dismiss any active (long-press) selection and raise the keyboard. It
      // must be focused right here: iOS raises it only from inside the touch handler. A
      // double tap is just two taps, NOT a resize; the two-finger tap above is that.
      try { if (window.term && window.term.hasSelection()) window.term.clearSelection(); } catch (_) {}
      hideHandles();
      if (!moved) ov.focus({ preventScroll: true });
    }, { passive: false });
    shield.addEventListener('touchcancel', function () {      // the system took the touch over
      if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
      selecting = twoFinger = false; pinch = null;
    });

    // Coach tips for the terminal's undiscoverable gestures, via the SHARED vibeCoach
    // helper (coach.js, injected before this script by server/install.sh's sub_filter).
    // Three touch tips ROTATE (one per open) so each gets airtime — one banner at a
    // time. Each shows every open until its × is tapped (persists 'done'), with a
    // max-showings cap. The two-finger tip keeps its original key ('…:2fingerhint:v2')
    // so anyone who already dismissed it stays dismissed. (The show-until-×/cap/
    // versioned-key logic used to be inline here; it now lives once in coach.js.)
    function coachTerminal() {
      if (!window.vibeCoach) return;
      var host = window.term && window.term.element;   // skip while the terminal isn't laid out (Terminal app hidden)
      if (!host || host.getBoundingClientRect().height < 40) return;
      window.vibeCoach([
        { key: 'vibetop:2fingerhint:v2', text: 'Tip: two-finger tap to resize the terminal to this screen' },
        { key: 'vibetop:tip:term-pinch:v2', text: 'Tip: pinch the terminal to change its text size; double-tap with two fingers to reset it' },
        { key: 'vibetop:tip:term-link:v1', text: 'Tip: tap a link in the terminal to open it in the Browser' },
        { key: 'vibetop:tip:term-copy:v2', text: 'Tip: long-press the terminal to copy or paste' }
      ], { surface: 'terminal', rotate: true });
    }
    setTimeout(coachTerminal, 1800);   // after the terminal has settled (it loads only when the app is opened = visible)
    document.addEventListener('visibilitychange', function () { if (!document.hidden) setTimeout(coachTerminal, 600); });

    dbg(' [overlay ready] ');
  }

  var ivTries = 0;
  var iv = setInterval(function () {
    if (window.term && document.body) { clearInterval(iv); init(); return; }
    // Stop after ~60s (600 × 100ms): if xterm never came up, the overlay can't
    // attach, so keep the interval from running for the life of a dead page.
    if (++ivTries > 600) clearInterval(iv);
  }, 100);
})();
