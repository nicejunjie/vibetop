// Injected into the desktop and every /tN/ page by srv.py. The terminal's socket is fake (it
// echoes what is typed). The desktop runs the JavaScript ios.py sends; what the pages do goes
// to /log. Frames are same-origin, so the desktop can look into every one of them.
(function () {
  function log(kind, data) {
    try { fetch('/log', { method: 'POST', body: JSON.stringify([Date.now() % 1e7, window.__desk ? 'desk' : 'term', kind, data]) }); } catch (e) {}
  }
  window.onerror = function (m, src, line) { log('error', m + ' ' + (src || '').split('/').pop() + ':' + line); };
  if (window.__desk) {
    var last = 0;
    window.addEventListener('load', function () { setTimeout(log, 500, 'desk', [innerWidth, innerHeight, !!navigator.standalone]); });
    visualViewport.addEventListener('resize', function () {
      var h = Math.round(visualViewport.height);
      if (Math.abs(h - last) > 40) { last = h; log('vvH', h); }
    });
    var boot = Math.random().toString(36).slice(2), first = 1;
    (function next() {
      var url = '/page/next?boot=' + boot + '&first=' + first; first = 0;
      fetch(url).then(function (r) { return r.json(); }).then(function (c) {
        if (!c.id) return next();
        Promise.resolve().then(function () { return (0, eval)(c.js); }).then(function (v) { return v === undefined ? null : v; },
          function (e) { return 'ERROR ' + e; }).then(function (v) {
          return fetch('/page/done', { method: 'POST', body: JSON.stringify({ id: c.id, result: v }) });
        }).then(next, next);
      }, function () { setTimeout(next, 1000); });
    })();
    return;
  }
  function WS() {
    var s = this, enc = new TextEncoder(), lines = '\x1b[?2004h';
    s.readyState = 0; s.on = {};
    for (var i = 0; i < 60; i++) lines += 'line ' + i + ' hello world some words here\r\n';
    setTimeout(function () {
      s.readyState = 1; s.fire('open', {});
      ['1test', '2{}', '0' + lines + '$ '].forEach(function (m) { s.fire('message', { data: enc.encode(m).buffer }); });
    }, 150);
  }
  WS.prototype = {
    fire: function (k, e) { e.type = k; e.target = this; if (this['on' + k]) this['on' + k](e); (this.on[k] || []).forEach(function (f) { f(e); }); },
    addEventListener: function (k, f) { (this.on[k] = this.on[k] || []).push(f); }, removeEventListener: function () {}, close: function () {},
    send: function (d) {
      var s = typeof d === 'string' ? d : new TextDecoder().decode(d);
      if (s[0] !== '0') return;
      log('sent', s.slice(1));
      this.fire('message', { data: new TextEncoder().encode('0' + s.slice(1).replace(/\x1b\[20[01]~/g, '').replace(/\r/g, '\r\n$ ').replace(/\x7f/g, '\b \b')).buffer });
    }
  };
  WS.CONNECTING = 0; WS.OPEN = 1; WS.CLOSING = 2; WS.CLOSED = 3;
  if (window.__fakeSocket) window.WebSocket = WS;
  var iv = setInterval(function () {
    var o = window.__termOverlay; if (!o) return;
    clearInterval(iv); log('terminal', 'ready');
    ['focus', 'blur', 'paste'].forEach(function (k) { o.addEventListener(k, function () { log('input-' + k, 1); }); });
  }, 100);
})();
