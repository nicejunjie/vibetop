/* Notifications: hear about a terminal that needs you, wherever you are.
 *
 * The server watches every terminal (manager/services/notifications.py _work_watch_once) and
 * logs two kinds of notice: an agent CLI that has gone silent waiting for you,
 * and a long command that finished. They reach you two ways:
 *
 *   an open, visible desktop  -> a toast here (the heartbeat carries the newest
 *                                notice id; anything newer than the last one
 *                                this browser showed is fetched and shown)
 *   everything else           -> a Web Push system notification, IF this browser
 *                                subscribed with the Notifications switch
 *
 * The server sends the push only when no desktop of yours is open, visible and
 * showing toasts, so the same notice does not arrive twice.
 *
 * ONE switch covers both. Off means this device is told nothing: no push and no
 * toast. The toast used to ignore the switch, so a desktop with notifications
 * off still got every notice. A browser that cannot do Web Push (plain HTTP, an
 * iPhone tab that is not on the Home Screen) can still turn the toasts on; the
 * choice is kept in LOCAL_KEY and the state is 'local'.
 *
 * The switch is PER DEVICE, unlike the other Start-menu switches: a push
 * subscription belongs to one browser. Turning it on must happen inside the
 * click itself (browsers only show the permission prompt for a user gesture),
 * which is why enable() calls Notification.requestPermission() before anything
 * asynchronous.
 */
(function() {
  'use strict';
  var SEEN_KEY = 'vibetop:event-seen', LOCAL_KEY = 'vibetop:notify-desktop', FRESH_SEC = 120, TOAST_MS = 9000;
  var busy = false, toastHost = null;
  var last = { state: 'off', text: 'Off' };     // what paint() last said, for the panel
  var panel = null;                            // the open panel's live nodes, or null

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
    if (!row) { last = { state: state, text: detail || state }; panelPaint(); return; }
    var text = {
      on: 'On — this device', off: 'Off', busy: 'Working…',
      local: 'On — only while this desktop is open',
      denied: 'Blocked — allow in browser settings',
      install: 'Add to Home Screen first',
      unsupported: 'Not supported in this browser'
    }[state] || state;
    row.classList.toggle('cu-on', state === 'on' || state === 'local');
    var desc = row.querySelector('.sm-desc');
    if (desc) desc.textContent = detail || text;
    last = { state: state, text: detail || text };
    panelPaint();
  }
  function refresh() {
    if (!supported()) {
      var st = ls(LOCAL_KEY) === '1' ? 'local' : needsInstall() ? 'install' : 'unsupported';
      paint(st);
      return Promise.resolve(st);
    }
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
    // No Web Push here: the switch still turns the toasts on and off.
    if (!supported()) { ls(LOCAL_KEY, ls(LOCAL_KEY) === '1' ? '0' : '1'); refresh(); return; }
    if (Notification.permission === 'denied') { paint('denied'); return; }
    busy = true;
    // Deciding on/off needs an async lookup, but the permission prompt must be
    // raised in this very call. With permission not yet granted there is
    // nothing to turn OFF, so that case can go straight to enable().
    var done = function() { busy = false; };
    if (Notification.permission !== 'granted') { enable().then(done, done); return; }
    currentSub().then(function(sub) { return sub ? disable() : enable(); }).then(done, done);
  }

  // ---- the panel ------------------------------------------------------------
  // Start ▸ Utilities ▸ Notifications opens this: the switch for THIS device, a
  // test button, and — for an admin — the contact address. That address is sent
  // to the push service (Apple, Google, Mozilla) with every notification; Apple
  // refuses to deliver without one. It used to be a line in a root-owned env
  // file that somebody had to edit by hand; it is a field here instead.
  function mk(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function panelPaint() {
    if (!panel) return;
    var on = shows();
    panel.sw.setAttribute('aria-checked', on ? 'true' : 'false');
    panel.swState.textContent = on ? 'On' : 'Off';
    panel.note.textContent = last.state === 'on' ? 'This device will be notified'
      : last.state === 'local' ? 'Only while this desktop is open'
      : last.state === 'off' ? '' : last.text;
    if (last.text && last.text.indexOf('On — but') === 0) panel.note.textContent = last.text;
    panel.test.disabled = last.state !== 'on';
  }
  function panelClose() {
    if (!panel) return;
    panel.ov.remove();
    panel = null;
    document.removeEventListener('keydown', panelKey, true);
  }
  function panelKey(e) { if (e.key === 'Escape') { e.stopPropagation(); panelClose(); } }
  function contactSection(info) {
    var box = mk('div', 'nt-contact');
    if (!info.admin) {
      box.appendChild(mk('div', 'pl-note', info.contact
        ? 'Contact address: set by the admin.'
        : 'No contact address is set, so iPhone notifications will be refused. Ask the admin to set one here.'));
      return box;
    }
    var label = mk('label', 'nt-label', 'Contact email');
    var input = mk('input', 'nt-input');
    input.type = 'email'; input.id = 'nt-contact'; input.autocomplete = 'email';
    input.placeholder = 'you@example.com';
    input.value = String(info.contactValue || '').replace(/^mailto:/, '');
    label.htmlFor = 'nt-contact';
    var save = mk('button', 'nt-btn', 'Save'); save.type = 'button';
    var note = mk('div', 'pl-note',
      'Sent to the push service (Apple, Google or Mozilla) with each notification. Apple requires it; without one, iPhone notifications are refused.');
    function submit() {
      save.disabled = true;
      post('/api/push/contact', { contact: input.value })
        .then(function(d) {
          input.value = String(d.contactValue || '').replace(/^mailto:/, '');
          note.textContent = 'Saved. It is used from the next notification on.';
        }, function(e) { note.textContent = 'Not saved: ' + (e && e.message || e); })
        .then(function() { save.disabled = false; });
    }
    save.addEventListener('click', submit);
    input.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    var line = mk('div', 'nt-line');
    line.appendChild(input); line.appendChild(save);
    box.appendChild(label); box.appendChild(line); box.appendChild(note);
    return box;
  }
  function open() {
    if (panel) return;
    var ov = mk('div', 'pl-ov'); ov.id = 'nt-ov';
    var card = mk('div', 'pl-card');
    card.setAttribute('role', 'dialog'); card.setAttribute('aria-modal', 'true'); card.setAttribute('aria-label', 'Notifications');
    var head = mk('div', 'pl-head'); head.appendChild(mk('span', null, 'Notifications'));
    var x = mk('button', 'pl-x', '✕'); x.type = 'button'; x.setAttribute('aria-label', 'Close');
    head.appendChild(x);
    var row = mk('div', 'pl-row pl-master');
    row.appendChild(mk('span', 'pl-name', 'Notify this device'));
    var note = mk('span', 'pl-note');
    var sw = mk('button', 'pl-sw'); sw.type = 'button';
    sw.setAttribute('role', 'switch'); sw.setAttribute('aria-label', 'Notify this device');
    sw.appendChild(mk('span', 'pl-knob'));
    var swState = mk('span', 'pl-state'); sw.appendChild(swState);
    row.appendChild(note); row.appendChild(sw);
    var trow = mk('div', 'pl-row');
    trow.appendChild(mk('span', 'pl-name', 'Send a test'));
    var tnote = mk('span', 'pl-note');
    var test = mk('button', 'nt-btn', 'Send'); test.type = 'button';
    trow.appendChild(tnote); trow.appendChild(test);
    var extra = mk('div', 'nt-extra');
    card.appendChild(head); card.appendChild(row); card.appendChild(trow); card.appendChild(extra);
    card.appendChild(mk('div', 'pl-foot',
      'You are told when an agent in a terminal is waiting for you, or a long command finishes.'));
    ov.appendChild(card);
    // The switch calls toggle() directly in the click: the permission prompt
    // only appears for a user gesture.
    sw.addEventListener('click', function() { toggle(); });
    test.addEventListener('click', function() {
      test.disabled = true; tnote.textContent = 'Sending…';
      var sentAt = Date.now();
      post('/api/push/test').then(function(res) {
        var sent = res.sent || [];
        var bad = sent.filter(function(s) { return s.status < 200 || s.status >= 300; });
        // Say WHICH devices: "Sent to iPhone and Mac · Chrome". The name comes
        // from the browser each one subscribed with; a site is never told a
        // device's hostname.
        var names = function(list) { return list.map(function(x) { return x.device || 'a device'; }); };
        var join = function(a) { return a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]; };
        var good = sent.filter(function(x) { return x.status >= 200 && x.status < 300; });
        tnote.textContent = !sent.length ? 'No device is subscribed'
          : !bad.length ? 'Sent to ' + join(names(good))
          : (good.length ? 'Sent to ' + join(names(good)) + '. ' : '') +
            'Refused for ' + join(bad.map(function(x) { return (x.device || 'a device') + ' (' + x.status + ')'; }));
        // "Sent" only means the push service took it. If THIS device is
        // subscribed, wait for its own receipt and say what really happened.
        if (good.length && last.state === 'on') {
          var base = tnote.textContent;
          awaitReceipt(sentAt, 12000).then(function(r) {
            if (!panel || panel.ov !== ov) return;
            tnote.textContent = base + '. ' + (
              !r ? 'This device has not received it. The push service took it, so the system is holding it back: ' +
                   'check that notifications for this site are allowed in the system settings and that Focus / Do Not Disturb is off.'
              : r.ok ? 'This device received and showed it. If nothing appeared, the system is hiding it: ' +
                       'check the notification style and Focus / Do Not Disturb in the system settings.'
              : 'This device received it but could not show it: ' + (r.why || 'unknown error') + '.');
          });
        }
      }, function(e) { tnote.textContent = 'Failed: ' + (e && e.message || e); })
        .then(function() { test.disabled = last.state !== 'on'; });
    });
    x.addEventListener('click', panelClose);
    ov.addEventListener('click', function(e) { if (e.target === ov) panelClose(); });
    document.body.appendChild(ov);
    document.addEventListener('keydown', panelKey, true);
    panel = { ov: ov, sw: sw, swState: swState, note: note, test: test };
    panelPaint();
    refresh();
    fetch('/api/push', { cache: 'no-store' }).then(function(r) { return r.json(); })
      .then(function(info) {
        if (!panel || panel.ov !== ov) return;
        var devs = info.devices || [];
        var line = mk('div', 'nt-devices pl-note', devs.length
          ? 'Your subscribed devices: ' + devs.join(', ') + '.'
          : 'None of your devices is subscribed yet.');
        extra.appendChild(line);
        extra.appendChild(contactSection(info));
      })
      .catch(function() {});
    if (sw.focus) sw.focus();
  }

  // ---- toasts on an open desktop -------------------------------------------
  // Does this device show notices at all? The desktop reports it in its
  // heartbeat, so the server only counts a desktop that will really show the
  // toast as "watching" and still pushes to the other devices otherwise.
  function shows() { return last.state === 'on' || last.state === 'local'; }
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
    var reset = ev.kind === 'claude_reset';
    var el = document.createElement('button');
    el.type = 'button';
    el.className = 'vt-toast ' + (ev.kind === 'waiting' ? 'waiting' : 'done');
    var t = document.createElement('span'); t.className = 'vt-toast-t'; t.textContent = ev.title || 'Terminal';
    var b = document.createElement('span'); b.className = 'vt-toast-b'; b.textContent = ev.body || '';
    el.appendChild(t); el.appendChild(b);
    var gone = false;
    function close() { if (gone) return; gone = true; el.remove(); }
    el.addEventListener('click', function() {
      close();
      if (reset) window.open('https://claude.ai/settings/usage', '_blank', 'noopener');
      else if (ev.n && window.vtOpenTerminal) window.vtOpenTerminal(ev.n);
    });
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
          .slice(-4).forEach(function(e) {
            if (!document.hidden && shows() && (e.kind !== 'claude_reset' || last.state !== 'on')) toast(e);
          });
      })
      .catch(function() {})
      .then(function() { fetching = false; });
  }

  // ---- receipts ---------------------------------------------------------------
  // The service worker reports every push it handles (sw.js pushReceipt). Each
  // is forwarded to the server log, so "did it arrive, did it show" can be read
  // there without asking anyone to open a console; and the test button waits
  // for the one its own push produces.
  var receipts = [], waiters = [];
  function onReceipt(r) {
    if (!r || typeof r !== 'object') return;
    receipts.push(r);
    if (receipts.length > 20) receipts.shift();
    waiters.slice().forEach(function(w) { w(r); });
    try {
      fetch('/api/clientlog', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guard: [{ k: 'push-receipt', hid: !!document.hidden }], sw: [r],
                               ua: navigator.userAgent, at: Date.now() }) }).catch(function() {});
    } catch (e) {}
  }
  // The first receipt newer than `since`, or null after `ms`.
  function awaitReceipt(since, ms) {
    return new Promise(function(resolve) {
      var had = receipts.filter(function(r) { return (r.t || 0) >= since - 2000; })[0];
      if (had) { resolve(had); return; }
      var done = false;
      function w(r) { if (done || (r.t || 0) < since - 2000) return; finish(r); }
      function finish(r) { done = true; waiters.splice(waiters.indexOf(w), 1); resolve(r); }
      waiters.push(w);
      setTimeout(function() { if (!done) finish(null); }, ms);
    });
  }

  // ---- arriving from a notification ----------------------------------------
  function openWhenReady(n, tries) {
    if (window.vtOpenTerminal) { window.vtOpenTerminal(n); return; }
    if (tries > 0) setTimeout(function() { openWhenReady(n, tries - 1); }, 250);
  }
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function(e) {
      if (e.data && e.data.type === 'vt-open-terminal' && (e.data.n | 0) > 0) openWhenReady(e.data.n | 0, 20);
      if (e.data && e.data.type === 'vt-push-receipt') onReceipt(e.data.receipt);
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

  window.vtNotify = { open: open, toggle: toggle, refresh: refresh, onHeartbeat: onHeartbeat, shows: shows };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh);
  else setTimeout(refresh, 0);
})();
