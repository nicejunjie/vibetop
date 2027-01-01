"""Exercise state-preserving history through the actual Browser Lite toolbar."""
import asyncio
import json
import re
import os
from pathlib import Path
import sys
from urllib.parse import quote
from engines import CHROMIUM, SANDBOX, WEBKIT
from playwright.async_api import Error, async_playwright, expect

async def settled(page,frame):
    await expect(page.locator('body')).not_to_have_class(re.compile(r'loading'))
    await expect(frame.locator('#route')).to_have_text('{"route":0}')
    return await frame.locator('body').evaluate('window.documentMarker')

async def reloaded(frame,marker):
    for _ in range(200):
        try:
            if await frame.locator('body').evaluate('(_,old)=>window.documentMarker && window.documentMarker!==old',marker,timeout=1000):return
        except Error:pass
        await asyncio.sleep(.05)
    raise AssertionError('the forgotten page never reloaded')

async def main():
    engine=sys.argv[1]
    slow='--slow' in sys.argv
    expect.set_options(timeout=60000 if slow else 10000)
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
            page=await context.new_page();errors=[]
            page.on('pageerror',lambda error:errors.append(str(error)+'\n'+(error.stack or '')))
            page.on('response',lambda response:print('HTTP',response.status,response.url,flush=True) if response.status>=400 else None)
            page.on('requestfailed',lambda request:print('NETWORK',request.failure,request.url,flush=True))
            page.on('console',lambda message:print('CONSOLE',message.text,flush=True) if message.type=='error' else None)
            if slow:
                cdp=await context.new_cdp_session(page)
                await cdp.send('Network.enable')
                await cdp.send('Network.emulateNetworkConditions',{'offline':False,'latency':250,'downloadThroughput':102400,'uploadThroughput':51200})
            await page.add_init_script("""(()=>{const timer=window.setTimeout;window.setTimeout=(fn,ms,...args)=>timer(fn,ms===45000?150:ms,...args);})();""")
            await page.goto(config['parent']+'/app?url='+quote('http://a.source-one.test/history-delayed',safe=''))
            frame=page.frame_locator('#stage > iframe:not([hidden])')
            await expect(frame.locator('#route')).to_have_text('{"route":0}')
            await page.locator('#address').fill('http://b.source-two.test/history')
            await page.locator('#address').press('Enter')
            await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://b\.source-two\.test/'))
            await page.locator('#back').click()
            await expect(page.locator('#retry')).to_be_visible()
            await page.locator('#retry').click()
            await expect(page.locator('#retry')).to_be_visible()
            await page.evaluate("async()=>await fetch('/__test/release-pages',{method:'POST'})")
            await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://a\.source-one\.test/'))
            await expect(page.locator('#back')).to_be_disabled()
            await expect(page.locator('#forward')).to_be_enabled()
            await page.locator('#reload').click()
            await expect(page.locator('#retry')).to_be_visible()
            await page.locator('#retry').click()
            await expect(page.locator('#retry')).to_be_visible()
            await page.evaluate("async()=>await fetch('/__test/release-pages',{method:'POST'})")
            await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://a\.source-one\.test/'))
            await expect(page.locator('#back')).to_be_disabled()
            await expect(page.locator('#forward')).to_be_enabled()
            await page.locator('#forward').click()
            await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://b\.source-two\.test/'))
            # A lost control response is different from a slow document: Retry
            # must replay the same operation and retain the intended history slot.
            # A page that committed but has not reported yet (still loading when
            # the next address is typed) stays reachable with Back.
            await page.locator('#new-tab').click()
            await page.locator('#address').fill('http://a.source-one.test/history-delayed')
            await page.locator('#address').press('Enter')
            await expect(page.locator('#stage > iframe:not([hidden])')).to_have_count(1)
            await expect(page.locator('body')).to_have_class(re.compile(r'loading'))
            await page.locator('#address').fill('http://b.source-two.test/history')
            await page.locator('#address').press('Enter')
            await expect(frame.locator('#route')).to_have_text('{"route":0}')
            await expect(page.locator('#back')).to_be_enabled()
            await page.locator('#back').click()
            await expect(page.get_by_role('textbox',name='Address or search')).to_have_value('http://a.source-one.test/history-delayed')
            await page.wait_for_timeout(1500)
            await page.evaluate("async()=>await fetch('/__test/release-pages',{method:'POST'})")
            await expect(frame.locator('#route')).to_have_text('{"route":0}')
            await page.locator('.tab.active .close').click()
            # A lost control response is different from a slow document: Retry
            # must replay the same operation and retain the intended history slot.
            await page.locator('#new-tab').click()
            await page.locator('#address').fill('http://a.source-one.test/history')
            await page.locator('#address').press('Enter')
            await expect(frame.locator('#route')).to_have_text('{"route":0}')
            await page.locator('#address').fill('http://b.source-two.test/history')
            await page.locator('#address').press('Enter')
            await expect(frame.locator('#route')).to_have_text('{"route":0}')
            await expect(page.locator('#back')).to_be_enabled()
            lose_next=False
            async def lose_open(route):
                nonlocal lose_next
                if lose_next:
                    lose_next=False
                    await route.fetch()
                    await route.abort('connectionreset')
                else:await route.continue_()
            await page.route('**/api/open',lose_open)
            for action in ['back','reload']:
                lose_next=True
                await page.locator('#'+action).click()
                await expect(page.locator('#retry')).to_be_visible()
                await page.locator('#retry').click()
                await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://a\.source-one\.test/'))
                await expect(page.locator('#back')).to_be_disabled()
                await expect(page.locator('#forward')).to_be_enabled()
            await page.locator('#forward').click()
            await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://b\.source-two\.test/'))
            for expiry in ['heartbeat','recovery']:
                lose_next=True
                marker=await settled(page,frame)
                await page.locator('#back').click()
                await expect(page.locator('#retry')).to_be_visible()
                await page.evaluate("async()=>await fetch('/__test/expire',{method:'POST'})")
                if expiry=='heartbeat':
                    await page.evaluate("window.dispatchEvent(new Event('pageshow'))")
                else:
                    await page.locator('#retry').click()
                # A forgotten lane reloads the current page in place (v1.38.9x), quietly:
                # the lost Back is dropped, the entries stay, and Back still works.
                # The address already reads b: only a new document shows the reload happened.
                await reloaded(frame,marker)
                await expect(page.locator('#notice')).to_be_hidden()
                await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://b\.source-two\.test/'))
                await expect(frame.locator('#route')).to_have_text('{"route":0}')
                await expect(page.locator('#back')).to_be_enabled()
                await page.locator('#back').click()
                await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://a\.source-one\.test/'))
                await expect(frame.locator('#route')).to_have_text('{"route":0}')
                await expect(page.locator('#forward')).to_be_enabled()
                await page.locator('#forward').click()
                await expect(page.get_by_role('textbox',name='Address or search')).to_have_value(re.compile(r'^http://b\.source-two\.test/'))
                await expect(frame.locator('#route')).to_have_text('{"route":0}')
            # A forgotten lane nobody noticed yet: the toolbar still does what was asked, without an error.
            for action,host in [('back','a.source-one'),('reload','a.source-one'),('forward','b.source-two')]:
                marker=await settled(page,frame)
                await page.evaluate("async()=>await fetch('/__test/expire',{method:'POST'})")
                await page.locator('#'+action).click()
                await reloaded(frame,marker)
                await expect(page.get_by_role('textbox',name='Address or search')).to_have_value('http://'+host+'.test/history')
                await expect(page.locator('#notice')).to_be_hidden()
                back,forward=(page.locator('#back'),page.locator('#forward'))
                await expect(back if host[0]=='b' else forward).to_be_enabled()
                await expect(forward if host[0]=='b' else back).to_be_disabled()
            assert not errors,errors
            print(json.dumps({'engine':engine,'status':'PASS','checks':['slow Back then Retry retains target and Forward','slow Reload then Retry adds no history entry','lost Back and Reload control responses replay without duplicating history','a page still loading when the next address is typed stays in history','expiry during a failed Back reloads in place and keeps history','Back, Reload and Forward survive a forgotten lane']}))
            await browser.close()
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
