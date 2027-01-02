"""Google sign-in hand-off through the actual browser UI: the bar appears, and the
tab returns to the site by itself once the Browser's logins for it change."""
import asyncio
import json
import os
import re
from pathlib import Path
import sys
from urllib.parse import quote
from engines import CHROMIUM, SANDBOX, WEBKIT
from playwright.async_api import async_playwright, expect

async def main():
    engine=sys.argv[1]
    expect.set_options(timeout=20000)
    proc=await asyncio.create_subprocess_exec('node',str(Path(__file__).with_name('gateway-fixture.cjs')),
        env={**os.environ,'VT_REALM_TEST':'1'},stdout=asyncio.subprocess.PIPE)
    try:
        config=json.loads(await asyncio.wait_for(proc.stdout.readline(),15))
        async with async_playwright() as p:
            options={'headless':True,'proxy':{'server':config['browserProxy']}}
            if engine=='chromium':options.update(executable_path=CHROMIUM,chromium_sandbox=SANDBOX)
            else:options.update(executable_path=WEBKIT)
            browser=await getattr(p,engine).launch(**options)
            device={k:v for k,v in p.devices['iPhone 13'].items() if k!='default_browser_type'} if engine=='webkit' else {'viewport':{'width':1280,'height':800}}
            context=await browser.new_context(ignore_https_errors=True,**device)
            await context.add_cookies([config['cookie']])
            page=await context.new_page()
            async def hosted(route):   # as the manager serves it: the page knows who may hold it
                answer=await route.fetch()
                await route.fulfill(response=answer,body=(await answer.text()).replace('<head>','<head><meta name="vt-main-origins" content=\'["'+config['parent']+'"]\'>',1))
            await page.route('**/app?*',hosted)
            await page.goto(config['parent']+'/app?url='+quote('http://a.source-one.test/',safe=''))
            frame=page.frame_locator('#stage > iframe:not([hidden])')
            await expect(frame.locator('h1')).to_have_text('Site a')
            address=page.get_by_role('textbox',name='Address or search')
            # A Google service opens signed in with the session carried from the full
            # Browser (v1.38.130), so it gets no bar; only an interactive sign-in does.
            await address.fill('https://mail.google.com/'); await address.press('Enter')
            await expect(page.locator('.tab.active .select')).to_have_text(re.compile('mail.google.com|Page not available'))
            await page.wait_for_timeout(500)
            await expect(page.locator('#handoff')).to_be_hidden()
            # Google sign-in reached from a site: the bar, and the tab comes back on its own.
            await address.fill('http://a.source-one.test/'); await address.press('Enter')
            await expect(frame.locator('h1')).to_have_text('Site a')
            await expect(page.locator('#handoff')).to_be_hidden()
            await address.fill('https://accounts.google.com/signin'); await address.press('Enter')
            await expect(page.locator('#handoff')).to_be_visible()
            await expect(page.locator('#handoff-text')).to_contain_text('continues on its own')
            await expect(page.locator('#continue-here')).to_be_visible()
            await expect(frame.locator('h1')).to_have_text('Site a',timeout=30000)
            await expect(address).to_have_value('http://a.source-one.test/')
            await expect(page.locator('#handoff')).to_be_hidden()
            checks=await page.evaluate('async()=>(await (await fetch("/__test/login-checks")).json()).loginChecks')
            assert checks>=3,checks
            await page.wait_for_timeout(5000)
            after=await page.evaluate('async()=>(await (await fetch("/__test/login-checks")).json()).loginChecks')
            assert after==checks,'polling stops once the tab has continued: %s -> %s'%(checks,after)
            # Straight to Google, no site before it: it comes back too, and says so to the desktop if the full Browser was opened.
            await page.evaluate('fetch("/__test/login-checks",{method:"POST"})')
            await page.evaluate('''()=>{window.told=[];window.postMessage({type:'vibetop-browser-host'},location.origin);addEventListener('message',e=>{if(e.source===window)told.push(e.data.type)})}''')
            await page.locator('#new-tab').click()
            await address.fill('https://accounts.google.com/ServiceLogin?continue='+quote('https://mail.google.com/',safe='')); await address.press('Enter')
            await expect(page.locator('#handoff')).to_be_visible()
            await page.locator('#open-browser').click()
            await expect(page.locator('.tab.active .select')).to_have_text(re.compile('mail.google.com|Page not available'),timeout=30000)
            await expect(page.locator('#handoff')).to_be_hidden()
            told=await page.evaluate('told')
            assert told.count('vibetop-browser-open')==1 and told.count('vibetop-browser-return')==1,told
            print(json.dumps({'engine':engine,'status':'PASS','checks':['no bar on a Google service','sign-in bar','auto-continue on login change','polling stops','a sign-in with no site before it']}))
            await browser.close()
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
