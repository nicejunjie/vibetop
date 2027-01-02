(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopCookie=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `document.cookie`, seen from inside a realm page on the native engine.
  //
  // WHAT THIS IS FOR
  //
  // The site's cookie jar lives on the server; the browser never sees the site's raw
  // `Set-Cookie` lines. What it gets instead is a *mirror*: one `__Host-…` cookie per
  // site cookie, the site's name, domain and path encoded inside the name
  // (`sync-cookie-policy.cjs`), because a realm host is shared real estate — Lite's own
  // session lives there too, and a bare `sid=…` written straight to the realm is a
  // cookie the site never set under a name the site already used. So a page's
  // `document.cookie` is not the browser's jar contents and cannot be: it has to be
  // decoded out of the mirror, synchronously, with no round trip and no `await`.
  //
  // THE MIRROR'S NAME, WHICH IS A CONTRACT
  //
  // `__Host-<type>|<session>|<name>|<domain>|<path>|<expires>|<lastAccessed>|<maxAge>|<flags>`
  // — nine `|`-separated fields after `__Host-`, the names URI-encoded (so a name can
  // never contain `|` or `=`), the times base-36, the flags the JSON
  // `{secure,sameSite,hostOnly}` hammerhead's patched sync format carries. That is the
  // format the door already filters (`sync-cookie-policy.cjs`) and the jar already
  // answers, so this shim reads and writes it rather than inventing one. The types:
  // `s` is the server's one-shot mirror copy, `w` a window copy of a folded server
  // cookie, `c`/`cw` a copy the page set, meant for the door to read off the outgoing
  // `Cookie` header. Values are stored percent-encoded for `%` and `;` — a raw `;`
  // would end the pair in any jar, and encoding `%` itself is what makes decoding
  // unambiguous.
  //
  // WHY THE PAGE-VISIBLE JAR IS IN MEMORY
  //
  // The physical jar is transport, not truth. It refuses a `;` inside a value, caps
  // how many cookies a site may carry (the eviction that `sync-cookie-policy.cjs`
  // exists to stop), drops writes outright in a cross-site iframe, and truncates what
  // it does not drop. So the shim keeps the page's cookies in a Map — that is what
  // makes a write survive a re-read in the same document — and treats the physical
  // jar as one-way traffic with three rules, each learned the expensive way by the
  // engine being replaced:
  //
  //   1. an `s` copy is *consumed*: folded into memory, deleted from the jar, and
  //      re-written as `w`. An unconsumed `s` copy would resurrect a value the page
  //      has since overwritten, and accumulate until the cap evicts the session.
  //   2. a `w` copy is folded when it is newer — that is how another tab's write
  //      reaches this document, with no storage event and no polling.
  //   3. copies of one cookie (same session, name, domain and path) are de-duplicated
  //      by `lastAccessed`, the older deleted: two copies answering for one name is
  //      how a tombstone and a re-write disagree.
  //
  // A delete is a memory delete plus a tombstone — the key with a past `expires` and
  // an empty value, kept so the next request's `Cookie` header can carry the removal to
  // the jar. The door takes it away once it has done so (`gateway.cjs`); nothing here does,
  // or a page that reads after deleting (every cookie library) would undo its own delete.
  //
  // A cookie is its name, domain and path together. A page may hold two of one name, and
  // removing the one of `www` leaves the one of the whole site (qualified.com's chat does so
  // on every start, and had no visitor left).
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // SameSite and Partitioned (a realm
  // is same-site by construction), `HttpOnly` (the server's filter, not the page's),
  // and live cross-window notification (a `w` copy lands on the next read, which is
  // what hammerhead does too). Workers get no `document` and are the caller's problem:
  // `patch` reports `document.cookie` as skipped rather than faking it.
  //
  // And one thing the *server* still owes this shim: the native path drops `Set-Cookie`
  // entirely (`native-request.cjs`), so no mirror arrives yet and the door does not yet
  // read the tab's `Cookie` header. The page semantics below hold either way — that is
  // the point of keeping the visible jar in memory.

  const MIRROR=/^__Host-([scw]+)\|/;
  const FIELDS=9;
  const CLEAR='=;path=/;Secure;expires=Thu, 01 Jan 1970 00:00:01 GMT';
  const LIVE=';path=/;Secure';
  const TOMBSTONE='=;path=/;Secure;max-age=3600';   // with its `=`: a browser refuses `__Host-` without one

  function domainMatches(site,domain) {
    const d=String(domain||'').replace(/^\.+/,'').toLowerCase();
    return !!d&&(site===d||site.endsWith('.'+d));
  }
  function encodeMirrorValue(value){return String(value).replace(/%/g,'%25').replace(/;/g,'%3B');}
  function decodeMirrorValue(value){return String(value).replace(/%3B/g,';').replace(/%25/g,'%');}
  function enc(value){return encodeURIComponent(String(value));}
  function dec(value){try{return decodeURIComponent(value);}catch{return null;}}
  // `b36('')` for "no expiry" is the mirror's own spelling of a session cookie, so
  // null, undefined and Infinity all mean it — and 0 means 0, not "absent".
  function b36(value){
    if(value===null||value===undefined||value==='Infinity'||!Number.isFinite(Number(value)))return '';
    return Number(value).toString(36);
  }
  function unb36(value){if(value===undefined||value===null||value==='')return null;const n=parseInt(value,36);return Number.isNaN(n)?null:n;}
  function trim(value){return String(value).trim();}
  const identity=cookie=>cookie.name+'|'+cookie.domain+'|'+cookie.path;
  const isTombstone=entry=>entry.type==='cw'&&entry.value==='';
  function pathMatches(path,at){return !at||at===path||at.startsWith(path)&&(path.endsWith('/')||at.charAt(path.length)==='/');}

  /**
   * `createCookieShim({realm, document, sessionId, now})`
   *
   * - `realm`     — the realm from `realm.js`; its `location.hostname` is the site's,
   *                 which is what `Domain=` is validated against and what an unwritten
   *                 domain defaults to (host-only, exactly as a browser does).
   * - `document`  — the real document, whose native `cookie` accessor is read before
   *                 this shim shadows it.
   * - `sessionId` — the mirror's second field; copies from another session (a stale
   *                 realm from before a re-login) stay invisible. Without it any
   *                 session's copy is accepted.
   * - `thirdParty` — this document is embedded in another site, where a browser keeps only
   *                 `SameSite=None; Secure` cookies.
   * - `registrable` — the widest domain this site may claim ('' = its own host only). Pages look
   *                 for it by trying `net`, then `gandi.net`, and file every later cookie there.
   * - `now`       — the clock, injectable so expiry is testable without waiting.
   */
  function createCookieShim({realm,document,sessionId=null,now=Date.now,thirdParty=false,registrable}={}) {
    let host='';
    try{host=new URL(realm.site||realm.location.href).hostname.toLowerCase();}catch{/* said below */}
    if(!host)throw new Error('the cookie shim needs a realm');
    if(!document)throw new Error('the cookie shim needs a document');
    // The native pair, read off the prototype chain before `patch` shadows it — the
    // rule `dom-urls.js` follows: stand on what the browser has, and where the browser
    // has nothing, say so rather than defining an accessor over thin air.
    let native=null,home=document;
    for(let target=document;target&&!native;target=Object.getPrototypeOf(target)) {
      const found=Object.getOwnPropertyDescriptor(target,'cookie');
      if(found&&typeof found.get==='function'&&typeof found.set==='function'){native=found;home=target;}
    }
    if(!native)throw new Error('the cookie shim needs a document with a cookie accessor');
    const nativeGet=()=>native.get.call(document);
    const nativeSet=value=>{native.set.call(document,value);};

    // The page's own path now ('' where it has none, a blank frame). A cookie written without one
    // belongs to the page's folder.
    function pagePath() {
      for(const from of [()=>realm.location.pathname,()=>new URL(realm.site).pathname])
        try{const path=String(from());if(path.charAt(0)==='/')return path;}catch{/* try the next */}
      return '';
    }
    const folder=path=>path.slice(0,Math.max(1,path.lastIndexOf('/')))||'/';

    // What the page wrote, in the site's terms: the pair first, then the attributes a
    // browser accepts. A `Domain` the site cannot claim discards the whole write;
    // `Max-Age` outranks `Expires`, and an unparseable `Expires` leaves a session
    // cookie, both as RFC 6265 says. A `;`-segment only ends the value when its name
    // is an attribute's — a real browser truncates at the first `;` either way, and
    // this is the one place the shim is deliberately more forgiving, because a value
    // holding a `;` has to survive the write to be worth mirroring.
    const ATTRIBUTES=['domain','path','expires','max-age','secure','httponly','samesite','partitioned'];
    function parseWrite(line) {
      const parts=String(line).split(';');
      const pair=trim(parts.shift());
      const at=pair.indexOf('=');
      const name=at<0?pair:trim(pair.slice(0,at));
      if(!name)return null;
      const cookie={name,value:at<0?'':trim(pair.slice(at+1)),domain:host,hostOnly:true,path:folder(pagePath()),
        expires:Infinity,maxAge:null,lastAccessed:now(),secure:false,sameSite:''};
      for(const raw of parts) {
        const attr=trim(raw);if(!attr)continue;
        const eq=attr.indexOf('=');
        const key=(eq<0?attr:attr.slice(0,eq)).trim().toLowerCase();
        if(ATTRIBUTES.indexOf(key)<0){cookie.value+=';'+attr;continue;}
        const value=eq<0?'':attr.slice(eq+1).trim();
        if(key==='domain') {
          const claimed=value.replace(/^\.+/,'').toLowerCase();
          if(!claimed)continue;   // as a browser does: `domain=` says nothing
          if(!domainMatches(host,claimed))return null;
          const wide=registrable===undefined?!claimed.includes('.'):!registrable||!domainMatches(claimed,registrable);
          if(wide) {if(claimed!==host)return null;continue;}
          cookie.domain=claimed;cookie.hostOnly=false;
        }
        else if(key==='path') {if(value.charAt(0)==='/')cookie.path=value;}
        else if(key==='max-age') {const secs=Number(value);if(Number.isFinite(secs))cookie.maxAge=secs;}
        else if(key==='expires') {const stamp=Date.parse(value);if(!Number.isNaN(stamp))cookie.expires=stamp;}
        else if(key==='secure')cookie.secure=true;
        else if(key==='samesite')cookie.sameSite=value.toLowerCase();
      }
      if(cookie.maxAge!==null)cookie.expires=now()+cookie.maxAge*1000;
      return cookie;
    }

    // The moment a cookie stops being visible: `Max-Age` counts from when it was
    // written (or last touched), `Expires` is absolute, and neither exists forever.
    function expiryOf(cookie) {
      if(cookie.maxAge!==null&&cookie.maxAge!==undefined)
        return (cookie.lastAccessed===undefined?now():cookie.lastAccessed)+cookie.maxAge*1000;
      return cookie.expires;
    }
    function expired(cookie,stamp){const at=expiryOf(cookie);return Number.isFinite(at)&&at<=stamp;}

    // One pair of the physical jar, or null when it is not a mirror cookie at all —
    // Lite's own session, a probe leftover, an unknown sync type. Those are nobody's
    // site cookies and never reach a page.
    function parseJar(pair) {
      const text=trim(pair);if(!text)return null;
      const at=text.indexOf('=');if(at<0)return null;
      const key=text.slice(0,at),value=text.slice(at+1);
      const typed=MIRROR.exec(key);
      if(!typed)return null;
      const fields=key.slice(7).split('|');
      if(fields.length!==FIELDS)return null;
      const name=dec(fields[2]),domain=dec(fields[3]),path=dec(fields[4]);
      if(!name||domain===null||path===null)return null;
      const expires=unb36(fields[5]);
      return {type:typed[1],sid:fields[1],name,domain:domain.toLowerCase(),path,
        expires:expires===null?Infinity:expires,lastAccessed:unb36(fields[6])||0,maxAge:unb36(fields[7]),
        flags:fields[8],value:decodeMirrorValue(value),syncKey:key};
    }

    // The mirror copies on this realm that belong to this site and session. The door
    // applies the same two filters before sending a mirror (`sync-cookie-policy.cjs`);
    // re-applying them here costs nothing and keeps a stale realm from answering.
    function jarEntries() {
      const out=[];
      for(const pair of String(nativeGet()).split(';')) {
        const entry=parseJar(pair);
        if(!entry)continue;
        if(sessionId&&entry.sid!==sessionId)continue;
        if(!domainMatches(host,entry.domain))continue;
        out.push(entry);
      }
      return out;
    }

    // The mirror name for a cookie. `flags` is carried through verbatim when a copy is
    // re-written (an `s` copy re-spelled as `w` keeps the server's own flags), and
    // built in hammerhead's exact field order otherwise, so the same write always
    // produces the same name.
    function keyFor(name,options={}) {
      const cookie=Object.assign({domain:host,hostOnly:true,path:'/',expires:Infinity,maxAge:null,
        lastAccessed:now(),secure:false,sameSite:'',flags:undefined},options);
      const flags=cookie.flags!==undefined?cookie.flags
        :enc(JSON.stringify({secure:!!cookie.secure,sameSite:cookie.sameSite||'',hostOnly:!!cookie.hostOnly}));
      const sid=options.sid!==undefined?options.sid:(sessionId||'');
      return '__Host-'+(options.type||'cw')+'|'+sid+'|'+enc(name)+'|'+enc(cookie.domain)+'|'+enc(cookie.path)+
        '|'+b36(cookie.expires)+'|'+b36(cookie.lastAccessed)+'|'+b36(cookie.maxAge)+'|'+flags;
    }

    function expire(entry){nativeSet(entry.syncKey+CLEAR);}
    function memoryOf(entry,syncKey) {
      return {name:entry.name,value:entry.value,domain:entry.domain,path:entry.path,
        expires:entry.expires,maxAge:entry.maxAge,lastAccessed:entry.lastAccessed,flags:entry.flags,syncKey};
    }

    const memory=new Map();
    let beforeRead=null;   // answers that have arrived and were not looked at yet (`fetch-shim.js`)
    let lastRaw=null;
    // `ss` copies are for the page that is starting. They arrive with its document, while the page before
    // it still runs its farewells: one that read `document.cookie` there took them, and the new page began
    // without its site's cookies (ups.com's banner came back after every answer).
    let started=false;

    // Fold the physical jar into the page's view. The raw string is remembered because
    // a page may poll `document.cookie` in a loop, and re-walking forty mirror copies
    // on every poll is the freeze the old engine needed a patch for.
    function sync() {
      const raw=nativeGet();
      if(raw===lastRaw)return;
      lastRaw=raw;
      // One copy per cookie (session, name, domain, path): the newest survives, the
      // rest are deleted. This is what keeps a tombstone from outliving the cookie it
      // tombstones and a re-write from answering twice.
      const survivors=new Map();
      const first=!started;started=true;
      for(const entry of jarEntries()) {
        if(entry.type==='ss'&&!first)continue;
        const id=entry.sid+'|'+identity(entry);
        const held=survivors.get(id);
        // A write takes the site's news in first, so news beside a write came after it, whatever the
        // two clocks say.
        const news=Number(entry.type==='s')-Number(held?.type==='s');
        if(!held||news>0||!news&&entry.lastAccessed>=held.lastAccessed){if(held)expire(held);survivors.set(id,entry);}
        else expire(entry);
      }
      let dirty=false;
      for(const entry of survivors.values()) {
        const id=identity(entry),held=memory.get(id);
        if(expired(entry,now())) {
          // A removal stays for the door to read, this tab's or another's.
          if(!isTombstone(entry)){expire(entry);dirty=true;}
          // A stale duplicate must not delete a fresher write.
          if(held&&(entry.type==='s'||held.lastAccessed<=entry.lastAccessed))memory.delete(id);
          continue;
        }
        if(entry.type.indexOf('s')>=0) {
          // Consume the one-shot mirror: fold it, retire the `s` copy, keep a window
          // copy so the value stays on the realm for the transport and for other tabs.
          expire(entry);
          const windowKey=keyFor(entry.name,{type:'w',sid:entry.sid,domain:entry.domain,path:entry.path,
            expires:entry.expires,maxAge:entry.maxAge,lastAccessed:entry.lastAccessed,flags:entry.flags});
          memory.set(id,memoryOf(entry,windowKey));
          if(entry.type==='ss'){dirty=true;continue;}   // for this page alone
          nativeSet(windowKey+'='+encodeMirrorValue(entry.value)+LIVE+';max-age=600');
          dirty=true;
        }
        else if(entry.type==='w') {
          // Another tab's write arrives this way; a newer local value outranks it.
          if(!held||held.lastAccessed<=entry.lastAccessed)memory.set(id,memoryOf(entry,entry.syncKey));
        }
        else if(!held)memory.set(id,memoryOf(entry,entry.syncKey));
      }
      if(dirty)lastRaw=null;
    }

    // Copies the door hands this page with an answer from another address of its site (`native-cookie.cjs`'s
    // `cookiesForAsker`). They go into the page's view alone: a reload is given the whole jar anyway.
    function take(copies) {
      for(const pair of [].concat(copies||[])) {
        const entry=parseJar(pair);
        if(!entry||sessionId&&entry.sid!==sessionId||!domainMatches(host,entry.domain))continue;
        const id=identity(entry),held=memory.get(id);
        if(held&&held.lastAccessed>entry.lastAccessed)continue;
        if(expired(entry,now()))memory.delete(id);
        else memory.set(id,memoryOf(entry,entry.syncKey));
      }
    }

    function read() {
      if(beforeRead)beforeRead();
      sync();
      const stamp=now(),at=pagePath(),visible=[];
      for(const cookie of memory.values())if(!expired(cookie,stamp)&&pathMatches(cookie.path,at))visible.push(cookie);
      // The narrower path first, as a browser has it: most readers take the first of a name.
      return visible.sort((a,b)=>b.path.length-a.path.length).map(cookie=>cookie.name+'='+cookie.value).join('; ');
    }

    // What a browser does not store, and the door (`gateway.cjs`'s `nativeCookie`) never folds into
    // the jar: kept here, the page would read back a cookie its site is never sent.
    function refused(cookie) {
      if(cookie.secure&&realm.location.protocol==='http:')return true;
      if(cookie.sameSite==='none'&&!cookie.secure)return true;
      return thirdParty&&cookie.sameSite!=='none';
    }

    function write(line) {
      sync();
      const cookie=parseWrite(line);
      if(!cookie||refused(cookie))return;
      const stamp=cookie.lastAccessed,id=identity(cookie);
      if(expired(cookie,stamp)) {
        const copies=jarEntries().filter(entry=>identity(entry)===id);
        // Nothing there to remove: consent tools name every cookie they know on every domain, and a
        // hundred such tombstones would crowd out the real cookies. One of another path may exist unseen.
        if(!memory.delete(id)&&!copies.length&&pathMatches(cookie.path,pagePath()))return;
        // Its copies go from the jar and a tombstone takes their place for the transport's
        // benefit, dated 1970 so that no clock calls it alive. The tombstone's key carries the
        // write's own domain scope, because that is how the door folds the removal:
        // `gateway.cjs`'s `nativeCookie` sends `Domain=` only for a copy whose flags say it is
        // not host-only, and tough-cookie removes the cookie the key names. Say *host-only*
        // about a `Domain=wikipedia.org` delete and the jar loses a copy it never had while the
        // real one stays — and since a document is now refilled from the jar (`gateway.cjs`'s
        // mirror), the next load would hand the deleted cookie straight back.
        for(const entry of copies)expire(entry);
        nativeSet(keyFor(cookie.name,{domain:cookie.domain,hostOnly:cookie.hostOnly,path:cookie.path,expires:0,
          maxAge:null,lastAccessed:stamp,secure:cookie.secure,sameSite:cookie.sameSite})+TOMBSTONE);
        lastRaw=null;
        return;
      }
      const key=keyFor(cookie.name,{domain:cookie.domain,hostOnly:cookie.hostOnly,path:cookie.path,
        expires:cookie.expires,maxAge:cookie.maxAge,lastAccessed:stamp,secure:cookie.secure,sameSite:cookie.sameSite});
      memory.set(id,Object.assign(cookie,{syncKey:key}));
      for(const entry of jarEntries())if(identity(entry)===id&&entry.syncKey!==key)expire(entry);
      // The jar copy is bounded transport (`sync-cookie-policy.cjs` counts exactly
      // these); the key's own fields carry the cookie's real expiry.
      const secs=Math.max(1,Math.min(3600,Math.ceil((expiryOf(cookie)-stamp)/1000)));
      nativeSet(key+'='+encodeMirrorValue(cookie.value)+LIVE+';max-age='+secs);
      lastRaw=null;
    }

    function remove(name,options={}) {
      const parts=[name+'='];
      if(options.path)parts.push('Path='+options.path);
      if(options.domain)parts.push('Domain='+options.domain);
      parts.push(options.expires!==undefined?'Expires='+options.expires:'Max-Age=0');
      return write(parts.join('; '));
    }

    function patch(globals) {
      if(!globals||globals.document!==document)return{patched:[],skipped:['document.cookie']};
      // Where the browser keeps it (`Document.prototype`), not on the document: a consent tool takes
      // the accessor from there and puts its own on top (weebly.com), and what it took must be this one.
      Object.defineProperty(home,'cookie',{
        configurable:native.configurable!==false,enumerable:native.enumerable!==false,
        get(){return this===document?read():native.get.call(this);},
        set(value){if(this===document)write(String(value));else native.set.call(this,value);},
      });
      // Take the copies in now. Left for the first read they stay for ten minutes on a page that never
      // reads, and Chrome allows all of Lite's sites together 180 cookies.
      try{sync();}catch{/* a document with no cookies says so again on the first read */}
      return{patched:['document.cookie'],skipped:[]};
    }

    const shim={read,write,remove,sync,take,onRead(look){beforeRead=look;},patch,keyFor,readJar:nativeGet};
    Object.defineProperty(shim,'cookie',{enumerable:true,get:read,set:value=>write(String(value))});
    return shim;
  }

  return {createCookieShim,domainMatches,encodeMirrorValue,decodeMirrorValue};
});
