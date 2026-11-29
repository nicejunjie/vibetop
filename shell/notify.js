/* Notifications: hear about a terminal that needs you, wherever you are.
 *
 * The server watches every terminal (terminal-manager.py _work_watch_once) and
 * logs two kinds of notice: an agent CLI that has gone silent waiting for you,
 * and a long command that finished. They reach you two ways:
 *
 *   an open, visible desktop  -> a toast here (the heartbeat carries the newest
 *                                notice id; anything newer than the last one
 *                                this browser showed is fetched and shown)
 *   everything else           -> a Web Push system notification, IF this browser
 *                                subscribed with the Notifications switch
 *
 * The server sends the push only when no desktop of yours is open and visible,
 * so the same notice does not arrive twice.
 *
 * The switch is PER DEVICE, unlike the other Start-menu switches: a push
 * subscription belongs to one browser. Turning it on must happen inside the
 * click itself (browsers only show the permission prompt for a user gesture),
 * which is why enable() calls Notification.requestPermission() before anything
 * asynchronous.
 */
(function() {
  'use strict';
  var SEEN_KEY = 'vibetop:event-seen', FRESH_SEC = 120, TOAST_MS = 9000;
  var busy = false, toastHost = null;

  function ls(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) {}
    return null;
  }
  function supported() {
    return !!(window.isSecureContext && navigator.serviceWorker && window.PushManager && window.Notification);
  }
  // iOS only offers Web Push to a site added to the Home Screen.
  function needsInstall() {
    var ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
              (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
                     navigator.standalone === true;
    return ios && !standalone;
  }
  function keyBytes(b64) {
    var s = atob((b64 + '==='.slice((b64.length + 3) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                         body: JSON.stringify(body || {}) })
      .then(function(r) { return r.json().then(function(d) { if (!r.ok) throw new Error(d.error || r.status); return d; }); });
  }
  function currentSub() {
    return navigator.serviceWorker.ready.then(function(reg) { return reg.pushManager.getSubscription(); });
  }

  // ---- the Start-menu row ------------------------------------------------
  function paint(state, detail) {
    var row = document.querySelector('.sm-item[data-id="notify"]');
    if (!row) return;
    var text = {
      on: 'On — this device', off: 'Off', busy: 'Working…',
      denied: 'Blocked — allow in browser settings',
      install: 'Add to Home Screen first',
      unsupported: 'Not supported in this browser'
    }[state] || state;
    row.classList.toggle('cu-on', state === 'on');
    var desc = row.querySelector('.sm-desc');
    if (desc) desc.textContent = detail || text;
  }
  function refresh() {
    if (!supported()) { paint(needsInstall() ? 'install' : 'unsupported'); return Promise.resolve('unsupported'); }
    if (Notification.permission === 'denied') { paint('denied'); return Promise.resolve('denied'); }
    return currentSub().then(function(sub) {
      var st = sub && Notification.permission === 'granted' ? 'on' : 'off';
      paint(st);
      return st;
    }).catch(function() { paint('off'); return 'off'; });
  }
  function subscribe(reg, key) {
    var opts = { userVisibleOnly: true, applicationServerKey: keyBytes(key) };
    return reg.pushManager.subscribe(opts).catch(function(err) {
      // A subscription made with an older server key blocks a new one.
      return reg.pushManager.getSubscription().then(function(old) {
        if (!old) throw err;
        return old.unsubscribe().then(function() { return reg.pushManager.subscribe(opts); });
      });
    });
  }
  function enable() {
    // FIRST, synchronously inside the click: the permission prompt.
    var asked = Notification.requestPermission();
    paint('busy');
    return Promise.resolve(asked).then(function(perm) {
      if (perm !== 'granted') { paint(perm === 'denied' ? 'denied' : 'off'); return; }
      return Promise.all([fetch('/api/push').then(function(r) { return r.json(); }), navigator.serviceWorker.ready])
        .then(function(got) { return subscribe(got[1], got[0].key); })
        .then(function(sub) { return post('/api/push/subscribe', { subscription: sub.toJSON() }); })
        .then(function() { return post('/api/push/test'); })
        .then(function(res) {
          var bad = (res.sent || []).filter(function(s) { return s.status < 200 || s.status >= 300; });
          paint('on', bad.length ? 'On — but the test was refused (' + bad[0].status + ')' : null);
        });
    }).catch(function(e) { paint('off', 'Could not turn on: ' + (e && e.message || e)); });
  }
  function disable() {
    paint('busy');
    return currentSub().then(function(sub) {
      if (!sub) return;
      var endpoint = sub.endpoint;
      return sub.unsubscribe().then(function() { return post('/api/push/unsubscribe', { endpoint: endpoint }); });
    }).then(function() { paint('off'); }, function() { refresh(); });
  }
  function toggle() {
    if (busy) return;
    if (!supported()) { refresh(); return; }
    if (Notification.permission === 'denied') { paint('denied'); return; }
    busy = true;
    // Deciding on/off needs an async lookup, but the permission prompt must be
    // raised in this very call. With permission not yet granted there is
    // nothing to turn OFF, so that case can go straight to enable().
    var done = function() { busy = false; };
    if (Notification.permission !== 'granted') { enable().then(done, done); return; }
    currentSub().then(function(sub) { return sub ? disable() : enable(); }).then(done, done);
  }

  // ---- toasts on an open desktop -------------------------------------------
  function host() {
    if (toastHost) return toastHost;
    toastHost = document.createElement('div');
    toastHost.className = 'vt-toasts';
    toastHost.setAttribute('role', 'status');
    toastHost.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastHost);
    return toastHost;
  }
  function toast(ev) {
    var el = document.createElement('button');
    el.type = 'button';
    el.className = 'vt-toast ' + (ev.kind === 'waiting' ? 'waiting' : 'done');
    var t = document.createElement('span'); t.className = 'vt-toast-t'; t.textContent = ev.title || 'Terminal';
    var b = document.createElement('span'); b.className = 'vt-toast-b'; b.textContent = ev.body || '';
    el.appendChild(t); el.appendChild(b);
    var gone = false;
    function close() { if (gone) return; gone = true; el.remove(); }
    el.addEventListener('click', function() { close(); if (ev.n && window.vtOpenTerminal) window.vtOpenTerminal(ev.n); });
    host().appendChild(el);
    setTimeout(close, TOAST_MS);
  }
  var fetching = false;
  function onHeartbeat(seq) {
    seq = Number(seq) || 0;
    var raw = ls(SEEN_KEY), seen = Number(raw);
    // A browser that has never looked starts from "now": the backlog is not news.
    // So does one whose marker is AHEAD of the server (the log was reset).
    if (raw === null || !isFinite(seen) || seen > seq) { ls(SEEN_KEY, String(seq)); return; }
    if (seq <= seen || fetching) return;
    fetching = true;
    fetch('/api/work/events?after=' + seen, { cache: 'no-store' })
      .then(function(r) { return r.json(); })
      .then(function(d) {
        ls(SEEN_KEY, String(d.seq || seq));
        var now = Date.now() / 1000;
        (d.events || []).filter(function(e) { return now - (e.t || 0) <= FRESH_SEC; })
          .slice(-4).forEach(function(e) { if (!document.hidden) toast(e); });
      })
      .catch(function() {})
      .then(function() { fetching = false; });
  }

  // ---- arriving from a notification ----------------------------------------
  function openWhenReady(n, tries) {
    if (window.vtOpenTerminal) { window.vtOpenTerminal(n); return; }
    if (tries > 0) setTimeout(function() { openWhenReady(n, tries - 1); }, 250);
  }
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function(e) {
      if (e.data && e.data.type === 'vt-open-terminal' && (e.data.n | 0) > 0) openWhenReady(e.data.n | 0, 20);
    });
  }
  try {
    var u = new URL(location.href), tn = Number(u.searchParams.get('term')) | 0;
    if (u.searchParams.has('term')) {
      u.searchParams.delete('term');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
      if (tn > 0) openWhenReady(tn, 40);
    }
  } catch (e) {}

  window.vtNotify = { toggle: toggle, refresh: refresh, onHeartbeat: onHeartbeat };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh);
  else setTimeout(refresh, 0);
})();
