/* Files (native) — the pure half.
 *
 * Path arithmetic, name formatting and type classification, with every piece of
 * app state passed in rather than closed over. No DOM, no fetch, no storage:
 * that rule is what makes this file testable, and it is the only rule here.
 *
 * Why only this much. The interaction layer in filesx.html (verbs, selection,
 * the context menu, the editor, the layout engine) is both the part still
 * moving and the part a unit test cannot reach; extracting it would churn code
 * that is about to change. These helpers are the settled part.
 *
 * filesx.html keeps thin wrappers over these so its ~200 call sites read exactly
 * as they did. Load order: this tag comes before the page's own <script>.
 */
(function (root) {
  'use strict';

  // Office formats OnlyOffice will open. MUST stay in step with OFFICE_RE in
  // server/manager/services/office.py — the client decides whether to offer "Edit in
  // Office" and the server decides whether to serve it; disagree and a file
  // either offers an action that 404s or hides one that would have worked.
  // filesx-core.test.js asserts the two lists are identical.
  var OFF_RE = /\.(docx?|docm|dotx?|dotm|xlsx?|xlsm|xlsb|xltx?|xltm|pptx?|pptm|ppsx?|ppsm|potx?|potm|odt|ods|odp|ott|ots|otp|rtf|csv|tsv)$/i;
  // Shown by our own table page (table.html); Edit still goes to OnlyOffice.
  var TABLE_RE = /\.(csv|tsv)$/i;
  var IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|heic|heif|tiff?)$/i;
  var VID_RE = /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ogv|mpg|mpeg|ts|m2ts|3gp)$/i;
  var AUD_RE = /\.(mp3|wav|flac|ogg|m4a|aac|opus|wma)$/i;
  var ARC_RE = /\.(zip|tar|gz|tgz|xz|bz2|7z|rar|zst)$/i;

  var KIND_MAP = {
    png: 'PNG image', jpg: 'JPEG image', jpeg: 'JPEG image', gif: 'GIF image',
    webp: 'WebP image', svg: 'SVG image', heic: 'HEIC image', bmp: 'Bitmap image',
    tif: 'TIFF image', tiff: 'TIFF image', ico: 'Icon image', avif: 'AVIF image',
    mp4: 'MPEG-4 video', mkv: 'Matroska video', mov: 'QuickTime video',
    avi: 'AVI video', webm: 'WebM video',
    mp3: 'MP3 audio', flac: 'FLAC audio', wav: 'WAV audio', m4a: 'M4A audio', ogg: 'Ogg audio',
    pdf: 'PDF document', doc: 'Word document', docx: 'Word document',
    xls: 'Excel spreadsheet', xlsx: 'Excel spreadsheet',
    ppt: 'PowerPoint presentation', pptx: 'PowerPoint presentation',
    odt: 'OpenDocument text', ods: 'OpenDocument spreadsheet', odp: 'OpenDocument presentation',
    txt: 'Plain text', md: 'Markdown text', csv: 'CSV text', json: 'JSON file',
    yaml: 'YAML file', yml: 'YAML file', log: 'Log file', ipynb: 'Jupyter notebook',
    zip: 'ZIP archive', tar: 'tar archive', gz: 'gzip archive', tgz: 'gzip archive',
    xz: 'xz archive', bz2: 'bzip2 archive', '7z': '7-Zip archive', rar: 'RAR archive',
    py: 'Python script', sh: 'Shell script', js: 'JavaScript file', ts: 'TypeScript file',
    c: 'C source', h: 'C header', cpp: 'C++ source', go: 'Go source', rs: 'Rust source',
    java: 'Java source', html: 'HTML file', css: 'CSS file',
    iso: 'Disk image', deb: 'Debian package', rpm: 'RPM package',
    exe: 'Windows program', dmg: 'macOS disk image'
  };

  // Resolve user input (absolute, relative, ~, . and ..) against the folder the
  // user is standing in. `cwd` and `home` are passed because a path helper that
  // reads app state cannot be tested and cannot be reused.
  function normPath(input, cwd, home) {
    var p = (input || '').trim();
    if (!p) return null;
    if (p === '~') p = home || '/';
    else if (p.slice(0, 2) === '~/') p = (home || '') + p.slice(1);
    if (p.charAt(0) !== '/') p = (cwd === '/' || !cwd ? '' : cwd) + '/' + p;
    var out = [];
    p.split('/').forEach(function (seg) {
      if (!seg || seg === '.') return;
      if (seg === '..') { out.pop(); return; }
      out.push(seg);
    });
    return '/' + out.join('/');
  }

  // A path shown relative to the folder in view, for search results that live
  // deeper. Returns '' when the file is in the current folder itself.
  function relParent(abs, cwd) {
    var dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
    if (dir === cwd) return '';
    var root = cwd === '/' ? '/' : cwd + '/';
    return dir.indexOf(root) === 0 ? dir.slice(root.length) : dir;
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    var u = ['KB', 'MB', 'GB', 'TB'], i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return (n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
  }

  // Relative timestamps. `nowMs` is injected so the tests are not a clock race;
  // `exact` is the user's "show exact dates" preference.
  function fmtRel(ts, short, exact, nowMs) {
    if (exact) return new Date(ts * 1000).toLocaleString();
    var s = (nowMs === undefined ? Date.now() : nowMs) / 1000 - ts;
    if (s < 45) return short ? 'now' : 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm' + (short ? '' : ' ago');
    if (s < 86400) return Math.round(s / 3600) + 'h' + (short ? '' : ' ago');
    if (s < 86400 * 7) return Math.round(s / 86400) + 'd' + (short ? '' : ' ago');
    var d = new Date(ts * 1000), now = new Date(nowMs === undefined ? Date.now() : nowMs);
    if (d.getFullYear() === now.getFullYear())
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return short ? d.toLocaleDateString(undefined, { year: '2-digit', month: 'numeric', day: 'numeric' })
                 : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  // Folders come first by name and by size (a folder has no size of its own). By DATE they
  // mix with the files: "newest first" has to mean the top row is the newest thing here,
  // and a hundred old folders above the file written a minute ago is not that.
  function compareEntries(a, b, key, asc) {
    var dir = asc ? 1 : -1, c = 0;
    if (key !== 'mtime' && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (key === 'size') c = a.size - b.size;
    else if (key === 'mtime') c = a.mtime - b.mtime;
    if (c) return c * dir;
    c = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return key === 'name' ? c * dir : c;                     // ties break by name, always A→Z
  }

  function iconFor(name, isDir) {
    if (isDir) return '\uD83D\uDCC1';
    if (IMG_RE.test(name)) return '\uD83D\uDDBC\uFE0F';
    if (VID_RE.test(name)) return '\uD83C\uDFAC';
    if (AUD_RE.test(name)) return '\uD83C\uDFB5';
    if (ARC_RE.test(name)) return '\uD83D\uDCE6';
    if (/\.pdf$/i.test(name)) return '\uD83D\uDCD5';
    if (/\.(docx?|odt)$/i.test(name)) return '\uD83D\uDCD8';
    if (/\.(xlsx?|ods|csv)$/i.test(name)) return '\uD83D\uDCD7';
    if (/\.(pptx?|odp)$/i.test(name)) return '\uD83D\uDCD9';
    return '\uD83D\uDCC4';
  }

  function kindOf(name, isDir) {
    if (isDir) return 'Folder';
    var dot = (name || '').lastIndexOf('.');
    var ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    if (KIND_MAP[ext]) return KIND_MAP[ext];
    return ext ? ext.toUpperCase() + ' file' : 'File';
  }

  function fmtMode(mode) {                          // low 9 bits -> "rwxr-xr-x"
    var s = '', ch = 'rwx';
    for (var i = 8; i >= 0; i--) s += ((mode >> i) & 1) ? ch[(8 - i) % 3] : '-';
    return s;
  }

  // The naming half of freeName(): "report.txt" -> "report (2).txt". The probing
  // half stays in the page, because it talks to the server.
  function nextName(name, n) {
    var dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(0, dot) + ' (' + n + ')' + name.slice(dot)
                   : name + ' (' + n + ')';
  }

  // Arrow-key step over a listing laid out `cols` tiles per line (1 = a flat
  // list). Finder's rules: Left/Right walk the order, Up/Down move a whole
  // line, the top and bottom lines hold rather than wrap, and Down from a line
  // above a SHORT last line lands on its last tile instead of going nowhere.
  // `i` is the current index (-1 = nothing selected: any arrow picks the first).
  function gridStep(i, key, cols, n) {
    if (n <= 0) return -1;
    cols = Math.max(1, cols | 0);
    if (i < 0) return 0;
    if (i >= n) i = n - 1;
    var line = Math.floor(i / cols), lastLine = Math.floor((n - 1) / cols);
    if (key === 'ArrowLeft') return Math.max(0, i - 1);
    if (key === 'ArrowRight') return Math.min(n - 1, i + 1);
    if (key === 'ArrowUp') return line === 0 ? i : i - cols;
    if (key === 'ArrowDown') return line === lastLine ? i : Math.min(n - 1, i + cols);
    return i;
  }

  // Age the relative timestamps of rows that are ALREADY on screen.
  //
  // The listing re-renders only when the folder itself changes (the 4s poll
  // compares names/sizes/mtimes), so in a folder nobody is touching, a row
  // that rendered as "just now" still said "just now" an hour later. The cure
  // is not a faster poll — a re-render throws away scroll, selection and
  // keyboard focus to fix a text label. This rewrites the two time labels in
  // place and touches nothing else.
  //
  // `rows` is the rendered order; each element carries `dataset.i`, its index
  // into that array (position is NOT the index — the grid and the filter both
  // leave gaps). Returns how many labels actually changed, which is what the
  // tests assert on: writing an unchanged label would churn the DOM on every
  // tick for no reason.
  function retickRows(container, rows, opts) {
    opts = opts || {};
    if (opts.exact) return 0;                 // absolute dates never go stale
    if (!container || !rows || !rows.length) return 0;
    var els = container.querySelectorAll('.row'), n = 0;
    for (var i = 0; i < els.length; i++) {
      var e = rows[+els[i].dataset.i];
      if (!e) continue;
      var mt = els[i].querySelector('.mt');
      if (mt) {
        var s = fmtRel(e.mtime, false, false, opts.nowMs);
        if (mt.textContent !== s) { mt.textContent = s; n++; }
      }
      var meta = els[i].querySelector('.meta');   // the mobile subtitle
      if (meta) {
        var m = fmtRel(e.mtime, true, false, opts.nowMs) +
                (e.isDir ? '' : ' · ' + fmtSize(e.size));
        if (meta.textContent !== m) { meta.textContent = m; n++; }
      }
    }
    return n;
  }

  // ---- an open preview follows the file, the way Quick Look does ----
  //
  // Decide whether the preview showing `w` ({path, mtime, size}) should reload,
  // given a /api/fs/stat reply `d` that was asked for `path`. Returns the NEW
  // watch record when the file changed underneath, else null.
  //
  // The path check is the important one: the poll is in flight while the user
  // can arrow to the next file, and a late answer about the PREVIOUS file must
  // not reload the one now on screen. A failed or missing stat says nothing —
  // a file being rewritten can briefly stat as an error, and blanking the
  // preview for that would be worse than showing it a second longer.
  function previewReload(w, path, d) {
    if (!w || !d || !d.ok || !d.stat) return null;
    if (path !== w.path) return null;
    var m = d.stat.mtime, s = d.stat.size;
    if (m === w.mtime && s === w.size) return null;
    return { path: w.path, mtime: m, size: s };
  }

  // A content-addressed cache key for a preview URL. The same bytes keep the
  // same URL — so the browser cache still works when the file is reopened —
  // and new bytes get a new one, which is the whole point: without this an
  // <img> or a PDF iframe re-pointed at the same URL is served from cache and
  // the "refresh" shows the old picture.
  function bustUrl(url, mtime) {
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'v=' + (mtime || 0);
  }

  // Where a text preview should sit after its content was replaced under it.
  // Watching something grow is the main reason to hold a preview open, so a
  // reader already at the bottom stays pinned there (like `tail -f`), while
  // anyone who had scrolled up keeps the line they were reading instead of
  // being thrown to the end. `before`/`after` are {top, clientH, scrollH}.
  function scrollAfterReload(before, after) {
    var maxTop = Math.max(0, after.scrollH - after.clientH);
    var wasAtEnd = before.top + before.clientH >= before.scrollH - 4;
    if (wasAtEnd) return maxTop;
    return Math.min(before.top, maxTop);
  }

  // The list's scrollbar: where the handle sits and how far one pixel of it scrolls.
  // null = everything fits, no bar.
  function railGeom(view, total, top) {
    var room = total - view;
    if (room < 2 || view < 80) return null;
    var size = Math.max(44, Math.round(view * view / total)), run = view - size;
    return { size: size, at: run * Math.max(0, Math.min(1, top / room)), perPx: room / run };
  }
  // What a press on the bar means. `last` is the press before it, if any.
  function railTap(last, now, g, view) {
    if (last && now.t - last.t < 400 && Math.abs(now.y - last.y) < 24) return now.y < view / 2 ? 'top' : 'bottom';
    if (now.y < g.at) return 'up';
    if (now.y > g.at + g.size) return 'down';
    return null;
  }

  var api = { railGeom: railGeom, railTap: railTap, OFF_RE: OFF_RE, TABLE_RE: TABLE_RE, IMG_RE: IMG_RE, VID_RE: VID_RE, AUD_RE: AUD_RE, ARC_RE: ARC_RE,
              KIND_MAP: KIND_MAP, normPath: normPath, relParent: relParent, fmtSize: fmtSize,
              compareEntries: compareEntries, fmtRel: fmtRel, iconFor: iconFor, kindOf: kindOf, fmtMode: fmtMode,
              nextName: nextName, gridStep: gridStep, retickRows: retickRows,
              previewReload: previewReload, bustUrl: bustUrl,
              scrollAfterReload: scrollAfterReload };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FilesxCore = api;
})(typeof self !== 'undefined' ? self : this);
