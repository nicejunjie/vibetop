#!/usr/bin/env python3
"""The schedule form's "when the limit resets": shown for an agent, sent once or after
every reset. Uses routed fixtures and Chromium/WebKit; no production terminals are touched.
"""
import argparse
import pathlib
import time
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
APP = ROOT / 'apps/everyday/terminal'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--engine', choices=['chromium', 'webkit'], default='chromium')
parser.add_argument('--browser-path')
parser.add_argument('--shots', help='folder for screenshots')
args = parser.parse_args()
RESET = int(time.time()) // 60 * 60 + 7200


def check(browser, size):
    page = browser.new_page(viewport={'width': size[0], 'height': size[1]})
    errors, posts, cancelled, queue, asked = [], [], [], [], [0]
    page.on('pageerror', lambda e: errors.append(str(e)))

    def route(r):
        url = urlsplit(r.request.url)
        path, post = url.path, r.request.method == 'POST'
        if path == '/':
            r.fulfill(body=(APP / 'terminals.html').read_text(), content_type='text/html')
        elif path in ('/terminal-frame.js', '/tab-sync.js'):
            r.fulfill(path=str(APP / ('lib' if 'sync' in path else '.') / path[1:]), content_type='application/javascript')
        elif path.endswith('.js'):
            r.fulfill(body='', content_type='application/javascript')
        elif path == '/api/terminals/status':
            r.fulfill(json={'running': [1, 2], 'order': [1, 2], 'schedules': queue})
        elif path == '/api/terminals/limit':
            asked[0] += 1
            if url.query == 'term=2':
                r.fulfill(json={'limit': None, 'plan': None})
            elif asked[0] == 1:                 # the first reading is still on its way
                r.fulfill(json={'limit': None, 'plan': 'claude'})
            else:
                r.fulfill(json={'limit': {'plan': 'claude', 'name': 'Claude', 'pct': .9, 'reset': RESET, 'at': RESET + 60}})
        elif path == '/api/terminals/schedules' and post:
            b = r.request.post_data_json
            posts.append(b)
            e = dict(b, id='e%d' % len(posts), status='pending', runs=0, error=None, limit='claude' if b['limit'] else None)
            queue.append(e)
            r.fulfill(json={'ok': True, 'id': e['id'], 'schedule': e})
        elif path == '/api/terminals/schedules/cancel':
            cancelled.append(r.request.post_data_json['id'])
            queue[:] = [e for e in queue if e['id'] != cancelled[-1]]
            r.fulfill(json={'ok': True})
        elif path == '/api/terminals/schedules':
            r.fulfill(json={'schedules': queue})
        elif path.startswith('/api/'):
            r.fulfill(json={})
        else:
            r.fulfill(body='<body>Connected<script>window.term={scrollToBottom:function(){}};</script></body>', content_type='text/html')

    def shot(name):
        if args.shots:
            page.screenshot(path='%s/%s-%d-%s.png' % (args.shots, args.engine, size[0], name))

    def fits():
        assert page.evaluate("""() => { const p = document.getElementById('sched-panel'), r = p.getBoundingClientRect();
            return r.left >= 0 && r.right <= innerWidth && p.scrollWidth <= p.clientWidth
              && [...p.querySelectorAll('button')].every(b => !b.offsetWidth || b.getBoundingClientRect().right <= r.right) }""")

    page.route('**/*', route)
    page.goto('http://vibetop.test/')
    page.locator('.tab[data-n="1"].active').wait_for()
    line, text, row = page.locator('#sp-limit'), page.locator('#sp-text'), page.locator('#sp-list li')
    page.locator('#sched-btn').click()
    assert line.is_hidden()
    line.wait_for(timeout=6000)
    clock = time.strftime('%H:%M', time.localtime(RESET))
    assert 'When Claude’s limit resets' in line.inner_text() and clock in line.inner_text(), line.inner_text()
    fits()

    # Once: no time to pick. The message is a suggestion, not a rule.
    line.click()
    assert text.input_value() == 'continue'
    assert page.locator('#sp-at').is_hidden() and page.locator('.sp-quick').is_hidden()
    line.click()
    assert text.input_value() == '' and page.locator('#sp-at').is_visible() and page.locator('.sp-quick').is_visible()
    text.fill('go on with part 2')
    line.click()
    assert text.input_value() == 'go on with part 2'
    shot('once')
    page.locator('#sp-go').click()
    row.first.wait_for()
    assert posts[-1]['limit'] is True and posts[-1]['until'] is None and posts[-1]['at'] == RESET + 60, posts
    assert 'Claude reset' in row.first.inner_text() and 'each' not in row.first.inner_text()
    assert line.get_attribute('aria-pressed') == 'false' and page.locator('#sp-at').is_visible()

    # After every reset, until an end that the quick buttons move.
    line.click()
    page.locator('#sp-loop').click()
    assert 'Each time Claude’s limit resets' in line.inner_text(), line.inner_text()
    assert page.locator('#sp-every').is_hidden() and page.locator('#sp-until').is_visible()
    for _ in range(3):
        page.locator('.sp-quick [data-min="300"]').click()
    fits()
    shot('loop')
    page.locator('#sp-go').click()
    row.nth(1).wait_for()
    assert posts[-1]['text'] == 'continue' and posts[-1]['until'] == RESET + 120 + 15 * 3600, posts[-1]
    assert 'each Claude reset' in row.nth(1).inner_text()

    # Editing keeps what it waits for; a plain message is still a plain message.
    row.nth(1).locator('.ed').click()
    assert line.get_attribute('aria-pressed') == 'true' and page.locator('#sp-until').is_visible()
    text.fill('next')
    page.locator('#sp-go').click()
    page.get_by_text('Updated').wait_for()
    assert cancelled == ['e2'] and posts[-1]['limit'] and posts[-1]['text'] == 'next' and posts[-1]['until'], posts[-1]
    text.fill('plain')
    page.locator('#sp-go').click()
    row.nth(2).wait_for()
    assert not posts[-1]['limit'] and posts[-1]['every'] is None
    shot('list')

    # The time has a panel of its own; the date does not open it, and typing goes on working.
    panel, clock = page.locator('#sp-time'), page.locator('#sp-at-time')
    pick = lambda what: panel.get_by_role('button', name=what, exact=True).click()
    page.evaluate("document.getElementById('sp-at-time').value = '18:48'")
    clock.click()
    assert panel.is_visible() and panel.locator('.on').all_inner_texts() == ['6', 'PM'], panel.inner_text()
    r = panel.bounding_box()
    assert r['x'] >= 0 and r['x'] + r['width'] <= size[0] and r['y'] + r['height'] <= size[1], r
    pick('7'); pick(':05'); pick('AM')
    assert clock.input_value() == '07:05' and panel.is_visible()
    pick('PM'); pick('12')
    assert clock.input_value() == '12:05'
    shot('time')
    clock.click()
    assert panel.is_hidden()
    clock.click()
    page.keyboard.press('Escape')
    assert panel.is_hidden() and page.locator('#sched-panel').is_visible()
    clock.click()
    page.locator('#sched-panel h3').click()
    assert panel.is_hidden()
    page.locator('#sp-at').click()
    assert panel.is_hidden()
    fits()

    # A terminal without an agent offers nothing.
    page.keyboard.press('Escape')
    page.locator('.tab[data-n="2"]').click()
    page.locator('#sched-btn').click()
    page.wait_for_timeout(500)
    assert line.is_hidden()
    assert not errors, errors
    page.close()


with sync_playwright() as p:
    b = getattr(p, args.engine).launch(headless=True, executable_path=args.browser_path)
    for size in ((1200, 800), (440, 850), (320, 560)):
        check(b, size)
        print(f'{args.engine} {size[0]}px: once, every reset, edit and no agent are right')
    b.close()
