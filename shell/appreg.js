/* The desktop's app registry — the canonical inventory of what the Start menu,
 * the taskbar and the window titles know about.
 *
 * Lifted VERBATIM out of shell/desktop.html (v1.19.272). It was the natural first
 * thing to extract: nothing in it reads the DOM, nothing else in the shell writes
 * to it, and it is the one table other people actually come looking for — CLAUDE.md
 * points at `the APPS map in shell/desktop.html` as the source of truth for the app
 * inventory, which meant opening a 4,500-line file to read a data structure.
 *
 * Loaded from <head>, BEFORE desktop.html's own script: buildStartMenu() runs at
 * parse time and reads APPS, so a defer/module tag here would render an empty menu.
 *
 * Adding an app: add it here, add its page under apps/<section>/<item>/, and (if it
 * must work offline) add the page to PRECACHE in sw.js. shell/install.sh finds the
 * file by walking the tree — there is no list to update.
 */
(function (root) {
  'use strict';
  // Scale with the surrounding launcher, taskbar or title bar.
  function svgIcon(d) {
    return '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + d + '"/></svg>';
  }
  // Only iOS has the held space bar that moves the cursor.
  function isPhoneOS() {
    var n = typeof navigator === 'undefined' ? {} : navigator, ua = n.userAgent || '';
    return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && n.maxTouchPoints > 1);
  }
  var ICON = {
    home:        svgIcon('M3 4H21V10H3Z M3 14H21V20H3Z M7 7H8 M7 17H8'),
    terminal:    svgIcon('M3 5H21V19H3Z M7 9L10 12 7 15 M13 15H17'),
    browser:     svgIcon('M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0 M2 12H22 M12 2Q4 12 12 22Q20 12 12 2'),
    browserlite: svgIcon('M2 10L22 3 15 22 11 13Z M11 13L22 3'),
    x11launcher: svgIcon('M8 16H2V4H16V8 M7 9H22V21H7Z M7 13H22'),
    files:       svgIcon('M2 19V5H9L12 8H22V19Z M2 10H22'),
    office:      svgIcon('M5 2H14L20 8V22H5Z M14 2V8H20 M9 12H16 M9 16H14'),
    notes:       svgIcon('M4 5H20V21H4Z M8 2V7 M16 2V7 M8 12H16 M8 16H13'),
    monitor:     svgIcon('M2 12H6L9 4 14 20 17 12H22'),
    speedtest:   svgIcon('M4 19A10 10 0 1 1 20 19H4Z M12 15L17 9 M11 15a1 1 0 1 0 2 0a1 1 0 1 0-2 0'),
    board:       svgIcon('M3 4H21V20H3Z M8 8V12 M12 8V16 M16 8V10'),
    upload:      svgIcon('M6 17C0 17 1 9 6 9C7 1 18 2 18 9C24 9 24 17 18 17 M12 21V11 M8 15L12 11 16 15'),
    update:      svgIcon('M20 10A8 8 0 1 0 19 16 M20 4V10H14'),
    config:      svgIcon('M3 7H8 M12 7H21 M3 17H13 M17 17H21 M8 4H12V10H8Z M13 14H17V20H13Z'),
    planlimits:  svgIcon('M2 8H22V16H2Z M6 11V13 M10 11V13 M14 11V13'),
    tokenstats:  svgIcon('M3 7a9 4 0 1 0 18 0a9 4 0 1 0-18 0 M3 7V17C3 22 21 22 21 17V7 M3 12C3 17 21 17 21 12'),
    notify:      svgIcon('M4 17H20L18 14V10A6 6 0 0 0 6 10V14Z M10 20Q12 23 14 20 M12 2V4'),
    spacecursor: svgIcon('M2 13V18H22V13 M9 4L5 8 9 12 M15 4L19 8 15 12'),
    sysstats:    svgIcon('M2 6H22V18H2Z M6 14V12 M10 14V9 M14 14V11 M18 14V10'),
    video:       svgIcon('M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0 M10 8L16 12 10 16Z'),
    imageview:   svgIcon('M2 4H22V20H2Z M2 18L9 11 14 16 17 13 22 18 M16 8H17'),
    // Game pieces and playfield details, drawn on the same grid as the apps.
    minesweeper: svgIcon('M4 16V3L14 7 4 11 M2 16H6 M10 16a5 5 0 1 0 10 0a5 5 0 1 0-10 0 M15 9V11 M15 21V23 M8 16H10 M20 16H22 M10 11L12 13 M18 19L20 21 M10 21L12 19 M18 13L20 11'),
    solitaire:   svgIcon('M6 19L2 6 14 2 15 5 M8 7H21V22H8Z M14.5 18L11 14C9 11 13 10 14.5 12C16 10 20 11 18 14Z'),
    game2048:    svgIcon('M5 4Q5 3 6 3H10V6L5 10H10 M14 3H19V10H14Z M5 14V18H11 M9 14V21 M14 14H19V21H14Z M14 17.5H19'),
    circuit:     svgIcon('M4 10V8A6 6 0 0 1 10 2H14A6 6 0 0 1 20 8V10 M7 8H20Q22 8 22 11V14Q22 16 20 16H7Q5 16 5 14V10Q5 8 7 8Z M11 11V13 M17 11V13 M2 11V14 M6 16L9 21H17L20 16'),
    tetris:      svgIcon('M4 2H19V7H14V12H9V7H4Z M9 2V7H14V2 M2 16H6V21H2Z M12 21H22V11H17V16H12Z M17 16H22 M17 16V21'),
    rts:         svgIcon('M3 20L7 10 13 13 17 10 22 20 15 22 9 19Z M12 12V2L21 5 12 8 M7 15L9 16 M16 17L17 16')
  };

  // Single source of truth for every app: its taskbar/Start-menu icon, label,
  // Start-menu description, iframe src, and which Start-menu section it sits in.
  // The Start-menu items are generated from this (buildStartMenu) so the icon +
  // label aren't duplicated in static HTML, where they used to drift.
  var APPS = {
    home:     { label: 'Services', icon: '📡', src: '/landing.html',         desc: 'Network services on this host', section: 'utilities' },
    terminal: { label: 'Terminal', icon: '⬛', src: '/terminals/',           desc: 'Persistent bash terminals' },
    browser:  { label: 'Browser',  icon: '🌐', src: '/browser/',             desc: 'Persistent web browser' },
    browserlite: { label: 'Browser Lite', icon: '🌐', src: '/browser-lite.html', desc: 'Experimental browser for slow connections' },
    x11launcher: { label: 'X11 Launcher', icon: '🚀', src: '/x11launcher.html',     desc: 'Launch GUI apps' },
    files:    { label: 'Files',    icon: '📁', src: '/files.html',           desc: 'File manager' },
    office:   { label: 'Office',   icon: '📄', src: '/office-editor.html',   desc: 'Edit Office docs' },
    notes:    { label: 'Notes',    icon: '📝', src: '/notes.html',           desc: 'Persistent scratchpad' },
    monitor:  { label: 'System Monitor', icon: '📊', src: '/monitor.html',  desc: 'Live CPU, memory and GPU', section: 'utilities' },
    speedtest: { label: 'Speed Test', icon: '⏱️', src: '/speed-test.html', desc: 'Speed and latency to Vibetop', section: 'utilities' },
    board:    { label: 'Work Board', icon: '🗂', src: '/board.html', desc: 'What every terminal is doing', section: 'utilities' },
    upload:   { label: 'Upload',   icon: '⬆',  src: '/upload.html',          desc: 'Quick upload to ~/Uploads' },
    update:   { label: 'Update',   icon: '🔄', src: '/update.html',          desc: 'Pull latest & redeploy', section: 'system' },
    // System administration (idle-timeout policy + user management). Shown only
    // to users with OS sudo (sudo:true) — the row is hidden until /api/me reports
    // can_sudo; the real gate is a 403 on every /api/config/* endpoint.
    config:   { label: 'Config',   icon: '⚙',  src: '/config.html',          desc: 'System administration', section: 'system', sudo: true },
    // A toggle row, not an app: flips the opt-in Claude plan-usage strip on/off
    // (routes Claude Code through the local capture proxy). Handled specially in
    // the Start-menu click handler — no iframe, no src. Lives under the
    // collapsible "Utilities" submenu (section 'utilities').
    // One entry for every coding plan's usage bars: it opens a panel with a
    // master switch and a switch per plan (usage-strips.js, vtPlans).
    planlimits: { label: 'Plan Limits', icon: '📈', desc: 'Off', section: 'utilities', toggle: true },
    // Antigravity CLI (`agy`) limits, read from the CLI's own `agy -p /usage`.
    // A normal app (iframe) under Utilities: token-consumption + estimated-cost
    // analytics parsed from Claude Code's local transcripts.
    tokenstats: { label: 'Token Stats', icon: '📊', src: '/token-stats.html', desc: 'Token use & est. cost', section: 'utilities' },
    // Client-side toggle (not an app): show/hide the CPU/GPU/MEM/VRAM readout in
    // the taskbar, freeing that space for app tabs. Per-device (localStorage).
    // Per DEVICE, unlike its neighbours: a push subscription belongs to one browser (notify.js).
    notify:   { label: 'Notifications', icon: '🔔', desc: 'Off', section: 'utilities', toggle: true, hidden: true },   // see NOTIFICATIONS in services/notifications.py
    // A trial, per device: hold the iOS space bar and slide to move the terminal's cursor (terminal-kbd.js).
    spacecursor: { label: 'Space cursor', icon: '⌨', desc: 'Off', section: 'utilities', toggle: true, hidden: !isPhoneOS() },
    sysstats: { label: 'System Stats', icon: '🖥', desc: 'CPU/GPU in taskbar', section: 'utilities', toggle: true },
    // Client-side toggle (not an app): floating resizable windows vs the classic
    // full-screen desktop. Per-device (localStorage). Only takes visible effect
    // on tablet/desktop sizes (phones stay full-screen).
    // In-Files video player. `hidden` = no Start-menu tile: it's opened only by
    // double-clicking a video in Files (a `video-view` postMessage -> openVideo),
    // like the office viewer. Registered here so the taskbar/title can render it.
    video:    { label: 'Video player', icon: '🎬', src: '/video.html', desc: 'Play video files', hidden: true },
    // Native image viewer — opened by Files on an image click (image-view
    // postMessage), the Files app's own previewer. Hidden like video.
    imageview: { label: 'Images', icon: '🖼', src: '/imageview.html', desc: 'View images', hidden: true },
    // Games — a small classic set (user request), each a self-contained page.
    // They ride every normal app behavior for free (windows, taskbar, dots).
    minesweeper: { label: 'Minesweeper', icon: '💣', src: '/minesweeper.html', desc: 'Classic mine hunt', section: 'games' },
    solitaire:   { label: 'Solitaire',   icon: '🃏', src: '/solitaire.html',   desc: 'Klondike patience',  section: 'games' },
    game2048:    { label: '2048',        icon: '🔢', src: '/game2048.html',    desc: 'Slide & merge tiles', section: 'games' },
    circuit:     { label: 'Circuit Runner', icon: '🤖', src: '/circuit.html', desc: 'Double-jump across Neon City', section: 'games' },
    tetris:      { label: 'Blockfall', icon: '🧱', src: '/tetris.html', desc: 'Stack the falling blocks', section: 'games' },
    // `optional` = the page is NOT in this repo. Iron Frontier lives in its own
    // project (rts-war) that shell/install.sh deploys only when a sibling
    // checkout exists, so the row starts hidden and probeOptionalApps() reveals
    // it once /rts.html answers. The value names the project that provides it.
    rts:         { label: 'Iron Frontier', icon: '⚔️', src: '/rts.html', desc: 'Isometric real-time strategy', section: 'games', optional: 'rts-war' }
  };
  // Attach the matching SVG icon to each app (fallback stays the `icon` emoji).
  Object.keys(APPS).forEach(function(id) { if (ICON[id]) APPS[id].svg = ICON[id]; });

  // Is each `optional` app actually deployed on this host? One HEAD per optional
  // app, once per desktop load. Asking the web root is the only answer that
  // cannot drift: a deploy-time flag would go stale the moment the sibling
  // project is (un)deployed on its own. `present` is undefined while pending,
  // then true/false; onFound(id) runs for each one that is there. A redirect is
  // an auth hop (Cloudflare Access), not the page, so it counts as absent.
  // The service worker ignores non-GET, so the HEAD always reaches nginx.
  function probeOptionalApps(apps, fetchFn, onFound) {
    var ids = Object.keys(apps).filter(function(id) { return apps[id].optional && apps[id].src; });
    return Promise.all(ids.map(function(id) {
      var a = apps[id];
      return Promise.resolve().then(function() {
        return fetchFn(a.src, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' });
      }).then(function(r) {
        a.present = !!(r && r.ok && !r.redirected);
      }, function() { a.present = false; }).then(function() {
        if (a.present && onFound) onFound(id);
      });
    }));
  }

  var api = { APPS: APPS, ICON: ICON, probeOptionalApps: probeOptionalApps };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VibeApps = api;
})(typeof self !== 'undefined' ? self : this);
