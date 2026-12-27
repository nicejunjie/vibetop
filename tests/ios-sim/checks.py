"""What ios.py check and ios.py sweep do. Each check is a bug that reached a real phone."""
import json
import os
import re
import time

from PIL import Image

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


BOTTOM = """(function () {
  var f = document.querySelector('iframe[src*="/terminals/"]'), g = f.contentWindow.__activeTermFrame();
  return f.getBoundingClientRect().top + g.getBoundingClientRect().bottom; })()"""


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
        w = p.js("innerWidth")
        app = "safari" if mode == "safari" else "webapp"
        for up in (False, True):
            name = "%s, keyboard %s: " % (mode, "up" if up else "down")
            if up:
                p.tap(w / 2, 400)
                time.sleep(.15)
                p.type("ab")               # typing while the keyboard rises used to push the page up
                want(p.keyboard(True), name + "a tap raises it")
                want(p.js("pageYOffset") == 0, name + "typing at once leaves the page in place")
                time.sleep(1)
                want([x[3] for x in p.log() if x[2] == "sent"][-2:] == ["a", "b"], name + "typed text arrives in order")
            else:
                p.swipe(300, 350, 300, 400)    # any touch readies iOS's own menu
            time.sleep(.5)
            height = p.js("visualViewport.height")

            def calm(what):
                want(not {"input-focus", "input-blur", "vvH"} & {x[2] for x in p.log(True)} and p.js("visualViewport.height") == height, name + what + " leaves the keyboard alone")

            def menu():                    # iOS's own; where its Paste is
                if app == "webapp":        # in the installed app the tree leaves it out, so look
                    x, y = 59, p.js(BOTTOM) + p.js("screen.height - innerHeight") - 72
                    pic = Image.open(p.shot(os.path.join(out, "look.png"))).convert("L")
                    scale = pic.width / w
                    box = pic.crop([int(v * scale) for v in (x - 24, y - 12, x + 24, y + 12)])
                    return (x, y) if sorted(box.getdata())[box.width * box.height // 2] > 90 else None
                m = re.search(r"{{([\d.]+), ([\d.]+)}, {([\d.]+), ([\d.]+)}}[^\n]*label: 'Paste'", p.tree(app))
                return m and (float(m[1]) + float(m[3]) / 2, float(m[2]) + float(m[4]) / 2)

            def held(x, y, what):
                p.hold(x, y)
                time.sleep(1.5)
                p.shot(os.path.join(out, "%s-%s-%s.png" % (mode, "up" if up else "down", what)))
                return p.js(BAR), menu()

            p.log(True)
            bar, own = held(85, 330, "text")
            want("Copy" in bar and "Paste" not in bar and not own, name + "a long-press on text offers Copy and nothing else")
            calm("that")
            bar, own = held(w - 40, 330, "empty")
            want(own and not bar, name + "a long-press on an empty spot gets iOS's menu, and only that")
            calm("that")
            if not own:
                continue
            p.tap(w - 40, 260)
            time.sleep(1)
            want(not menu(), name + "a tap puts the menu away")
            calm("that")
            bar, own = held(w - 40, 330, "again")
            want(own, name + "and it comes again")
            if not own:
                continue
            p.log(True)
            p.tap(*own)
            time.sleep(1)
            want([x[3] for x in p.log() if x[2] == "sent"] == ["\x1b[200~PASTED text\x1b[201~"], name + "Paste pastes at once, one time")
            calm("pasting")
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
        for side in (False, True):
            p.rotate(side)
            for app in APPS:
                name = "%s-%s%s" % (mode, app, "-landscape" if side else "")
                try:
                    p.log(True)
                    p.app(app)
                    report[name] = p.js(AUDIT) + ["script error: %s" % x[3] for x in p.log() if x[2] == "error"]
                except (TimeoutError, OSError) as e:
                    report[name] = ["DRIVER: %s" % e]
                p.shot(os.path.join(out, name + ".png"))
        p.rotate(False)
    with open(os.path.join(out, "audit.json"), "w") as f:
        json.dump(report, f, indent=1, ensure_ascii=False)
    print("%d screens in %s" % (len(report), out))
    return 0
