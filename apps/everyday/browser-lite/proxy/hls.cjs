'use strict';
// Native HLS players (iOS/macOS Safari <video src=...m3u8>) resolve playlist
// URIs themselves, so a path-absolute "/amplify_video/..." escapes the proxy
// prefix and reaches the realm root. Rewrite HLS playlists fetched outside
// XHR/fetch; script players (hls.js) go through the client-side engine already.
const HLS_MIME=/^\s*(application|audio)\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl)\s*(;|$)/i;
function rewritePlaylist(playlist, urlReplacer) {
  return playlist.split('\n').map(raw=>{
    const line=raw.trim();
    if(!line)return raw;
    if(line[0]==='#')return raw.replace(/URI="([^"]*)"/g,(_m,uri)=>'URI="'+urlReplacer(uri)+'"');
    return urlReplacer(line);
  }).join('\n');
}
// A rewritten playlist has a different length, so a byte range of the
// original would cut it at the wrong place. Playlists are small: fetch whole.
function playlistRange(value,ctx) {
  try {if(/\.m3u8$/i.test(new URL(ctx.dest.url).pathname))return undefined;} catch {}
  return value;
}
module.exports={rewritePlaylist,playlistRange,isHls:type=>HLS_MIME.test(type||'')};
