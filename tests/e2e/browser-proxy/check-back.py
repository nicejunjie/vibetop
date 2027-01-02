"""Back and Reload bring the reader to where they were, and always reach the page."""
import asyncio
import json
import os
from pathlib import Path
import sys
from urllib.parse import quote
from engines import CHROMIUM, SANDBOX, WEBKIT
from playwright.async_api import async_playwright, expect

async def main():
    engine=sys.argv[1]
    proc=await asyncio.create_subprocess_exec('node',str(Path(__file__).with_name('gateway-fixture.cjs')),
        env={**os.environ,'VT_REALM_TEST':'1'},stdout=asyncio.subprocess.PIPE)
    try:
        config=json.loads(await asyncio.wait_for(proc.stdout.readline(),15))
        async with async_playwright() as p:
            options={'headless':True,'proxy':{'server':config['browserProxy']}}
            if engine=='chromium':options.update(executable_path=CHROMIUM,chromium_sandbox=SANDBOX)
            else:options.update(executable_path=WEBKIT)
            browser=await getattr(p,engine).launch(**options)
            context=await browser.new_context(ignore_https_errors=True)
            await context.add_cookies([config['cookie']])
            async def start(path):
                page=await context.new_page()
                await page.goto(config['parent']+'/app?url='+quote('http://a.source-one.test'+path,safe=''))
                frame=page.frame_locator('#stage > iframe:not([hidden])')
                await expect(frame.locator('#a59')).to_be_attached()
                return page,frame
            async def at(frame,y):
                seen=None
                for _ in range(40):
                    seen=await frame.locator('body').evaluate('()=>scrollY')
                    if abs(seen-y)<2:break
                    await asyncio.sleep(.1)
                assert abs(seen-y)<2,f'at {seen}, not {y}'
            page,frame=await start('/feed')
            await frame.locator('body').evaluate('()=>scrollTo(0,1500)');await page.wait_for_timeout(500)
            await frame.locator('body').evaluate('b=>{b.tabIndex=-1;b.focus({preventScroll:true})}');await frame.locator('body').press('Shift');await frame.locator('#a30').evaluate('a=>a.click()');await expect(frame.locator('#item')).to_be_visible()
            await page.locator('#back').click();await expect(frame.locator('#a59')).to_be_attached()
            await at(frame,1500)
            await page.locator('#reload').click();await page.wait_for_timeout(600);await expect(frame.locator('#a59')).to_be_attached()
            await at(frame,1500)
            # And once more: the position survives the page it was given to.
            await page.locator('#forward').click();await expect(frame.locator('#item')).to_be_visible()
            await page.locator('#back').click();await expect(frame.locator('#a59')).to_be_attached()
            await at(frame,1500)
            await page.close()
            # A page that places its reader itself is left alone.
            page,frame=await start('/feed?own')
            await frame.locator('body').evaluate('()=>scrollTo(0,1500)');await page.wait_for_timeout(500)
            await frame.locator('body').evaluate('b=>{b.tabIndex=-1;b.focus({preventScroll:true})}');await frame.locator('body').press('Shift');await frame.locator('#a30').evaluate('a=>a.click()');await expect(frame.locator('#item')).to_be_visible()
            await page.locator('#back').click();await expect(frame.locator('#a59')).to_be_attached()
            await page.wait_for_timeout(1000);await at(frame,0)
            await page.close()
            # A page with a capturing message listener still gets the toolbar's Back.
            page,frame=await start('/feed?listen')
            await frame.locator('body').evaluate("()=>{window.same=true;history.pushState({},'','/feed?listen&step');postMessage('x','*')}")
            await page.wait_for_timeout(200)
            seen=await frame.locator('body').evaluate('()=>[window.heard,window.same]')
            assert seen[1] and (seen[0]=='x' or os.environ.get('VT_BROWSER_ENGINE')!='native'),seen   # the old engine delivers only its own envelope
            await expect(page.locator('#address')).to_have_value('http://a.source-one.test/feed?listen&step')
            await page.locator('#back').click()
            await expect(page.locator('#address')).to_have_value('http://a.source-one.test/feed?listen')
            assert await frame.locator('body').evaluate('()=>window.same'),'Back loaded the page again'
            await page.close()
            await browser.close()
            print(json.dumps({'engine':engine,'status':'PASS','checks':['scroll after Back','Reload','again','own restoration','capturing message listener']}))
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
