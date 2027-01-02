'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
test('the page pruner removes feed/player ads from YouTube data and keeps videos',()=>{
  const vm=require('node:vm');
  const {pageScript}=require('./youtube-adblock.cjs');
  const sandbox={};sandbox.window=sandbox;
  sandbox.document={createElement:()=>({}),documentElement:{appendChild(){}}};
  vm.createContext(sandbox);vm.runInContext(pageScript('www.youtube.com'),sandbox);
  const feed={contents:{twoColumnBrowseResultsRenderer:{tabs:[{tabRenderer:{content:{richGridRenderer:{
    masthead:{},mastheadAd:{x:1},
    contents:[{richItemRenderer:{content:{adSlotRenderer:{}}}},{richItemRenderer:{content:{videoRenderer:{videoId:'a'}}}},
      {richSectionRenderer:{content:{statementBannerRenderer:{}}}},{richItemRenderer:{content:{videoRenderer:{videoId:'b'}}}}]}}}}]}}};
  // As YouTube's inline <script> assigns it:
  sandbox.ytInitialData=feed;
  const grid=sandbox.ytInitialData.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer;
  assert.deepEqual(JSON.parse(JSON.stringify(grid.contents)).map(i=>i.richItemRenderer.content.videoRenderer.videoId),['a','b']);
  assert.equal('mastheadAd' in grid,false);
  // A youtubei JSON response parsed later:
  const pad='x'.repeat(300);
  const player=vm.runInContext('JSON.parse('+JSON.stringify(JSON.stringify({adPlacements:[1],playerAds:[1],streamingData:{f:pad},playerConfig:{adPlaybackConfig:{},audioConfig:{}}}))+')',sandbox);
  assert.deepEqual(JSON.parse(JSON.stringify(player)),{streamingData:{f:pad},playerConfig:{audioConfig:{}}});
  // Other sites get nothing.
  assert.equal(pageScript('example.com'),'');
  assert.notEqual(pageScript('m.youtube.com'),'');
});
