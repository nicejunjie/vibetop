'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resourceFlags, resourceTypeFor } = require('./resource-type.cjs');
const { createResolver } = require('./adapter.cjs');

// The rule itself, hermetically: `resource-type-parity.test.cjs` is what proves it agrees
// with the engine being replaced, but that needs the old engine installed, and this
// directory is supposed to be readable and testable without it.

test('the constructs that say what they are', () => {
  assert.deepEqual(
    Object.fromEntries([
      ['iframe', { tag: 'iframe', attribute: 'src' }],
      ['frame', { tag: 'frame', attribute: 'src' }],
      ['form', { tag: 'form', attribute: 'action' }],
      ['input', { tag: 'input', attribute: 'formaction' }],
      ['button', { tag: 'button', attribute: 'formaction' }],
      ['script', { tag: 'script', attribute: 'src' }],
      ['object', { tag: 'object', attribute: 'data' }],
      ['embed', { tag: 'embed', attribute: 'src' }],
      ['link[rel=import]', { tag: 'link', attribute: 'href', rel: 'import' }],
      ['link[rel=modulepreload]', { tag: 'link', attribute: 'href', rel: 'modulepreload' }],
      ['link[rel=preload][as=script]', { tag: 'link', attribute: 'href', rel: 'preload', as: 'script' }],
    ].map(([name, where]) => [name, resourceTypeFor(where)])),
    {
      iframe: 'i', frame: 'i', form: 'f', input: 'f', button: 'f', script: 's', object: 'i', embed: 'i',
      'link[rel=import]': 'h', 'link[rel=modulepreload]': 's', 'link[rel=preload][as=script]': 's',
    });
});

test('everything else says nothing, which is the document\'s own type', () => {
  for (const where of [
    { tag: 'a', attribute: 'href' },
    { tag: 'link', attribute: 'href', rel: 'stylesheet' },
    { tag: 'link', attribute: 'href', rel: 'preload', as: 'image' },
    { tag: 'img', attribute: 'src' },
    { tag: 'video', attribute: 'poster' },
    { tag: 'track', attribute: 'src' },
    { tag: 'base', attribute: 'href' },
    {},
  ]) assert.equal(resourceTypeFor(where), null, JSON.stringify(where) + ' asks for nothing');
  assert.deepEqual(resourceFlags({ tag: 'a', attribute: 'href' }), {}, 'and asks for no flags, not an empty string of them');
});

test('a preload is a script by `as`, not by being a preload', () => {
  // The distinction is the measured one: `as=image` is an image and the door should not
  // be told to fetch it as a script.
  assert.equal(resourceTypeFor({ tag: 'link', attribute: 'href', rel: 'preload', as: 'SCRIPT' }), 's',
    'the attribute value is case-insensitive, as HTML is');
  assert.equal(resourceTypeFor({ tag: 'link', attribute: 'href', rel: 'preload', as: 'font' }), null);
  assert.equal(resourceTypeFor({ tag: 'link', attribute: 'href', rel: 'preconnect' }), null);
});

test('the resolver hands the type to the codec only for an HTML attribute', () => {
  const calls = [];
  const resolve = createResolver({
    baseUrl: 'https://site.example/dir/page.html',
    url: (destination, options) => { calls.push(options); return 'P'; },
  });
  resolve('/f', { tag: 'iframe', attribute: 'src' });
  resolve('/bg.png', { tag: 'div', attribute: 'style', css: true });
  resolve('/next', { redirect: true });
  resolve('/clip.ts', { kind: 'hls' });
  resolve('/x', {});
  assert.equal(calls[0].resourceType, 'i', 'a frame says so: ' + JSON.stringify(calls[0]));
  for (const [index, options] of calls.slice(1).entries())
    assert.equal(options.resourceType, undefined, 'nothing else adds a type: ' + index + ' ' + JSON.stringify(options));
  assert.deepEqual(calls[0].where, { tag: 'iframe', attribute: 'src' }, 'and `where` still travels, for whoever logs a rewrite');
});

test('a value that is not a request never reaches the codec, typed or not', () => {
  const calls = [];
  const resolve = createResolver({ baseUrl: 'https://site.example/a/b', url: () => { calls.push(1); return 'P'; } });
  for (const value of ['', '#top', 'data:image/png;base64,AAA', 'mailto:a@b.c', 'javascript:void(0)'])
    assert.notEqual(resolve(value, { tag: 'a', attribute: 'href' }), undefined, value);
  assert.equal(calls.length, 0, 'the resolver refused them all: ' + calls.length);
});
