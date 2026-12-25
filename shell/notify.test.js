// notify.js through the real module in a vm sandbox, plus the service worker's
// push handlers run for real against stubbed registration/clients.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'notify.js'), 'utf8');
const SW = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const SHELL = fs.readFileSync(path.join(__dirname, 'desktop.html'), 'utf8');

function el(tag) {
  const e = { tag, className: '', textContent: '', children: [], listeners: {}, attrs: {},
    classList: { _s: new Set(), toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    appendChild(c) { c.parent = e; e.children.push(c); return c; },
    remove() { if (e.parent) e.parent.children = e.parent.children.filter((x) => x !== e); },
    setAttribute(k, v) { e.attrs[k] = v; },
    addEventListener(t, fn) { e.listeners[t] = fn; },
    querySelector: () => e.desc,
  };
  return e;
}
function load(opts = {}) {
  const store = new Map(Object.entries(opts.storage || {}));
  const row = el('row'); row.desc = el('desc');
  const body = el('body');
  const fetched = [];
  const timers = [];
  const sandbox = {
    console, Promise, JSON, Number, String, Date, Math, isFinite, URL, Uint8Array,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    location: { href: opts.href || 'https://host.example/', origin: 'https://host.example' },
    history: { replaced: null, replaceState(_a, _b, u) { this.replaced = u; } },
    isSecureContext: opts.secure !== false,
    navigator: Object.assign({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux', maxTouchPoints: 0 },
      opts.navigator || {}),
    document: { hidden: !!opts.hidden, readyState: 'complete', body, addEventListener() {},
      createElement: (t) => el(t), querySelector: (s) => (s.includes('"notify"') ? row : null) },
    fetch: (url) => { fetched.push(url); return Promise.resolve({ ok: true, json: () => Promise.resolve(opts.events || { seq: 0, events: [] }) }); },
    opened: [],
  };
  if (opts.push !== false) {
    sandbox.PushManager = function() {};
    sandbox.Notification = { permission: opts.permission || 'default', requestPermission: () => Promise.resolve('granted') };
    sandbox.navigator.serviceWorker = { addEventListener(t, fn) { sandbox.swListener = fn; },
      ready: Promise.resolve({ pushManager: { getSubscription: () => Promise.resolve(opts.sub || null) } }) };
  }
  sandbox.window = sandbox;
  sandbox.vtOpenTerminal = (n) => sandbox.opened.push(n);
  vm.runInNewContext(SRC, sandbox, { filename: 'notify.js' });
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  return { sandbox, row, body, store, fetched, timers, settle, api: sandbox.vtNotify };
}
const toasts = (g) => (g.body.children[0] ? g.body.children[0].children : []);

test('the row says what state this device is in', async () => {
  const state = async (opts) => { const g = load(opts); await g.api.refresh(); return [g.row.desc.textContent, g.row.classList.contains('cu-on')]; };
  assert.deepStrictEqual(await state({}), ['Off', false]);
  assert.deepStrictEqual(await state({ permission: 'granted', sub: { endpoint: 'x' } }), ['On — this device', true]);
  assert.deepStrictEqual(await state({ permission: 'default', sub: { endpoint: 'x' } }), ['Off', false],
    'a leftover subscription without permission is not "on"');
  assert.deepStrictEqual(await state({ permission: 'denied' }), ['Blocked — allow in browser settings', false]);
  assert.deepStrictEqual(await state({ push: false }), ['Not supported in this browser', false]);
  assert.deepStrictEqual(await state({ secure: false }), ['Not supported in this browser', false]);
  assert.deepStrictEqual(await state({ push: false, navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' } }),
    ['Add to Home Screen first', false], 'iOS only offers push to an installed app');
});

test('a new notice is fetched once and shown as a toast that opens its terminal', async () => {
  const now = Math.floor(Date.now() / 1000);
  const g = load({ permission: 'granted', sub: { endpoint: 'x' }, storage: { 'vibetop:event-seen': '4' }, events: { seq: 6, events: [
    { id: 5, kind: 'done', n: 2, t: now - 5, title: 'build finished', body: 'make — after 12m' },
    { id: 6, kind: 'waiting', n: 6, t: now - 1, title: 'vibetop is waiting for you', body: 'claude' }] } });
  await g.api.refresh();
  g.api.onHeartbeat(6);
  g.api.onHeartbeat(6);                     // a second beat while the first is in flight
  await g.settle();
  assert.deepStrictEqual(g.fetched, ['/api/work/events?after=4']);
  assert.strictEqual(g.store.get('vibetop:event-seen'), '6');
  const t = toasts(g);
  assert.deepStrictEqual(t.map((x) => x.className), ['vt-toast done', 'vt-toast waiting']);
  assert.strictEqual(t[1].children[0].textContent, 'vibetop is waiting for you');
  t[1].listeners.click();
  assert.deepStrictEqual(g.sandbox.opened, [6]);
  assert.strictEqual(toasts(g).length, 1, 'a tapped toast goes away');
  g.api.onHeartbeat(6);
  await g.settle();
  assert.strictEqual(g.fetched.length, 1, 'nothing new, nothing fetched');
});

test('what is not shown', async () => {
  const now = Math.floor(Date.now() / 1000);
  const old = { seq: 9, events: [{ id: 9, kind: 'done', n: 1, t: now - 3600, title: 'x', body: '' }] };
  // A browser that has never looked starts from now: the backlog is not news.
  let g = load({ events: old });
  g.api.onHeartbeat(9); await g.settle();
  assert.deepStrictEqual(g.fetched, []); assert.strictEqual(g.store.get('vibetop:event-seen'), '9');
  // An hour-old notice is marked seen without a toast.
  g = load({ storage: { 'vibetop:event-seen': '8' }, events: old });
  g.api.onHeartbeat(9); await g.settle();
  assert.strictEqual(toasts(g).length, 0); assert.strictEqual(g.store.get('vibetop:event-seen'), '9');
  // A hidden desktop shows no toast (the server sends the push instead).
  const fresh = { seq: 9, events: [{ id: 9, kind: 'done', n: 1, t: now, title: 'x', body: '' }] };
  g = load({ hidden: true, permission: 'granted', sub: { endpoint: 'x' }, storage: { 'vibetop:event-seen': '8' }, events: fresh });
  await g.api.refresh();
  g.api.onHeartbeat(9); await g.settle();
  assert.strictEqual(toasts(g).length, 0);
  // The switch is off: no toast either, and the notice is still marked seen so
  // turning it on later does not replay it.
  g = load({ storage: { 'vibetop:event-seen': '8' }, events: fresh });
  await g.api.refresh();
  assert.strictEqual(g.api.shows(), false);
  g.api.onHeartbeat(9); await g.settle();
  assert.strictEqual(toasts(g).length, 0); assert.strictEqual(g.store.get('vibetop:event-seen'), '9');
  // The server's log was reset (its counter is behind ours): resynchronise.
  g = load({ storage: { 'vibetop:event-seen': '50' } });
  g.api.onHeartbeat(3); await g.settle();
  assert.strictEqual(g.store.get('vibetop:event-seen'), '3'); assert.deepStrictEqual(g.fetched, []);
});

test('a browser without Web Push can still switch the toasts on', async () => {
  const now = Math.floor(Date.now() / 1000);
  const g = load({ push: false, storage: { 'vibetop:event-seen': '8' },
    events: { seq: 9, events: [{ id: 9, kind: 'waiting', n: 1, t: now, title: 'x', body: '' }] } });
  await g.api.refresh();
  assert.strictEqual(g.api.shows(), false);
  g.api.toggle();
  assert.strictEqual(g.store.get('vibetop:notify-desktop'), '1');
  assert.deepStrictEqual([g.row.desc.textContent, g.row.classList.contains('cu-on'), g.api.shows()],
    ['On — only while this desktop is open', true, true]);
  g.api.onHeartbeat(9); await g.settle();
  assert.strictEqual(toasts(g).length, 1);
  g.api.toggle();
  assert.deepStrictEqual([g.row.desc.textContent, g.api.shows()], ['Not supported in this browser', false]);
});

test('toast text is set as text, never as markup', async () => {
  const now = Math.floor(Date.now() / 1000);
  const g = load({ permission: 'granted', sub: { endpoint: 'x' }, storage: { 'vibetop:event-seen': '0' }, events: { seq: 1, events: [
    { id: 1, kind: 'done', n: 1, t: now, title: '<img src=x onerror=alert(1)>', body: '<b>x</b>' }] } });
  await g.api.refresh();
  g.api.onHeartbeat(1); await g.settle();
  const t = toasts(g)[0];
  assert.strictEqual(t.children[0].textContent, '<img src=x onerror=alert(1)>');
  assert.ok(!/innerHTML/.test(SRC), 'notify.js builds nodes; it never assigns innerHTML');
});

test('arriving from a notification opens that terminal', async () => {
  let g = load({ href: 'https://host.example/?term=6&x=1' });
  assert.deepStrictEqual(g.sandbox.opened, [6]);
  assert.strictEqual(g.sandbox.history.replaced, '/?x=1', 'the parameter is removed from the address');
  g = load({ href: 'https://host.example/?term=abc' });
  assert.deepStrictEqual(g.sandbox.opened, []);
  g = load({});
  g.sandbox.swListener({ data: { type: 'vt-open-terminal', n: 3 } });
  g.sandbox.swListener({ data: { type: 'vt-open-terminal', n: 'x' } });
  g.sandbox.swListener({ data: { type: 'other', n: 4 } });
  assert.deepStrictEqual(g.sandbox.opened, [3]);
});

test('turning it on asks for permission inside the click, before anything asynchronous', () => {
  const body = SRC.match(/function enable\(\) \{([\s\S]*?)\n  \}/)[1];
  const first = body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//'))[0];
  assert.strictEqual(first, 'var asked = Notification.requestPermission();');
  const tog = SRC.match(/function toggle\(\) \{([\s\S]*?)\n  \}/)[1];
  assert.match(tog, /if \(Notification\.permission !== 'granted'\) \{ enable\(\)/,
    'without permission, toggle() reaches enable() with no await in between');
});

// ---- the service worker ---------------------------------------------------
function sw() {
  const handlers = {};
  const shown = [], posted = [], openedWin = [];
  let clients = [];
  const self = {
    addEventListener: (t, fn) => { handlers[t] = fn; },
    registration: { showNotification: (title, o) => { shown.push({ title, o }); return Promise.resolve(); } },
    clients: { matchAll: () => Promise.resolve(clients), openWindow: (u) => { openedWin.push(u); return Promise.resolve(); } },
    location: { origin: 'https://host.example' },
  };
  const part = SW.slice(SW.indexOf('// ---- Web Push'));
  assert.ok(part.length > 200);
  const traced = [];
  const ctl = { failShow: null };
  self.registration.showNotification = (title, o) => {
    if (ctl.failShow) return Promise.reject(new Error(ctl.failShow));
    shown.push({ title, o }); return Promise.resolve();
  };
  self.Notification = { permission: 'granted' };
  const live = [];      // notifications currently on screen, by tag
  self.registration.getNotifications = ({ tag }) => Promise.resolve(live.filter((n) => n.tag === tag && !n.closed));
  const realShow = self.registration.showNotification;
  self.registration.showNotification = (title, o) => realShow(title, o).then(() => {
    live.push({ tag: o.tag, closed: false, close() { this.closed = true; } }); });
  vm.runInNewContext(part, { self, URL, String, Number, Promise, Object, Date, VERSION: 'vTEST',
    trace: async (e) => { traced.push(e); } });
  return { handlers, shown, posted, openedWin, traced, ctl, live, setClients: (c) => { clients = c; } };
}
const ev = (extra) => Object.assign({ waitUntil(p) { this.p = p; } }, extra);

test('a push always becomes a visible notification, even a malformed one', async () => {
  const s = sw();
  const good = ev({ data: { json: () => ({ title: 'T6 is waiting for you', body: 'claude', tag: 'vt-term-6', n: 6 }) } });
  s.handlers.push(good); await good.p;
  assert.strictEqual(s.shown[0].title, 'T6 is waiting for you');
  assert.strictEqual(s.shown[0].o.body, 'claude');
  assert.strictEqual(s.shown[0].o.tag, 'vt-term-6');
  assert.strictEqual(s.shown[0].o.data.n, 6);
  for (const data of [null, { json: () => { throw new Error('not json'); } }, { json: () => ({}) }]) {
    const e = ev({ data }); s.handlers.push(e); await e.p;
  }
  assert.strictEqual(s.shown.length, 4, 'a push with nothing to show still shows something');
  assert.strictEqual(s.shown[3].title, 'Vibetop');
});

test('tapping a notification focuses an open desktop on that tab, or opens one', async () => {
  const s = sw();
  const note = (n) => ({ closed: false, close() { this.closed = true; }, data: { n } });
  const win = { url: 'https://host.example/', focused: 0, msgs: [], focus() { this.focused++; return Promise.resolve(); }, postMessage(m) { this.msgs.push(m); } };
  s.setClients([{ url: 'https://host.example/t3/', focus() {}, postMessage() {} }, win]);
  let e = ev({ notification: note(6) }); s.handlers.notificationclick(e); await e.p;
  assert.ok(e.notification.closed);
  assert.strictEqual(win.focused, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(win.msgs)), [{ type: 'vt-open-terminal', n: 6 }]);
  assert.deepStrictEqual(s.openedWin, []);
  s.setClients([]);
  e = ev({ notification: note(6) }); s.handlers.notificationclick(e); await e.p;
  e = ev({ notification: note(0) }); s.handlers.notificationclick(e); await e.p;
  assert.deepStrictEqual(s.openedWin, ['/?term=6', '/']);
});

test('a Claude reset notification opens the official account usage page', async () => {
  const s = sw();
  const push = ev({ data: { json: () => ({
    kind: 'claude_reset', title: 'Claude free reset announced', body: 'Check your account'
  }) } });
  s.handlers.push(push); await push.p;
  const click = ev({ notification: { close() {}, data: s.shown[0].o.data } });
  s.handlers.notificationclick(click); await click.p;
  assert.deepStrictEqual(s.openedWin, ['https://claude.ai/settings/usage']);
});

test('notifications are hidden: no row, no script, no reset alerts, no watcher', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  assert.match(read('appreg.js'), /notify:\s+\{[^}]*hidden: true \}/);
  assert.doesNotMatch(SHELL, /<script src="\/notify\.js">/);
  assert.match(read('usage-strips.js'), /VT_RESET_ALERTS = false/);
  assert.match(read('../server/manager/services/notifications.py'), /^NOTIFICATIONS = False$/m);
});

test('the shell still has the hooks notify.js needs when it comes back', () => {
  assert.match(SW, /'\/notify\.js'/);
  assert.match(SHELL, /else if \(id === 'notify'\) \{ closeMenu\(\); if \(window\.vtNotify\) window\.vtNotify\.open\(\); \}/);
  assert.match(SHELL, /window\.vtNotify\.onHeartbeat\(d\.event_seq\)/);
  assert.match(SHELL, /vis: !document\.hidden && !!\(window\.vtNotify && window\.vtNotify\.shows\(\)\) \}\)/);
  assert.match(SHELL, /window\.vtOpenTerminal = openTerminalTab;/);
  const reg = fs.readFileSync(path.join(__dirname, 'appreg.js'), 'utf8');
  assert.match(reg, /notify:\s+\{ label: 'Notifications', [^}]*toggle: true/);
});

test('the test button says WHICH devices it reached, by name', () => {
  // The message is built from each result's `device` (the server names it from
  // the browser that subscribed; a site is never told a hostname).
  const body = SRC.slice(SRC.indexOf("post('/api/push/test').then(function(res) {"));
  const fn = body.slice(body.indexOf('{') + 1, body.indexOf("}, function(e) { tnote.textContent = 'Failed: '"));
  const run = (sent) => { const tnote = {}; new Function('res', 'tnote', 'last', 'awaitReceipt', 'panel', 'ov', 'sentAt', fn)(
    { sent }, tnote, { state: 'off' }, () => new Promise(() => {}), null, null, 0); return tnote.textContent; };
  assert.strictEqual(run([{ status: 201, device: 'iPhone' }]), 'Sent to iPhone');
  assert.strictEqual(run([{ status: 201, device: 'iPhone' }, { status: 201, device: 'Mac · Chrome' }]),
    'Sent to iPhone and Mac · Chrome');
  assert.strictEqual(run([{ status: 201, device: 'A' }, { status: 201, device: 'B' }, { status: 201, device: 'C' }]),
    'Sent to A, B and C');
  assert.strictEqual(run([{ status: 201, device: 'Mac · Chrome' }, { status: 403, device: 'iPhone' }]),
    'Sent to Mac · Chrome. Refused for iPhone (403)');
  assert.strictEqual(run([{ status: 403, device: 'iPhone' }]), 'Refused for iPhone (403)');
  assert.strictEqual(run([{ status: 201 }]), 'Sent to a device', 'an older server that sends no name');
  assert.strictEqual(run([]), 'No device is subscribed');
});

// ---- receipts: "the push service took it" is not "this device showed it" ----

test('every push leaves a receipt saying whether it could be shown', async () => {
  const s = sw();
  const win = { url: 'https://host.example/', msgs: [], postMessage(m) { this.msgs.push(JSON.parse(JSON.stringify(m))); }, focus() {} };
  s.setClients([win]);
  let e = ev({ data: { json: () => ({ title: 't', tag: 'vt-test', kind: 'test', n: 0 }) } });
  s.handlers.push(e); await e.p;
  assert.strictEqual(s.traced.length, 1);
  const r = s.traced[0];
  assert.deepStrictEqual([r.how, r.ok, r.tag, r.kind, r.perm, r.data, r.parsed, r.v],
    ['push', true, 'vt-test', 'test', 'granted', true, true, 'vTEST']);
  assert.ok(Math.abs(r.t - Date.now()) < 5000);
  assert.deepStrictEqual(win.msgs.map((m) => m.type), ['vt-push-receipt'], 'an open desktop is told');
  assert.strictEqual(win.msgs[0].receipt.ok, true);
  // The browser refuses to show it: that is recorded with the reason, not lost.
  s.ctl.failShow = 'No notification permission has been granted for this origin.';
  e = ev({ data: { json: () => ({ title: 't', tag: 'vt-term-6', kind: 'waiting' }) } });
  s.handlers.push(e); await e.p;
  assert.strictEqual(s.traced[1].ok, false);
  assert.match(s.traced[1].why, /No notification permission/);
  assert.strictEqual(win.msgs[1].receipt.ok, false);
});

test('a receipt is forwarded to the server log and resolves a waiting test', async () => {
  const g = load({ permission: 'granted', sub: { endpoint: 'x' } });
  const posted = [];
  g.sandbox.fetch = (url, opt) => { posted.push({ url, body: opt && opt.body && JSON.parse(opt.body) }); return Promise.resolve({ ok: true, json: () => Promise.resolve({}) }); };
  g.sandbox.swListener({ data: { type: 'vt-push-receipt', receipt: { how: 'push', ok: true, t: Date.now(), tag: 'vt-test' } } });
  g.sandbox.swListener({ data: { type: 'vt-push-receipt', receipt: 'junk' } });
  await g.settle();
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].url, '/api/clientlog');
  assert.strictEqual(posted[0].body.guard[0].k, 'push-receipt');
  assert.deepStrictEqual([posted[0].body.sw[0].how, posted[0].body.sw[0].ok], ['push', true]);
  assert.match(SRC, /awaitReceipt\(sentAt, 12000\)/, 'the test button waits for this device\'s own receipt');
  assert.match(SRC, /This device has not received it\./);
  assert.match(SRC, /This device received and showed it\./);
  assert.match(SRC, /This device received it but could not show it: /);
});

test('a second notice about the same terminal closes the first, so it alerts again', async () => {
  // Safari ignores `renotify`: a same-tag notification silently replaced the
  // old one — no banner — so after the first, nothing visible happened.
  const s = sw();
  const push = async (tag) => { const e = ev({ data: { json: () => ({ title: 't', tag }) } }); s.handlers.push(e); await e.p; };
  await push('vt-term-6');
  await push('vt-term-2');
  await push('vt-term-6');
  assert.deepStrictEqual(s.live.map((n) => n.tag + ':' + n.closed),
    ['vt-term-6:true', 'vt-term-2:false', 'vt-term-6:false'], 'the older notice for that terminal was closed first');
  assert.deepStrictEqual(s.traced.map((r) => r.replaced), [0, 0, 1], 'and the receipt says so');
  // A browser without getNotifications still shows the notification.
  const t = sw();
  t.handlers.push; // (same handlers object shape)
  const part = SW.slice(SW.indexOf('// ---- Web Push'));
  assert.match(part, /catch \(_\) \{ return -1; \}/);
});
