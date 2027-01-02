"""Frames without an address of their own (srcdoc, about:blank, blob:, sandboxed): what each one sees
through Browser Lite must be what it sees in a browser with no proxy in it."""
import asyncio
import json
import os
from pathlib import Path
import sys
from engines import CHROMIUM, SANDBOX, WEBKIT
from playwright.async_api import async_playwright

FRAMES = ['served', 'served-sandboxed', 'sandboxed', 'property', 'attribute', 'property-sandboxed', 'markup',
          'written', 'appended', 'blob', 'inner', 'touched', 'moved', 'clicked', 'posted', 'moved-away', 'clicked-away', 'posted-away',
          'redirected', 'linked', 'filled', 'blob-markup', 'blob-replaced', 'sandboxed-inner',
          'frameset', 'frameset-away', 'object', 'object-away', 'embed', 'object-set']
# Lite shows the page in a `blob:` as `srcdoc`, whose address and base are the page's around it.
BLOB = {'name', 'self', 'parentHref', 'pingFrom', 'sender', 'missing'}
# A consent script's search, run in an empty frame: up from the page until its `top` (theverge.com never got there).
CLIMB = '''()=>{
    const f=document.createElement('iframe');document.body.appendChild(f);const s=f.contentDocument.createElement('script');
    s.textContent='const page=parent,key="parent";let at=page,steps=0;while(steps++<20){if(!page.top||page.top===at)break;at=at.parent}'+
        'page.climbed=[steps,top===page.top,page.parent===page,page[key]===page,parent===page,self.parent===page].join()';
    f.contentDocument.body.appendChild(s);f.remove();return window.climbed}'''
READ = '()=>({reports:window.reports,senders:window.senders,markup:window.markupRead})'


async def collect(frame):
    for _ in range(60):
        found = await frame.evaluate(READ)
        if all(name in found['reports'] for name in FRAMES):
            break
        await asyncio.sleep(.2)
    return {name: dict(found['reports'].get(name) or {'missing': True}, sender=found['senders'].get(name)) for name in FRAMES}


async def main():
    engine = sys.argv[1]
    proc = await asyncio.create_subprocess_exec('node', str(Path(__file__).with_name('gateway-fixture.cjs')), stdout=asyncio.subprocess.PIPE,
                                                env={**os.environ, 'VT_REALM_TEST': '1', 'VT_NATIVE_WORKERS': '1'})
    try:
        config = json.loads(await asyncio.wait_for(proc.stdout.readline(), 15))
        async with async_playwright() as p:
            options = {'headless': True, 'proxy': {'server': config['browserProxy']}}
            options.update({'executable_path': CHROMIUM, 'chromium_sandbox': SANDBOX} if engine == 'chromium' else {'executable_path': WEBKIT})
            browser = await getattr(p, engine).launch(**options)
            context = await browser.new_context(ignore_https_errors=True)
            await context.add_cookies([config['cookie']])
            plain = await context.new_page()
            await plain.goto('http://a.source-one.test/frames')
            expected = await collect(plain)
            pictures = await plain.evaluate('()=>window.pictures')
            climbed = await plain.evaluate(CLIMB)
            assert climbed == '1,true,true,true,true,true', climbed
            page = await context.new_page()
            page.on('pageerror', lambda e: print('PAGE ERROR', str(e)[-200:], flush=True))
            page.on('response', lambda r: print('HTTP', r.status, r.url[:200], flush=True) if r.status >= 400 else None)
            await page.goto(config['parent'])
            stage = await (await page.wait_for_selector('#browser')).content_frame()
            await page.frame_locator('#browser').locator('h1').wait_for(timeout=15000)
            # The link and not `location`, which from out here is the browser's own.
            await stage.evaluate("()=>{const a=document.createElement('a');a.href='/frames';document.body.appendChild(a);a.click()}")
            await stage.wait_for_function("()=>document.title==='Frames'", timeout=15000)
            seen = await collect(stage)
            shown = await stage.evaluate('()=>window.pictures')
            assert await stage.evaluate(CLIMB) == climbed, await stage.evaluate(CLIMB)
            clean_markup = (await stage.evaluate(READ))['markup']
            # A blank window whose runtime is taken back is the browser's own again, whatever a shim patches.
            # (Playwright's WebKit gives every window a GestureEvent of its own, so the untouched one is asked too.)
            leftovers = '''()=>{
                const f=document.createElement('iframe');document.body.appendChild(f);const w=window.vibetopUnwrapWindow?vibetopUnwrapWindow(f.contentWindow):f.contentWindow;
                if(window.vibetopFrameRuntime){if(!w.__vtClient)return['no runtime'];vibetopFrameRuntime.reset(w)}
                const left=[];
                const ours=v=>typeof v==='function'&&!/\\[native code\\]/.test(Function.prototype.toString.call(v));
                const look=(name,target)=>{for(const [key,d] of Object.entries(Object.getOwnPropertyDescriptors(target)))if(ours(d.value)||ours(d.get)||ours(d.set))left.push(name+'.'+key+' '+String(d.value||d.get||d.set).slice(0,160))};
                look('window',w);look('document',w.document);
                for(const key of Object.getOwnPropertyNames(w)){let v;try{v=w[key]}catch{}if(typeof v==='function'&&v.prototype)look(key,v.prototype)}
                return left}'''
            native = await plain.evaluate(leftovers)
            left = [name for name in await stage.evaluate(leftovers) if name not in native]
            await browser.close()
        wrong = [f'{name}.{key}: {seen[name].get(key)!r}, the browser says {value!r}'
                 for name in FRAMES for key, value in expected[name].items() if seen[name].get(key) != value and (not name.startswith('blob') or name == 'blob-replaced' or key in BLOB)]
        wrong += [f'picture {name}: {shown.get(name)}, the browser says {pictures.get(name)}' for name in {**pictures, **shown} if shown.get(name) != pictures.get(name)]
        if not clean_markup:
            wrong.append('innerHTML shows the page what Lite added to a blob: frame')
        if os.environ.get('VT_SHOW'):
            print(json.dumps(pictures, indent=1))
            print(json.dumps(expected, indent=1))
        assert not any('missing' in expected[name] for name in FRAMES), {n: expected[n] for n in FRAMES if 'missing' in expected[n]}
        assert not left, left
        assert not wrong, '\n' + '\n'.join(wrong)
        print('PASS', engine, len(FRAMES), 'kinds of frame')
    finally:
        proc.terminate()
        await proc.wait()

asyncio.run(main())
