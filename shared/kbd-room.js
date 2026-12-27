/* kbd-room.js — room for the phone's keyboard under a page's text box.
   iOS lays the keyboard OVER the page: a box that fills the page runs on beneath it, and
   its last lines cannot be scrolled into view. This measures how much of this page the
   keyboard covers and publishes it as --kb on <html>; the page's CSS ends that much higher.
   It moves nothing else and never touches the focus or the text.
   For pages with one big text box (Notes, Files' editor), alone or inside the desktop.
   NOT for the terminal: resizing that one redraws its program (keybar.js lifts it). */
(function () {
  // How much of a page that ends at `bottom` (page coordinates of the outermost window)
  // is under the keyboard. `full` is the height without it.
  function covered(bottom, vvH, full) {
    var kb = full - vvH;
    return kb > 120 ? Math.max(0, Math.round(bottom - vvH)) : 0;
  }
  // The line under the finger must not end up below the new edge.
  function scrollBy(y, boxBottom, line) { return Math.max(0, Math.round(y + line - boxBottom)); }
  if (typeof module !== 'undefined' && module.exports) { module.exports = { covered: covered, scrollBy: scrollBy }; return; }

  // The bar with the ✓ floats above the keys. Now and then iOS leaves
  // it out of visualViewport (546 for 478, after changing apps), so the text gets this much blank
  // after its end (--kb-end) and can always be scrolled clear of it.
  var PILL = 72;
  var outer, vv;
  try { outer = window.top; vv = outer.visualViewport; void outer.document.body; } catch (e) { outer = window; vv = window.visualViewport; }
  if (!vv || !window.matchMedia || !matchMedia('(pointer: coarse)').matches) return;
  var root = document.documentElement, now = 0, tapY = null, full = 0, fullW = 0;

  function typing() {
    var a = document.activeElement;
    return !!a && a.tagName === 'TEXTAREA' && !a.readOnly;
  }
  function bottom() {
    var b = window.innerHeight, w = window;
    while (w !== outer) { b += w.frameElement.getBoundingClientRect().top; w = w.parent; }
    return b + (outer.pageYOffset || 0);
  }
  function measure() {
    try {
      if (outer.innerWidth !== fullW) { fullW = outer.innerWidth; full = 0; }
      full = Math.max(full, vv.height, outer.document.documentElement.clientHeight);
      var px = typing() && !document.hidden && !(vv.scale > 1.01) ? covered(bottom(), vv.height, full) : 0;
      if (px !== now) {
        var opened = !now && px;
        now = px;
        root.style.setProperty('--kb', px + 'px');
        root.style.setProperty('--kb-end', px ? PILL + 'px' : '0px');
        var box = document.activeElement;
        if (opened && tapY !== null && typing()) box.scrollTop += scrollBy(tapY, box.getBoundingClientRect().bottom, 28 + PILL);
        tapY = null;
      }
      // iOS pushed the page up to show a line that has its own room now.
      if (px && outer.pageYOffset) outer.scrollTo(0, 0);
    } catch (e) {}
  }
  function soon() { measure(); setTimeout(measure, 120); setTimeout(measure, 400); }
  document.addEventListener('pointerup', function (e) {
    if (!now && e.target && e.target.tagName === 'TEXTAREA') tapY = e.clientY;
  }, true);
  document.addEventListener('focusin', soon);
  document.addEventListener('focusout', soon);
  vv.addEventListener('resize', measure);
  vv.addEventListener('scroll', measure);
  window.addEventListener('pagehide', function () { vv.removeEventListener('resize', measure); vv.removeEventListener('scroll', measure); });
})();
