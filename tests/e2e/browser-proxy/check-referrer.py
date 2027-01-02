"""Which page led here: told to the site and to its script, and again on Back and Reload."""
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
            await press('far');await told('far',a,'cross-site')
            await page.locator('#back').click();await told('near',a+'came?start','same-origin')
            await page.locator('#reload').click();await asyncio.sleep(1);await told('near',a+'came?start','same-origin')
            await page.locator('#forward').click();await told('far',a,'cross-site')
            await press('near');await told('near',b+'came?far','same-origin')
            await page.locator('#address').fill(b+'came?far');await page.locator('#address').press('Enter')
            await told('far','-','none')
            await page.locator('#address').fill(a+'came?start');await page.locator('#address').press('Enter')
            await told('start','-','none')
            await press('hop');await told('hop',a,'cross-site')
            await page.locator('#back').click();await told('start','-','none')
            await press('again');await expect(inside.locator('#came')).to_contain_text('/came?pushed')
            await asyncio.sleep(1);await page.locator('#back').click();await told('start','-','none')
            await press('hush');await told('hush','-','cross-site')
            await page.locator('#back').click();await told('start','-','none')
            await press('quiet');await told('quiet',a,'cross-site')
            await inside.locator('#far').evaluate('a=>{a.href="http://a.source-one.test/came?start";}');await press('far')
            await told('start','-','cross-site')
            await press('via');await told('past',b,'cross-site')
            await page.locator('#back').click();await told('start','-','none')
            await browser.close()
            print(json.dumps({'engine':engine,'status':'PASS','checks':['same site','other site','back','forward','reload','typed','redirect','noreferrer','policy','forwarding page']}))
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
