"""What ios.py check and ios.py sweep do. Each check is a bug that reached a real phone."""
import json
import os
import time

APPS = ("terminal", "files", "notes", "upload", "board", "monitor", "home", "tokenstats", "speedtest", "browserlite", "x11launcher",
        "office", "update", "config", "minesweeper", "solitaire", "game2048", "circuit", "tetris")

# Runs in the desktop; looks into the app's frame. Page problems a phone user meets.
AUDIT = """(function () {
  var out = [], top = window.innerHeight;
  function audit(w, name) {
    var d = w.document, W = w.innerWidth;
    var over = d.documentElement.scrollWidth - W; if (over > 1) out.push(name + ': page is ' + over + 'px wider than the screen');
    [].forEach.call(d.querySelectorAll('input,textarea,select,button,a,[role=button],[onclick]'), function (e) {
      var r = e.getBoundingClientRect(), cs = w.getComputedStyle(e);
      if (!r.width || !r.height || cs.visibility === 'hidden' || +cs.opacity === 0 || r.bottom < 0 || r.top > w.innerHeight) return;
      var id = name + ': ' + e.tagName.toLowerCase() + (e.id ? '#' + e.id : e.className && e.className.split ? '.' + e.className.split(' ')[0] : '') + ' "' + (e.textContent || e.placeholder || '').trim().slice(0, 20) + '"';
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName) && !/checkbox|radio|range|file|button|submit|color/.test(e.type) && parseFloat(cs.fontSize) < 16) out.push(id + ' has ' + cs.fontSize + ' text: iOS zooms the page in on focus');
      if (e.tagName !== 'A' && (r.width < 28 || r.height < 28) && !/checkbox|radio|range/.test(e.type)) out.push(id + ' is ' + Math.round(r.width) + 'x' + Math.round(r.height) + ', hard to tap');
      if (r.right > W + 1 && r.left < W && !e.closest('.tabs,#tabs,[class*=scroll],[class*=tab],[class*=strip],.taskbar,#taskbar')) out.push(id + ' runs ' + Math.round(r.right - W) + 'px off the right edge');
    });
  }
  audit(window, 'desktop');
  [].forEach.call(document.querySelectorAll('iframe'), function (f) {
    var r = f.getBoundingClientRect(); if (!r.width || !r.height) return;
    try { audit(f.contentWindow, f.contentWindow.location.pathname); } catch (e) {}
    [].forEach.call(f.contentDocument.querySelectorAll('iframe'), function (g) { if (g.getBoundingClientRect().width) try { audit(g.contentWindow, g.contentWindow.location.pathname); } catch (e) {} });
  });
  return out.filter(function (x, i) { return out.indexOf(x) === i; });
})()"""

BAR = """(function () {
  var w = document.querySelector('iframe[src*="/terminals/"]').contentWindow.__activeTermFrame(), f = w.getBoundingClientRect(),
      o = document.querySelector('iframe[src*="/terminals/"]').getBoundingClientRect(), b = {};
  [].forEach.call(w.contentDocument.querySelectorAll('button'), function (e) {
    var r = e.getBoundingClientRect(); if (r.width) b[e.textContent] = [o.left + f.left + r.left + r.width / 2, o.top + f.top + r.top + r.height / 2]; });
  return b; })()"""


def check(p, out):
    """Long-press, paste and the keyboard, in Safari and in the installed app."""
    bad = []

    def want(ok, what):
        print(("ok    " if ok else "FAIL  ") + what, flush=True)
        if not ok:
            bad.append(what)
            p.shot(os.path.join(out, "fail-%d.png" % len(bad)))

    p.install()
    for mode, start in (("safari", p.open), ("installed", p.open_installed)):
        p.do("clipboard", text="PASTED text")
        start()
        w, top = p.js("[innerWidth, screen.height - innerHeight]")
        inset = 62 if top > 40 else 20     # where the page starts under the clock
        inset = p.js("window.__inset || 0") or inset
        for up in (False, True):
            name = "%s, keyboard %s: " % (mode, "up" if up else "down")
            if up:
                p.tap(w / 2, 400)
                time.sleep(.15)
                p.type("ab")               # typing while the keyboard rises used to push the page up
                want(p.keyboard(True), name + "a tap raises it")
                want(p.js("pageYOffset") == 0, name + "typing at once leaves the page in place")
                want([x[3] for x in p.log() if x[2] == "sent"][-2:] == ["a", "b"], name + "typed text arrives in order")
            height = p.js("visualViewport.height")
            p.log(True)
            p.hold(130, 330)
            time.sleep(1.2)
            p.shot(os.path.join(out, "%s-%s.png" % (mode, "up" if up else "down")))
            events = [x[2] for x in p.log()]
            bar = p.js(BAR)
            tree = p.tree("safari" if mode == "safari" else "webapp")
            want("Copy" in bar and "Paste" in bar, name + "a long-press offers Copy and Paste")
            want("MenuItem" not in tree, name + "iOS shows no menu of its own")
            want(not {"input-focus", "input-blur", "vvH"} & set(events) and p.js("visualViewport.height") == height, name + "a long-press leaves the keyboard alone")
            if "Paste" not in bar:
                continue
            x, y = bar["Paste"]
            p.tap(x, y + inset)
            time.sleep(1.2)
            p.shot(os.path.join(out, "%s-%s-asked.png" % (mode, "up" if up else "down")))
            p.tap(x, y + inset + 46)       # iOS's own question
            time.sleep(1.5)
            want(any(x[2] == "sent" and "PASTED text" in x[3] for x in p.log()), name + "Paste pastes")
            want(p.js("visualViewport.height") == height, name + "pasting leaves the keyboard alone")
        want(not [x for x in p.log() if x[2] == "error"], mode + ": no script errors")
    print("%d failed" % len(bad))
    return bool(bad)


def sweep(p, out):
    """Every app, both ways of running, both orientations: a screenshot each, and the audit."""
    report = {}
    p.install()
    for mode, start in (("safari", p.open), ("installed", p.open_installed)):
        start(None)
        p.shot(os.path.join(out, mode + "-startmenu.png"))
        for app in APPS:
            for side in (False, True):
                name = "%s-%s%s" % (mode, app, "-landscape" if side else "")
                try:
                    if p.landscape != side:
                        p.rotate(side)
                    p.log(True)
                    p.app(app)
                    time.sleep(1.5)
                    report[name] = p.js(AUDIT) + ["script error: %s" % x[3] for x in p.log() if x[2] == "error"]
                except (TimeoutError, OSError) as e:
                    report[name] = ["DRIVER: %s" % e]
                p.shot(os.path.join(out, name + ".png"))
        p.rotate(False)
    with open(os.path.join(out, "audit.json"), "w") as f:
        json.dump(report, f, indent=1, ensure_ascii=False)
    print("%d screens in %s" % (len(report), out))
    return 0
