"""A page that moves on with a refresh (tag, header, script) stays in Browser Lite."""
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
            failed=[]
            for how,host in (('tag','b.source-two.test'),('relative','a.source-one.test'),('header','b.source-two.test'),
                             ('property','b.source-two.test'),('late','b.source-two.test'),('markup','b.source-two.test')):
                page=await context.new_page()
                await page.goto(config['parent']+'/app?url='+quote('http://a.source-one.test/refresh?how='+how,safe=''))
                there=page.frame_locator('#stage > iframe:not([hidden])').locator('#there')
                try:
                    await expect(there).to_have_text(host+'/refreshed?a=1&b=2',timeout=10000)
                    await expect(page.locator('#address')).to_have_value('http://'+host+'/refreshed?a=1&b=2')
                except AssertionError as error:failed.append(how+': '+str(error)[:200])
                await page.close()
            await browser.close()
            assert not failed,failed
            print(json.dumps({'engine':engine,'status':'PASS','checks':['tag','relative','header','property','late','markup']}))
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
