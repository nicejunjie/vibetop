"""What a page does to a <style> and to a throwaway frame, in a real browser."""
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
            await expect(inside.locator('#came')).to_contain_text('/came?start',timeout=10000)
            frame=next(f for f in page.frames if f!=page.main_frame and '/came' in f.url)
            sheets=await frame.evaluate("""()=>{
              const css='@font-face{font-family:Z;src:url(http://c.fonts.test/a.woff2)}',out={};
              const fill={textContent:s=>{s.textContent=css},innerHTML:s=>{s.innerHTML=css},innerText:s=>{s.innerText=css},
                append:s=>s.append(css),prepend:s=>s.prepend(css),replaceChildren:s=>s.replaceChildren(css),
                appendChild:s=>s.appendChild(document.createTextNode(css)),adjacentHTML:s=>s.insertAdjacentHTML('beforeend',css),
                adjacentText:s=>s.insertAdjacentText('beforeend',css),
                data:s=>{s.append('x');s.firstChild.data=css},nodeValue:s=>{s.append('x');s.firstChild.nodeValue=css},
                appendData:s=>{s.append('@font-face{font-family:Z;');s.firstChild.appendData('src:url(http://c.fonts.test/a.woff2)}')}};
              for(const name in fill){const s=document.createElement('style');fill[name](s);document.head.append(s);
                out[name]=s.sheet.cssRules[0].cssText.includes('url("http://c.fonts.test/')?'straight out':'proxied';s.remove();}
              const s=document.createElement('style');s.innerHTML=css;out.readBack=s.innerHTML===css;return out;}""")
            assert sheets.pop('readBack') is True,sheets
            assert set(sheets.values())=={'proxied'},sheets
            bare=await frame.evaluate("""async()=>{
              const doc=Object.getOwnPropertyDescriptor(window,'document').get,f=document.createElement('iframe');
              document.body.append(f);const w=f.contentWindow;
              const got=new Promise(done=>{w.addEventListener('message',e=>done(e.data+' '+e.origin));setTimeout(()=>done('nothing came'),3000)});
              __vt$to(w).postMessage('hi','http://a.source-one.test');
              return [doc.call(w)===f.contentDocument,f.contentDocument.defaultView===w,f.contentWindow===w,await got];}""")
            assert bare[:3]==[True,True,True] and bare[3].startswith('hi '),bare
            timing=await frame.evaluate("""()=>new Promise(done=>{
              const f=document.createElement('iframe');document.body.append(f);const clean=f.contentWindow.PerformanceObserverEntryList.prototype.getEntries;
              const type=Object.getOwnPropertyDescriptor(f.contentWindow.PerformanceEntry.prototype,'entryType').get;
              new PerformanceObserver(list=>{try{const e=list.getEntries()[0];done([clean.call(list).length,type.call(e),e.name,performance.getEntriesByName(e.name).length])}catch(e){done([String(e)])}}).observe({type:'navigation',buffered:true});
              setTimeout(()=>done(['nothing came']),3000)})""")
            assert timing==[1,'navigation','http://a.source-one.test/came?start',1],timing
            refused=await frame.evaluate("""async()=>{const out=[];for(const u of ['https://','//','https://[x']){
              const x=new XMLHttpRequest;try{x.open('GET',u);out.push('opened '+u)}catch(e){if(e.name!=='SyntaxError')out.push(e.name)}
              try{await fetch(u);out.push('fetched '+u)}catch(e){if(e.name!=='TypeError')out.push(e.name)}
              const a=document.createElement('a');a.href=u;if(a.href!==u)out.push(u+' reads '+a.href)}return out}""")
            assert refused==[],refused
            # A function's own variable called `location` holds the page's address and is then given something else.
            stayed=await frame.evaluate("""()=>new Promise(done=>{window.still=true;const s=document.createElement('script');
              s.textContent="window.counted=function(){var a,location=window.location;(a=document.createElement('a')).href='/elsewhere';location=a;return location.pathname}()";
              document.head.append(s);setTimeout(()=>done([window.counted,window.still,location.pathname!=='/elsewhere']),800)})""")
            assert stayed==['/elsewhere',True,True],stayed
            # A site's address that holds another one is the site's, not one of ours.
            nested='http://b.source-two.test/400x,sig=/https://main.example/cover.jpg'
            async with page.expect_request(lambda r:r.url.endswith('cover.jpg'),timeout=5000) as asked:
                held=await frame.evaluate("u=>{const i=new Image;i.src=u;return [i.src,i.getAttribute('src')]}",nested)
            assert held==[nested,nested],held
            assert (await asked.value).url.endswith('/'+nested) and '//bl-' in (await asked.value).url,(await asked.value).url
            waited=await frame.evaluate("""()=>['cors-allow','cors-deny'].map(path=>{const x=new XMLHttpRequest;
              try{x.open('GET','http://b.source-two.test/'+path,false);x.send();return x.status}catch(e){return e.name}})""")
            assert waited==[200,'NetworkError'],waited
            hopped=await frame.evaluate('''()=>new Promise(done=>{const x=new XMLHttpRequest;x.open('GET','http://b.source-two.test/cors-hop');
              x.onload=()=>done(x.status);x.onerror=()=>done('error');x.send()})''')
            assert hopped==200,hopped
            moved=await frame.evaluate("""async()=>{
              const at='http://b.source-two.test/pixel.png',box=document.createElement('div'),out=[];document.body.append(box);
              const html=()=>`<p><img src="${at}"/></p>`,xhtml=()=>`<div xmlns="http://www.w3.org/1999/xhtml">${html()}</div>`;
              const named=()=>{const a=document.createAttribute('src');a.value=at;return a},img=()=>document.createElement('img');
              const from={html:()=>new DOMParser().parseFromString(html(),'text/html').querySelector('img'),
                xhtml:()=>document.importNode(new DOMParser().parseFromString(xhtml(),'application/xhtml+xml').documentElement,true),
                xml:()=>new DOMParser().parseFromString(xhtml(),'text/xml').documentElement,
                template:()=>document.importNode(new DOMParser().parseFromString(xhtml().replace('<p>','<template>').replace('</p>','</template>'),'application/xhtml+xml').querySelector('template').content,true),
                unsafe:()=>Document.parseHTMLUnsafe?Document.parseHTMLUnsafe(html()).querySelector('img'):img(),
                attributeNode:()=>{const i=img();i.setAttributeNode(named());return i},namedItem:()=>{const i=img();i.attributes.setNamedItem(named());return i},
                request:()=>new Promise((done,no)=>{const x=new XMLHttpRequest;x.open('GET',URL.createObjectURL(new Blob([html()],{type:'text/html'})));
                  x.responseType='document';x.onload=()=>done(x.response.querySelector('img'));x.onerror=no;x.send()})};
              for(const name in from){if(name==='unsafe'&&!Document.parseHTMLUnsafe)continue;
                box.replaceChildren(await from[name]());const i=box.querySelector('img');
                if(!i.complete)await new Promise(done=>{i.onload=i.onerror=done});
                if(!i.naturalWidth)out.push(name+' straight out');if(i.getAttribute('src')!==at)out.push(name+' reads '+i.getAttribute('src'))}
              if(window.trustedTypes){const T=trustedTypes,clean=h=>{const d=document.createElement('template');d.innerHTML=String(h);return d.innerHTML};
                T.createPolicy('default',{createHTML:clean});box.innerHTML=T.createPolicy('page',{createHTML:h=>h}).createHTML(html());
                const i=box.querySelector('img');if(!i.complete)await new Promise(done=>{i.onload=i.onerror=done});if(!i.naturalWidth)out.push('trusted straight out')}
              box.remove();return out}""")
            assert moved==[],moved
            jar=await frame.evaluate("""()=>{document.cookie='first=1';const d=Object.getOwnPropertyDescriptor(Document.prototype,'cookie');
              Object.defineProperty(document,'cookie',{configurable:true,get:()=>d.get.call(document),set:v=>d.set.call(document,v)});
              document.cookie='second=2';return document.cookie}""")
            assert sorted(jar.split('; '))==['first=1','second=2'],jar
            # An address a page marks while it loads is one stop; a fragment the reader goes to is another.
            address=page.locator('#address')
            await inside.locator('#marked').click();await expect(address).to_have_value('http://a.source-one.test/came?marked#pc',timeout=10000)
            await asyncio.sleep(.6);await inside.locator('#below').click()
            await expect(address).to_have_value('http://a.source-one.test/came?marked#below')
            await page.locator('#back').click();await expect(address).to_have_value('http://a.source-one.test/came?marked#pc')
            await page.locator('#back').click();await expect(address).to_have_value('http://a.source-one.test/came?start',timeout=10000)
            await page.goto(config['parent']+'/app?url='+quote('http://www.vt-fixture-shop.com/came?shop',safe=''))
            await expect(inside.locator('#came')).to_contain_text('/came?shop',timeout=10000)
            shop=next(f for f in page.frames if f!=page.main_frame and '/came' in f.url)
            told=await shop.evaluate("""async()=>{
              const at='http://api.vt-fixture-shop.com/token?n=',out={},seen=()=>(document.cookie.match(/told[a-z_]*=[^;]*/g)||[]).join(' ');
              const tag=(src)=>new Promise((done,no)=>{const s=document.createElement('script');s.src=src;s.onload=done;s.onerror=no;document.head.append(s)});
              await tag(at+'1');out.script=window.tokenSeen;out.after=seen();
              out.fetch=await fetch(at+'2',{credentials:'include'}).then(seen);
              const ask=(n,how)=>new Promise((done,no)=>{const x=new XMLHttpRequest;x.onerror=no;how(x,done);x.open('GET',at+n);x.withCredentials=true;x.send()});
              out.xhr=await ask(3,(x,done)=>{x.onreadystatechange=()=>{if(x.readyState===4)done(seen())}});
              out.load=await ask(4,(x,done)=>{x.onload=()=>done(seen())});
              document.cookie='told=; Domain=vt-fixture-shop.com; Max-Age=0';out.removed=seen();
              return out}""")
            assert told=={'script':['told=1',True],'after':'told=1','fetch':'told=2','xhr':'told=3','load':'told=4','removed':''},told
            await page.goto(config['parent']+'/app?url='+quote('http://www.vt-fixture-shop.com/farewell',safe=''))
            await expect(inside.locator('#kept')).to_contain_text('start',timeout=10000)
            for turn in range(3):
                leaving=next(f for f in page.frames if f!=page.main_frame and '/farewell' in f.url)
                await leaving.evaluate("n=>{document.cookie='answered='+n+'; Max-Age=999';setTimeout(()=>location.reload(),50)}",turn)
                await expect(inside.locator('#kept')).to_contain_text('answered='+str(turn),timeout=10000)
            # A removal the page reads past, then a reload: gone at the site too. And one name in two scopes.
            leaving=next(f for f in page.frames if f!=page.main_frame and '/farewell' in f.url)
            before=await leaving.evaluate("()=>{document.cookie='start=; Max-Age=0; Path=/';document.cookie='start=; Max-Age=0';document.cookie='answered=; Max-Age=0';document.cookie='both=site; Domain=vt-fixture-shop.com; Path=/';document.cookie='both=; Path=/; Max-Age=0';const now=document.cookie;document.title='old';setTimeout(()=>location.reload(),300);return now}")
            assert 'both=site' in before and 'answered' not in before,before
            for _ in range(50):
                await asyncio.sleep(.1)
                try:
                    now=next(f for f in page.frames if f!=page.main_frame and '/farewell' in f.url)
                    if await now.evaluate("document.title!=='old'&&!!document.getElementById('kept')"):break
                except Exception:pass
            after=await now.evaluate('document.cookie')
            assert 'both=site' in after and 'answered' not in after,after
            await browser.close()
            print(json.dumps({'engine':engine,'status':'PASS','checks':['style text','throwaway frame','timing list','impossible addresses','an address within an address','a variable called location','synchronous request','redirected request','markup parsed aside','cookies from the API host','cookies past a farewell','removed cookies stay removed','cookie accessor','fragment while loading']}))
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:await asyncio.wait_for(proc.wait(),5)
            except asyncio.TimeoutError:proc.kill();await proc.wait()

asyncio.run(main())
