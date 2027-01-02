"""A link to another site that is a file, or nothing: the page it was on stays."""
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
            a,b='http://a.source-one.test/','http://b.source-two.test/'
            page=await context.new_page()
            await page.goto(config['parent']+'/app?url='+quote(a+'came?start',safe=''))
            inside=page.frame_locator('#stage > iframe:not([hidden])')
            async def told(path,referer,site):
                await expect(inside.locator('#came')).to_have_text(' '.join(['/came?'+path,referer,site,referer]),timeout=10000)
            async def press(name):await inside.locator('#'+name).click()
            await told('start','-','none')
            await press('near');await told('near',a+'came?start','same-origin')
            for name in ('file','nothing','file'):
                if name=='file':
                    async with page.expect_download(timeout=10000) as saved:await press(name)
                    assert Path(await (await saved.value).path()).stat().st_size==5000
                else:await press(name)
                await asyncio.sleep(.5)
                await told('near',a+'came?start','same-origin')
                await expect(page.locator('#address')).to_have_value(a+'came?near')
                await expect(page.locator('#back')).to_be_enabled();await expect(page.locator('#forward')).to_be_disabled()
            await asyncio.sleep(1.5)
            await page.locator('#back').click();await told('start','-','none')
            await browser.close()
            print(json.dumps({'engine':engine,'status':'PASS','checks':['file after a redirect','204','Back']}))
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
