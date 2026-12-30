"""How far does an engine get on real sites that are not in the acceptance pass?
One JSON line per site, so two engines' columns can be read side by side. This is a
probe, not a gate: it records what a site does, and the interesting column is usually
the errors rather than the verdict. Start public-harness.cjs and pass its JSON, or pass
--plain to see the same site with no proxy at all (what the site does to a real browser).
"""
import asyncio
import argparse
import json
import sys
from pathlib import Path
from urllib.parse import quote, urlsplit
from engines import CHROMIUM, WEBKIT
from playwright.async_api import async_playwright

# (name, url, selector to look for in any frame, text that selector must contain).
# Chosen for what they exercise rather than for how famous they are: a module worker that
# renders (pdf.js), a worker + WASM calculator, a canvas app, an editor in a sandboxed
# iframe, and two sites whose pages are mostly plain HTML, which is the baseline an
# engine fails when it breaks something simple.
SITES = [
    ('hnews', 'https://news.ycombinator.com/', '.hnname', 'Hacker News'),
    ('python', 'https://docs.python.org/3/library/stdtypes.html', 'a:has-text("str")', None),
    ('pdfjs', 'https://mozilla.github.io/pdf.js/web/viewer.html', '#viewerContainer', 'Figure'),
    ('w3s-tryit', 'https://www.w3schools.com/html/tryit.asp?filename=tryhtml_default', 'iframe', None),
    ('codemirror', 'https://codemirror.net/try/', '.cm-content', 'console.log'),
    ('excalidraw', 'https://excalidraw.com/', 'canvas', None),
    ('geogebra', 'https://www.geogebra.org/calculator', 'ggb-toolbar, .ggb-toolbar, [class*=toolbar]', None),
    # The two the operator reported broken, added because they are the reason this probe
    # exists. Both selectors are server-rendered, so a PASS here means the document and its
    # rewriting arrived — which is a weaker claim than the named-interaction gate makes, and
    # deliberately so: these two are here to separate "the door never delivered the page"
    # from "the page arrived and its own JavaScript disagreed with the door". For YouTube the
    # interesting field is not this one either: a poster frame and a stalled player both have
    # a <video>, so read `page_errors` and run the playback check (tests/e2e/browser-proxy/
    # README.md) before believing either verdict.
    ('github', 'https://github.com/nodejs/node', 'text=Pull requests', None),
    ('youtube', 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', 'video', None),
    # Added 2026-12-30 because the two things this probe was missing are the two things that broke.
    # Wikipedia is the jQuery-shaped site — a bundle full of methods, which is how a rewrite that wraps
    # member reads found a callee and called a method with no `this` (the named-interaction gate caught
    # it; the nine rows above did not, so now the row exists in both places). CodePen is the nested-frame
    # site: its editor is an iframe inside an iframe and it lives on `window.parent` postMessage, which is
    # what the frame-relation rules answer, so a divergence there is a difference in *where the page
    # thinks it is* rather than a failed request.
    ('wikipedia', 'https://en.wikipedia.org/wiki/Ada_Lovelace', '#firstHeading', 'Ada Lovelace'),
    ('codepen', 'https://codepen.io/pen/', 'iframe', None),
]
SETTLE_MS = 15000


def site_file(path):
    """Rows from a `name,url` file — the top-500 sweep passes one, the curated list above stays the default.

    No selector, so the verdict is weaker by design: `title` says whether a document arrived and
    who titled it (the shell's own title means the realm never loaded), and the `bad`/`escaped`
    ledgers say what the door and the site answered. Which is what a 500-row sweep is for — it
    surfaces, and the interesting rows then get the named-interaction treatment.
    """
    rows = []
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        name, _, url = line.partition(',')
        # A downloaded list (Tranco) carries `\r` inside the line, not just at its end —
        # stripped only at the edges, a domain arrives as `example.com\r`.
        rows.append((name.strip().replace('\r', ''), url.strip().replace('\r', ''), None, None))
    return rows


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('engine', choices=['chromium', 'webkit'])
    parser.add_argument('config_file', nargs='?', default=None)
    parser.add_argument('--plain', action='store_true', help='no proxy: the site as a real browser sees it')
    parser.add_argument('--sites', nargs='+', default=None)
    parser.add_argument('--site-file', default=None, help='a `name,url` file to sweep instead of the curated list')
    parser.add_argument('--settle', type=int, default=SETTLE_MS, help='ms to let a site settle (500-row sweeps shorten it)')
    args = parser.parse_args()
    if not args.plain and not args.config_file:
        parser.error('pass the harness JSON file, or --plain')
    config = None if args.plain else json.loads(Path(args.config_file).read_text().strip().splitlines()[-1])
    selected = set(args.sites) if args.sites else None
    async with async_playwright() as p:
        options = dict(headless=True, executable_path=WEBKIT if args.engine == 'webkit' else CHROMIUM)
        if args.engine == 'chromium':
            options['chromium_sandbox'] = False
        if config:
            options['proxy'] = {'server': config['browserProxy']}
        browser = await getattr(p, args.engine).launch(**options)
        device = {k: v for k, v in p.devices['iPhone 13'].items() if k != 'default_browser_type'} if args.engine == 'webkit' else {}
        sites = site_file(args.site_file) if args.site_file else SITES
        for name, url, selector, expected in sites:
            if selected and name not in selected:
                continue
            context = await browser.new_context(ignore_https_errors=True, **device)
            page = await context.new_page()
            errors, worker_errors, escaped, bad = [], [], [], []
            page.on('pageerror', lambda e: errors.append(str(e)[:600]))
            page.on('worker', lambda w: w.on('error', lambda e: worker_errors.append(f'{w.url.rsplit("/", 1)[-1][:40]}: {str(e)[:200]}')))
            page.on('response', lambda r: bad.append(f'{r.status} {r.url}'[:110]) if r.status >= 400 else None)
            page.on('request', lambda r: escaped.append(r.url) if urlsplit(r.url).scheme in ('http', 'https', 'ws', 'wss')
                    and config and not (urlsplit(r.url).hostname or '').endswith('.vt-proxy.example.com') else None)
            found, title, workers, landed = None, '', 0, None
            try:
                await page.goto((config['parent'] + '/app?url=' + quote(url, safe='')) if config else url,
                                wait_until='domcontentloaded')
                await page.wait_for_timeout(args.settle)
                # The outer page is Lite's shell, so its title is always "Browser Lite" — which
                # is what this column used to report for every site, telling nothing. The frame
                # that carries the destination address is the one whose title the site set.
                title = await page.title()
                host = urlsplit(url).hostname or ''
                # Which frame is "the site"? Matching on the bare host picks the shell too — it
                # carries the destination percent-encoded, and dots survive percent-encoding —
                # while matching only on `/https://` picks the old engine's transport frame,
                # whose address also embeds an `https://` and whose title is a session id.
                # The honest answer is structural: the realm's main frame is the child of the
                # shell whose hostname is a realm host (`bl-…`), whichever site it finally
                # ended up on — a document that redirects `akamai.net` to `akamai.com` is
                # loaded, not failed, and an address-matched probe just cannot see it.
                main = None
                if config:
                    shell = next((f for f in page.frames if f.url.startswith(config['parent'])), None)
                    main = next((f for f in page.frames if f.parent_frame is shell
                                 and (urlsplit(f.url).hostname or '').startswith('bl-')), None)
                    if main is not None:
                        try:
                            title = await main.title()
                        except Exception:
                            main = None
                if main is None:
                    # Prefer the proxied form, fall back to the host, and never guess.
                    proxied = [f for f in page.frames if f'/https://{host}' in f.url]
                    for frame in (proxied or [f for f in page.frames if host in f.url]):
                        try:
                            title = await frame.title()
                        except Exception:
                            continue
                        if title:
                            break
                # Where the realm actually is, in the page's own currency — both engines
                # virtualise `location.href`, so this answers the site address. It is what
                # separates "redirected somewhere real" from "the door never delivered".
                if main is not None:
                    try:
                        landed = await main.evaluate('location.href')
                    except Exception:
                        landed = None
                workers = len(page.workers)
                if selector:
                    for frame in page.frames:
                        try:
                            locator = frame.locator(selector).first
                            if not await locator.count():
                                continue
                            text = (await locator.inner_text(timeout=3000)) if expected else ' '
                        except Exception:
                            continue
                        if expected is None or expected in text:
                            found = frame.url.rsplit('/', 1)[-1][:40] or frame.url[:40]
                            break
                # A row with no selector is a sweep row: the honest verdict is "did a document
                # arrive, and did the *site* title it" — the shell titles itself "Browser Lite"
                # and the door's own failure document titles itself "Error Page", so either
                # answer means the realm never loaded. Which is a weaker claim than the
                # selector makes, on purpose; the ledgers and a careful second look decide.
                ours = ('Browser Lite', 'Error Page')
                verdict = 'PASS' if (found or (not selector and title and title not in ours)) else 'FAIL'
            except Exception as exc:
                verdict, errors = 'FAIL', errors + [str(exc)[:600]]
            print(json.dumps({'site': name, 'status': verdict, 'matchedIn': found, 'title': title[:60],
                              'landed': (landed or '')[:120] or None,
                              'workers': workers, 'page_errors': errors[:4], 'worker_errors': worker_errors[:4],
                              'escaped': escaped[:3], 'bad': len(bad), 'bad_sample': bad[:3]}), flush=True)
            await context.close()
        await browser.close()

asyncio.run(main())
