"""The toolbar's settings: what they say, and that clearing a site leaves nothing of it in the jar or in the
browser, touches no other site, and does not take a later sign-in."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.parse import quote
from engines import CHROMIUM, SANDBOX, WEBKIT
from playwright.async_api import async_playwright, expect

WRITE = """name=>new Promise((done,fail)=>{document.cookie=name+'=1;path=/;max-age=99999';localStorage.setItem(name,'1');sessionStorage.setItem(name,'1');
  const r=indexedDB.open('logins',1);r.onupgradeneeded=()=>r.result.createObjectStore('s');r.onerror=()=>fail(r.error);
  r.onsuccess=()=>{const t=r.result.transaction('s','readwrite');t.objectStore('s').put(1,name);t.oncomplete=()=>{r.result.close();done()}}})"""
READ = """()=>new Promise((done,fail)=>{const r=indexedDB.open('logins',1);r.onupgradeneeded=()=>r.result.createObjectStore('s');r.onerror=()=>fail(r.error);
  r.onsuccess=()=>{const q=r.result.transaction('s').objectStore('s').getAllKeys();q.onsuccess=()=>{r.result.close();
    const mine=names=>names.filter(n=>/^(old|new|other)$/.test(n)).sort();   // the fixture's page has things of its own
    done([mine(document.cookie.split('; ').map(c=>c.split('=')[0])),mine(Object.keys(localStorage)),mine(Object.keys(sessionStorage)),q.result])}}})"""


async def main():
    engine = sys.argv[1]
    expect.set_options(timeout=15000)
    profile = tempfile.TemporaryDirectory()
    proc = await asyncio.create_subprocess_exec('node', str(Path(__file__).with_name('gateway-fixture.cjs')),
        env={**os.environ, 'VT_REALM_TEST': '1', 'VT_FIXTURE_PROFILE': profile.name}, stdout=asyncio.subprocess.PIPE)
    try:
        config = json.loads(await asyncio.wait_for(proc.stdout.readline(), 15))
        async with async_playwright() as p:
            options = {'headless': True, 'proxy': {'server': config['browserProxy']}}
            options.update({'executable_path': CHROMIUM, 'chromium_sandbox': SANDBOX} if engine == 'chromium' else {'executable_path': WEBKIT})
            browser = await getattr(p, engine).launch(**options)
            device = {k: v for k, v in p.devices['iPhone 13'].items() if k != 'default_browser_type'} if engine == 'webkit' else {'viewport': {'width': 1280, 'height': 800}}
            context = await browser.new_context(ignore_https_errors=True, **device)
            await context.add_cookies([config['cookie']])
            page = await context.new_page()

            async def hosted(route):   # as the manager serves it: with the user's profile
                answer = await route.fetch()
                await route.fulfill(response=answer, body=(await answer.text()).replace('<head>', '<head><meta name="vt-profile" content="p">', 1))
            await page.route('**/app?*', hosted)
            await page.goto(config['parent'] + '/app?url=' + quote('http://a.source-one.test/', safe=''))
            site, address = page.frame_locator('#stage > iframe:not([hidden])'), page.get_by_role('textbox', name='Address or search')

            async def shown(title):
                await expect(site.locator('h1')).to_have_text(title)
                frame = await (await page.query_selector('#stage > iframe:not([hidden])')).content_frame()
                await frame.wait_for_load_state()
                return frame

            async def visit(url, title):
                await address.fill(url)
                await address.press('Enter')
                return await shown(title)

            async def holds(frame, wanted):
                found = await frame.evaluate(READ)
                assert found == wanted, found

            button, panel = page.locator('#settings-button'), page.locator('#settings')
            await (await shown('Site a')).evaluate(WRITE, 'old')
            await (await visit('http://b.source-two.test/', 'Site b')).evaluate(WRITE, 'other')
            frame = await visit('http://a.source-one.test/', 'Site a')
            await holds(frame, [['old'], ['old'], ['old'], ['old']])

            box = await button.bounding_box()
            assert box['width'] >= 44 and box['height'] >= 44, box
            await button.click()
            shape, view = await panel.bounding_box(), page.viewport_size
            assert shape['x'] >= 0 and shape['x'] + shape['width'] <= view['width'] and shape['y'] + shape['height'] <= view['height'], shape
            await expect(page.locator('#clear-site')).to_have_text('Clear for a.source-one.test…')
            if os.environ.get('VT_SHOT'):
                await page.screenshot(path=os.environ['VT_SHOT'] + engine + '-settings.png')
            await page.mouse.click(20, view['height'] - 40)
            await expect(panel).to_be_hidden()
            # A switch is kept by the door.
            await button.click()
            logins = page.get_by_role('switch', name='Use sign-ins')
            async with page.expect_response('**/api/prefs') as saved:
                await logins.click()
            assert (await (await saved.value).json())['prefs']['browserLogins'] is False, await (await saved.value).text()
            await logins.click()
            # Asking is not clearing.
            await page.locator('#clear-site').click()
            await expect(page.locator('#clear-text')).to_contain_text('Signs you out of a.source-one.test here')
            await expect(page.locator('#clear-text')).to_contain_text('opens signed in again')
            if os.environ.get('VT_SHOT'):
                await page.screenshot(path=os.environ['VT_SHOT'] + engine + '-confirm.png')
            await page.locator('#clear-cancel').click()
            await holds(frame, [['old'], ['old'], ['old'], ['old']])

            seen = 'async()=>(await(await fetch("/seen")).json()).filter(r=>r.host==="a.source-one.test"&&r.path==="/").map(r=>r.cookie)'
            count = len(await page.evaluate(seen))
            await page.locator('#clear-site').click()
            await page.locator('#clear-go').click()
            await expect(panel).to_be_hidden()
            await expect(page.locator('#status')).to_have_text('Cleared a.source-one.test.')
            frame = await shown('Site a')
            await holds(frame, [[], [], [], []])
            asked = (await page.evaluate(seen))[count:]
            assert asked and asked[0] == '', asked
            # What comes after stays, and the other site was never touched.
            await frame.evaluate(WRITE, 'new')
            await page.locator('#reload').click()
            await page.wait_for_timeout(1500)
            frame = await shown('Site a')
            await holds(frame, [['new'], ['new'], ['new'], ['new']])
            frame = await visit('http://b.source-two.test/', 'Site b')
            await holds(frame, [['other'], ['other'], ['other'], ['other']])
            # All sites.
            await button.click()
            await page.locator('#clear-all').click()
            await expect(page.locator('#clear-text')).to_contain_text('every site')
            await page.locator('#clear-go').click()
            await expect(page.locator('#status')).to_have_text('Cleared all sites.')
            assert await (await shown('Site b')).evaluate(READ) == [[], [], [], []]
            assert await (await visit('http://a.source-one.test/', 'Site a')).evaluate(READ) == [[], [], [], []]
            await browser.close()
        print('PASS', engine)
    finally:
        proc.terminate()
        await proc.wait()
        profile.cleanup()

asyncio.run(main())
