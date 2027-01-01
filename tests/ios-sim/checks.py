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


def clock(p):
    """Where the page starts on the upright screen: under the clock, on an iPad in Safari under its toolbar."""
    w, h, page = p.js("[screen.width, screen.height, innerHeight]")
    return h - page if w >= 600 else 62 if h > 736 else 20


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
        inset = clock(p)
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


# Expressions about the table inside Files: T its window, and at(element) its middle on the page.
TABLE = """(function () {
  function sub(w, s) { var f = w.document.querySelector('iframe[src*="' + s + '"]'); return f && f.contentWindow; }
  var F = document.querySelector('iframe[src*="files.html"]').contentWindow, T = sub(F, 'table.html'), L = sub(F, 'filesx.html');
  function at(e) { var r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    for (var w = e.ownerDocument.defaultView; w !== window; w = w.parent) { var f = w.frameElement.getBoundingClientRect(); x += f.left; y += f.top; } return [x, y]; }
  function $(s) { return T.document.querySelector(s); }
  function cell(c) { return [].map.call(T.document.querySelectorAll('.row'), function (r) { return [r.getBoundingClientRect().top, r.querySelector('[data-c="' + c + '"]')]; })
    .filter(function (x) { return x[0] >= $('#head').getBoundingClientRect().bottom - 2; }).map(function (x) { return x[1] ? x[1].textContent : ''; }); }
  return %s; })()"""


def table(p, out):
    """A .csv of 100,000 rows in Files, with fingers: open, scroll, sort, search, one cell, sideways."""
    bad = []

    def want(ok, what):
        print(("ok    " if ok else "FAIL  ") + what, flush=True)
        if not ok:
            bad.append(what)
            p.shot(os.path.join(out, "table-fail-%d.png" % len(bad)))

    def t(code):
        return p.js(TABLE % code)

    def tap(code):
        x, y = t("at(%s)" % code)
        p.tap(x, y + inset)

    p.install()
    for mode, start in (("safari", p.open), ("installed", p.open_installed)):
        shot = lambda s: p.shot(os.path.join(out, "table-%s-%s.png" % (mode, s)))
        start(None)
        p.js("(localStorage.removeItem('vibetop:tip:files-addr:v1'), 1)")
        p.app("files")
        want(p.until("!!document.querySelector('.vibe-coach')"), mode + ": Files shows its tip")
        inset = clock(p)
        inset = p.js("window.__inset || 0") or inset
        row = "[].find.call(L.document.querySelectorAll('.row'), function (r) { return /results.csv/.test(r.textContent); })"
        p.until(TABLE % ("!!" + row))
        t("(%s.scrollIntoView({ block: 'center' }), 1)" % row)
        time.sleep(.5)
        tap(row)                           # selects it
        time.sleep(.8)
        tap(row)
        name = mode + ": "
        opened = p.until(TABLE % "!!T && /^100,000 rows$/.test($('#info').textContent)")
        want(opened, name + "a second tap on the file opens it")
        if not opened:
            continue
        want(t("cell(0)[0]") == "item 0", name + "it starts at the first row")
        want(p.js("!document.querySelector('.vibe-coach')"), name + "the tip does not stay over the file")
        shot("open")
        x, y = t("at($('#sc'))")
        reach = min(180, t("$('#sc').clientHeight") * .35)
        p.swipe(x, y + reach, x, y - reach, .12)
        time.sleep(2)
        top = t("$('#sc').scrollTop")
        want(top > 500, name + "a flick scrolls on by itself (%d)" % top)
        want(t("cell(0)[0].endsWith(' ' + Math.ceil($('#sc').scrollTop / 36))") or t("cell(0).length") > 5, name + "with rows where it stops")
        p.swipe(x + 120, y, x - 120, y, .3)
        time.sleep(1.2)
        want(t("$('#sc').scrollLeft") > 50 and t("$('.row .g').getBoundingClientRect().left") == 0, name + "sideways the row numbers stay")
        want(t("Math.abs($('#head [data-c=\"3\"]').getBoundingClientRect().left - $('.row [data-c=\"3\"]').getBoundingClientRect().left) < 1"), name + "and the header moves along")
        shot("scrolled")
        t("$('#sc').scrollLeft = 0")
        time.sleep(.5)
        tap("$('#head [data-c=\"1\"]')")
        want(p.until(TABLE % "cell(1)[0] === '0' && cell(1)[1] === '1'"), name + "a tap on a column sorts by it, as numbers")
        tap("$('#head [data-c=\"1\"]')")
        want(p.until(TABLE % "cell(1)[0] === '100002'"), name + "a second tap the other way round")
        shot("sorted")
        tap("$('#q')")
        want(p.keyboard(True), name + "the search field raises the keyboard")
        want(p.js("visualViewport.scale") == 1 and p.js("pageYOffset") == 0, name + "without zooming or moving the page")
        p.type("needle")
        want(p.until(TABLE % "$('#info').textContent === '100 of 100,000 rows'"), name + "typing filters the rows")
        want(t("at($('#q'))[1]") > 0 and t("$('#q').getBoundingClientRect().top") >= 0, name + "and the field stays in sight")
        shot("search")
        p.type("\n")
        want(p.keyboard(False), name + "Search on the keyboard puts it away")
        t("$('#sc').scrollTop = 1e9")
        time.sleep(1)
        tap("[].slice.call(T.document.querySelectorAll('.row'), -1)[0].querySelector('[data-c=\"0\"]')")
        time.sleep(.7)
        want(t("/^needle/.test($('#cell-v').textContent)"), name + "a tap on the last row shows the cell in full")
        want(t("$('.c.on').getBoundingClientRect().bottom <= $('#cell').getBoundingClientRect().top + 1"), name + "and the row is not under it")
        want(t("$('.c.on').scrollWidth <= $('.c.on').clientWidth"), name + "a column is wide enough for what comes later in the file")
        shot("cell")
        tap("$('#cell-x')")
        time.sleep(.5)
        want(t("$('#cell').hidden"), name + "its cross closes it")
        p.rotate(True)
        time.sleep(1)
        want(t("$('#sc').clientHeight > 100 && cell(0).length > 3"), name + "on its side there are rows")
        want(t("$('.row').getBoundingClientRect().right >= $('#sc').clientWidth - 1 && $('.row [data-c=\"3\"]').getBoundingClientRect().width > 300"), name + "and long text gets the room")
        shot("landscape")
        p.rotate(False)
        tap("F.document.getElementById('v-close')")
        time.sleep(.7)
        want(t("!F.document.getElementById('viewer').classList.contains('on')"), name + "Close closes it")
        want(not [x for x in p.log() if x[2] == "error"], mode + ": no script errors")
    print("%d failed" % len(bad))
    return bool(bad)


LIMIT = """(function () {
  var f = document.querySelector('iframe[src*="terminals"]'), T = f && f.contentWindow;
  function $(s) { return T.document.querySelector(s); }
  function seen(s) { var e = $(s), r = e && e.getBoundingClientRect(); return !!r && r.width > 0 && r.left >= 0 && r.right <= T.innerWidth; }
  function at(s) { var r = $(s).getBoundingClientRect(), o = f.getBoundingClientRect(); return [o.left + r.left + r.width / 2, o.top + r.top + r.height / 2]; }
  return %s; })()"""


def limit(p, out):
    """The terminal's \u23f1 form with "when the limit resets", by finger: once, repeated, both ways up."""
    bad = []

    def want(ok, what):
        print(("ok    " if ok else "FAIL  ") + what, flush=True)
        if not ok:
            bad.append(what)
            p.shot(os.path.join(out, "limit-fail-%d.png" % len(bad)))

    def t(code):
        return p.js(LIMIT % code)

    def tap(css):
        x, y = t("at('%s')" % css)
        p.tap(x, y + inset)
        time.sleep(.7)

    p.install()
    for mode, start in (("safari", p.open), ("installed", p.open_installed)):
        name = mode + ": "
        start(None)
        p.app("terminal")
        p.until(LIMIT % "!!T && !!$('.tab.active')")
        time.sleep(1)
        inset = clock(p)
        t("(T.__sent = [], T.__f = T.fetch, T.fetch = function (u, o) { if (o && o.method === 'POST') T.__sent.push(o.body); return T.__f.apply(T, arguments); }, 1)")
        tap("#sched-btn")
        want(p.until(LIMIT % "seen('#sp-limit') && /Claude.s limit resets/.test($('#sp-limit').textContent)"), name + "the form offers the reset")
        want(t("['#sp-at', '#sp-at-time'].every(function (s) { return seen(s) && $(s).scrollWidth <= $(s).clientWidth + 1; })"), name + "date and time fit side by side")
        for field in ("sp-at", "sp-at-time"):          # iOS's own calendar and wheel: see the screenshots
            tap("#" + field)
            time.sleep(1.5)
            want(t("T.document.activeElement.id") == field and t("$('#sp-time').hidden"), name + "a tap on %s is iOS's own to answer" % field)
            p.shot(os.path.join(out, "limit-%s-%s.png" % (mode, field)))
            p.tap(5, p.js("innerHeight") * .6)         # beside it, even on the narrowest: closes it
            time.sleep(1.2)
            want(t("!$('#sched-panel').hidden"), name + "and closing it leaves the form")
            want(p.keyboard(False) and t("!$('#sp-shield').offsetWidth && !$('#sched-panel').contains(T.document.activeElement)"), name + "and nothing else")
        tap("#sp-limit")
        want(t("$('#sp-text').value") == "continue", name + "a tap fills in a message")
        want(not t("seen('#sp-at')") and not t("seen('.sp-quick')"), name + "and the time goes")
        want(p.keyboard(False), name + "without the keyboard")
        p.shot(os.path.join(out, "limit-%s-once.png" % mode))
        tap("#sp-text")
        want(p.keyboard(True), name + "the message can be changed")
        want(p.js("visualViewport.scale") == 1 and p.js("pageYOffset") == 0, name + "without zooming or moving the page")
        want(t("at('#sp-limit')")[1] < p.js("visualViewport.height"), name + "with the line above the keyboard")
        want(t("(at('#sp-go')[1] + 14)") < p.js("visualViewport.height") and t("(at('#sp-loop')[1] + 14)") < p.js("visualViewport.height"), name + "and the buttons too")
        p.type(" part")                    # as from a hardware keyboard: the soft one leaves, and comes back
        time.sleep(1.5)
        p.keyboard(True)
        time.sleep(.5)
        p.shot(os.path.join(out, "limit-%s-typing.png" % mode))
        tap("#sp-loop")
        want(t("seen('#sp-until') && !seen('#sp-every') && /^Each time/.test($('#sp-limit').textContent)"), name + "Repeat asks for an end only")
        for _ in range(2):
            tap('.sp-quick [data-min="300"]')
        want(t("(new Date($('#sp-until').value + 'T' + $('#sp-until-time').value) - Date.now()) / 3600e3 > 11"), name + "the quick buttons move the end")
        p.shot(os.path.join(out, "limit-%s-loop.png" % mode))
        tap("#sp-go")
        want(p.until(LIMIT % "/after every reset/.test($('#sp-err').textContent)"), name + "it is queued")
        sent = t("T.__sent.filter(function (b) { return /limit/.test(b); }).pop()") or ""
        want('"limit":true' in sent and "continue" in sent and "part" in sent, name + "with what was typed (%s)" % sent[:60])
        p.rotate(True)
        time.sleep(1.2)
        want(t("$('#sched-panel').getBoundingClientRect().bottom <= T.innerHeight && $('#sched-panel').scrollWidth <= $('#sched-panel').clientWidth"), name + "on its side the form fits or scrolls")
        p.shot(os.path.join(out, "limit-%s-landscape.png" % mode))
        p.rotate(False)
        want(not [x for x in p.log() if x[2] == "error"], name + "no script errors")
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
