'use strict';
// "Link revoked" used to appear before the server had answered, so a failed
// revoke left a public link alive that its owner believed was gone.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const html = fs.readFileSync(__dirname + '/filesx.html', 'utf8');

function slice(name) {
  const start = html.indexOf('  function ' + name + '(');
  assert.ok(start > 0, name);
  return html.slice(start, html.indexOf('\n  }', start) + 4);
}
function node(tag, cls, text) {
  const n = { tag, cls, textContent: text || '', kids: [], on: {}, disabled: false };
  n.appendChild = k => { n.kids.push(k); return k; };
  n.addEventListener = (e, f) => { n.on[e] = f; };
  n.setAttribute = n.focus = n.select = () => {};
  n.all = () => n.kids.flatMap(k => [k, ...(k.all ? k.all() : [])]);
  return n;
}
function dialog(reply) {
  const c = vm.createContext({
    toasts: [], closed: 0, el: node, TTL_OPTS: [], navigator: {}, Error,
    expiryText: () => 'Expires in 7d', copyText() {}, manageShares() {},
    toast: t => c.toasts.push(t), shareApi: reply
  });
  vm.runInContext(slice('revokeShare') + slice('renderShareLink'), c);
  const card = node('div');
  c.renderShareLink({ card, close() { c.closed++; } }, { token: 't', url: 'u', name: 'f' });
  const find = t => card.all().find(k => k.textContent === t);
  return { c, card, revoke: find('Revoke'), status: find('Expires in 7d') };
}
const settle = () => new Promise(r => setImmediate(r));

test('a confirmed revoke says so and closes', async () => {
  const d = dialog(() => Promise.resolve({ ok: true, removed: true }));
  d.revoke.on.click();
  assert.deepEqual([...d.c.toasts], [], 'claimed success before the answer');
  await settle();
  assert.deepEqual([...d.c.toasts], ['Link revoked']);
  assert.equal(d.c.closed, 1);
});
for (const [name, reply] of [
  ['offline', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['refused', () => Promise.resolve({ error: 'x' })]
]) test('a failed revoke (' + name + ') keeps the dialog and says the link still works', async () => {
  const d = dialog(reply);
  d.revoke.on.click();
  await settle();
  assert.deepEqual([...d.c.toasts], []);
  assert.equal(d.c.closed, 0);
  assert.match(d.status.textContent, /still works/);
  assert.equal(d.revoke.disabled, false, 'cannot try again');
});
