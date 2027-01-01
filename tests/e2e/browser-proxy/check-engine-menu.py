"""The page-engine menu: what it says, that nothing restarts without a choice, and what a choice does.
The manager's two answers (`prefs`, `restart`) are stood in for; the fixture has no manager."""
import asyncio
import json
import os
from pathlib import Path
import sys
from urllib.parse import quote
from engines import CHROMIUM, SANDBOX, WEBKIT
from playwright.async_api import async_playwright, expect


async def main():
    engine = sys.argv[1]
    proc = await asyncio.create_subprocess_exec('node', str(Path(__file__).with_name('gateway-fixture.cjs')),
                                                env={**os.environ, 'VT_REALM_TEST': '1'}, stdout=asyncio.subprocess.PIPE)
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
            errors, asked, state = [], [], {'running': 'native', 'saved': 'native', 'fail': False}
            # (WebKit also reports the fixture site's refused requests here.)
            page.on('pageerror', lambda e: None if '/bl-u' in str(e) else errors.append(str(e)))

            async def prefs(route):
                save = (route.request.post_data_json or {}).get('save')
                if save:
                    asked.append(save)
                    state['saved'] = save.get('engine', state['saved'])
                await route.fulfill(json={'prefs': {'adblock': True, 'engine': state['saved']}, 'engine': state['running']})

            async def restart(route):
                asked.append('restart')
                await asyncio.sleep(.4)
                if state['fail']:
                    return await route.fulfill(status=503, json={'message': 'Retry shortly.'})
                state['running'] = state['saved']
                await route.fulfill(json={'restarted': True})
            await page.route('**/api/prefs', prefs)
            await page.route('**/api/restart', restart)
            await page.goto(config['parent'] + '/app?url=' + quote('http://a.source-one.test/', safe=''))
            site = page.frame_locator('#stage > iframe:not([hidden])')
            await expect(site.locator('h1')).to_have_text('Site a', timeout=20000)
            await site.locator('#button').click()
            await expect(site.locator('#count')).to_have_text('1')

            button, menu = page.locator('#engine-button'), page.locator('#engine-menu')
            standard, compatibility = page.get_by_role('radio', name='Standard'), page.get_by_role('radio', name='Compatibility')
            await expect(button).to_have_accessible_name('Page engine: Standard')
            box = await button.bounding_box()
            assert box['width'] >= 44 and box['height'] >= 44, box
            await button.click()
            await expect(standard).to_be_checked()
            await expect(compatibility).not_to_be_checked()
            shape, view = await menu.bounding_box(), page.viewport_size
            assert shape['x'] >= 0 and shape['x'] + shape['width'] <= view['width'] and shape['y'] + shape['height'] <= view['height'], shape
            if os.environ.get('VT_SHOT'):
                await page.screenshot(path=os.environ['VT_SHOT'] + engine + '-menu.png')
            # Looking changes nothing: outside, Escape, and the engine already in use all just close it.
            await page.mouse.click(20, view['height'] - 40)
            await expect(menu).to_be_hidden()
            await button.click()
            await page.keyboard.press('ArrowDown')
            await expect(compatibility).to_be_focused()
            await page.keyboard.press('Escape')
            await expect(menu).to_be_hidden()
            await button.click()
            await standard.click()
            await expect(menu).to_be_hidden()
            assert asked == [], asked
            await expect(site.locator('#count')).to_have_text('1')
            # A choice saves, restarts, reloads the page and marks the button.
            await button.click()
            await compatibility.click()
            await expect(page.locator('#engine-note')).to_have_text('Restarting the browser…')
            await expect(menu).to_be_hidden()
            assert asked == [{'engine': 'hammerhead'}, 'restart'], asked
            await expect(button).to_have_accessible_name('Page engine: Compatibility')
            await expect(button).to_have_class('fallback')
            await expect(site.locator('#count')).to_have_text('0', timeout=20000)
            if os.environ.get('VT_SHOT'):
                await page.screenshot(path=os.environ['VT_SHOT'] + engine + '-chosen.png')
            # A restart that fails says so, and the menu keeps telling what runs and what was chosen.
            state['fail'] = True
            await button.click()
            await standard.click()
            await expect(page.locator('#status')).to_contain_text('could not be changed')
            await button.click()
            await expect(compatibility).to_be_checked()
            await expect(page.locator('#engine-note')).to_contain_text('Standard is chosen but not running yet')
            state['fail'] = False
            asked.clear()
            await standard.click()
            await expect(button).to_have_accessible_name('Page engine: Standard')
            assert asked == ['restart'], asked
            await browser.close()
        assert not errors, errors
        print('PASS', engine)
    finally:
        proc.terminate()
        await proc.wait()

asyncio.run(main())
