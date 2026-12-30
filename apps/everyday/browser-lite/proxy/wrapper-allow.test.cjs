'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const wrapper=fs.readFileSync(path.join(__dirname,'wrapper.js'),'utf8');
const names=new Function('return '+/const ALLOW=(\[[^\]]*\])/.exec(wrapper)[1])();
test('copy buttons work in a tab, and nothing that needs a prompt is passed on',()=>{
  assert.ok(names.includes('clipboard-write')&&names.includes('fullscreen'));
  for(const asks of ['clipboard-read','geolocation','display-capture'])assert.ok(!names.includes(asks),asks);
  // camera and microphone are the exception the sweep forced: the permissions policy
  // gates mediaDevices.enumerateDevices() before any prompt exists, so a realm page
  // that merely enumerates devices was rejected on load (linkedin, twitter, ebay).
  for(const asks of ['camera','microphone'])assert.ok(names.includes(asks),asks);
});
test('the page around the app passes on the same features',{skip:!fs.existsSync(path.join(__dirname,'../browser-lite.html'))},()=>{
  const allow=/id="browser"[^>]* allow="([^"]*)"/.exec(fs.readFileSync(path.join(__dirname,'../browser-lite.html'),'utf8'))[1];
  assert.deepEqual(allow.split('; '),names.map(name=>name+' *'));
});
