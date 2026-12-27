#!/usr/bin/env python3
"""The table page (Files, .csv/.tsv) in a real browser: a made-up file, on a phone and on a computer.
Other files can be named to look at them: --file x.csv --shots DIR."""
import argparse
import http.server
import os
import re
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from playwright.sync_api import sync_playwright

HTML = Path(__file__).resolve().parents[2] / 'apps/everyday/files/table.html'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--engine', choices=['chromium', 'webkit'], default='chromium')
parser.add_argument('--browser-path')
parser.add_argument('--file', action='append', default=[])
parser.add_argument('--shots')
args = parser.parse_args()
MADE = 'name,n,note\n' + ''.join(f'item {i},{i * 37 % 1000},{"needle, here" if i % 100 == 7 else "x"}\n'.replace(
    'needle, here', '"needle, here"') for i in range(5000))


class Handler(http.server.BaseHTTPRequestHandler):
    """The page, and /api/fs/download as the manager gives it. A real server: a file of 100 MB is
    too much for Playwright's own made-up answers."""
    def do_GET(self):
        u = urlsplit(self.path)
        if u.path == '/table.html':
            return self.give(HTML.read_bytes(), 'text/html')
        if u.path != '/api/fs/download':
            return self.send_error(404)
        q = parse_qs(u.query)
        path, cap = q['path'][0], int(q['max'][0])
        if path == '/old-agent.csv':                    # ignores `max`, names no size
            return self.give(b'a,b\n' + b'1,2\n' * (34 << 18), 'text/csv')
        if path == '/made.csv':
            return self.give(MADE.encode()[:cap], 'text/csv', len(MADE))
        with open(path, 'rb') as f:
            size = os.path.getsize(path)
            self.give(None, 'text/csv', size, min(size, cap))
            left = min(size, cap)
            while left > 0:
                piece = f.read(min(1 << 20, left))
                left -= len(piece)
                self.wfile.write(piece)

    def give(self, body, kind, whole=None, length=None):
        self.send_response(200)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body) if length is None else length))
        if whole is not None:
            self.send_header('X-File-Size', str(whole))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def log_message(self, *a):
        pass


server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()


def open_page(browser, phone, path):
    page = browser.new_page(viewport={'width': 440, 'height': 800} if phone else {'width': 1200, 'height': 760},
                            has_touch=phone, is_mobile=phone and args.engine == 'chromium')
    page.errors = []
    page.on('pageerror', lambda e: page.errors.append(str(e)))
    t = time.time()
    page.goto(f'http://127.0.0.1:{server.server_port}/table.html?path={quote(path)}')
    page.wait_for_function("/row/.test(document.querySelector('#info').textContent) && !/ing…/.test(document.querySelector('#info').textContent) || !document.querySelector('#msg').hidden && !/Loading/.test(document.querySelector('#msg').textContent)", timeout=60000)
    page.took = time.time() - t
    return page


def info(page):
    return page.locator('#info').text_content()


def settle(page):
    page.wait_for_timeout(250)
    page.wait_for_function("!/ing…/.test(document.querySelector('#info').textContent)", timeout=60000)


def firsts(page, col, n=3):
    return page.evaluate("""([c, n]) => [...document.querySelectorAll('.row')].slice(0, n)
        .map(r => (r.querySelector(`[data-c="${c}"]`) || {}).textContent)""", [col, n])


with sync_playwright() as p:
    browser = getattr(p, args.engine).launch(headless=True, executable_path=args.browser_path)
    for phone in (False, True):
        page = open_page(browser, phone, '/made.csv')
        assert info(page).startswith('5,000 rows'), info(page)
        assert firsts(page, 0) == ['item 0', 'item 1', 'item 2']
        assert page.evaluate("document.querySelectorAll('.row').length") < 120, 'only what is on screen is made'
        page.click('#head [data-c="1"]'); settle(page)
        assert firsts(page, 1) == ['0', '0', '0'] and firsts(page, 0)[1] == 'item 1000'
        page.click('#head [data-c="1"]'); settle(page)
        assert firsts(page, 1) == ['999', '999', '999']
        page.click('#head [data-c="1"]'); settle(page)
        assert firsts(page, 0) == ['item 0', 'item 1', 'item 2'], 'the third press gives the file\'s own order'
        page.fill('#q', 'NEEDLE'); settle(page)
        assert info(page).startswith('50 of 5,000 rows'), info(page)
        assert firsts(page, 0) == ['item 7', 'item 107', 'item 207'] and page.locator('mark').count() > 5
        page.fill('#q', 'nothing like it'); settle(page)
        assert 'No row contains' in page.locator('#msg').text_content()
        page.fill('#q', ''); settle(page)
        page.evaluate("document.querySelector('#sc').scrollTop = 1e9"); page.wait_for_timeout(200)
        assert page.evaluate("[...document.querySelectorAll('.row')].pop().textContent").startswith('5,000item 4999')
        box = page.evaluate("""(() => { const s = document.querySelector('#sc').getBoundingClientRect(),
            r = [...document.querySelectorAll('.row')].pop().getBoundingClientRect(); return [r.bottom - s.top - document.querySelector('#sc').clientHeight] })()""")
        assert abs(box[0]) < 3, ('the last row ends at the bottom', box)
        page.locator('.row [data-c="2"]').last.click()
        assert page.locator('#cell-v').text_content() == 'x' and page.locator('#cell-k').text_content() == 'note'
        assert page.evaluate("document.querySelector('.c.on').getBoundingClientRect().bottom <= document.querySelector('#cell').getBoundingClientRect().top + 1")
        page.keyboard.press('Escape')
        assert not page.locator('#cell').is_visible()
        assert not page.errors, page.errors
        page.close()
    page = open_page(browser, True, '/old-agent.csv')
    assert 'its first 32 MB' in page.locator('#note').text_content(), 'a file cut short says so'
    page.close()
    print(args.engine, 'made-up file: ok')
    for f in args.file:
        for phone in (False, True):
            page = open_page(browser, phone, os.path.abspath(f))
            shot = lambda s: args.shots and page.screenshot(path=f"{args.shots}/{os.path.basename(f)}-{'phone' if phone else 'pc'}-{s}.png")
            shot('open')
            line = [os.path.basename(f), 'phone' if phone else 'pc', f'{page.took:.1f}s', info(page)]
            if re.search(r'\d', info(page)):
                t = time.time(); page.locator('#head [data-c="1"]').click(); settle(page); line.append(f'sort {time.time() - t:.1f}s')
                t = time.time(); page.fill('#q', 'qwen'); settle(page); line.append(f'search {time.time() - t:.1f}s {info(page)}')
                shot('search')
                page.fill('#q', ''); settle(page)
                page.evaluate("document.querySelector('#sc').scrollTop = 1e9"); page.wait_for_timeout(200)
                page.locator('.row .c').last.click(); shot('end')
            print(*line, 'errors:', page.errors)
            page.close()
    browser.close()
