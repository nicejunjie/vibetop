'use strict';
// Chrome offers "zstd" in Accept-Encoding. The engine decodes only gzip,
// deflate and br, so Lite used to strip zstd from the forwarded header, which
// made a Chrome user look like an older browser to the site. Node 22.15+ has
// zstd in zlib: decode and re-encode it like the others, and forward the
// browser's Accept-Encoding as it is.
function zstdSupported() { return typeof require('node:zlib').zstdDecompress==='function'; }
module.exports={zstdSupported};
