(function () {
  'use strict';
  const config = window.__vtBrowserConfig;
  // The browser's Cookie Store writes real cookies onto the realm host (40+ on
  // weather.com) that never reach the site's jar: replace it with one over
  // document.cookie (cookie-store-page.js). An http: site has none.
  try { delete Window.prototype.cookieStore; } catch {}
  try { delete window.cookieStore; } catch {}
  const createCookieStore = window.vibetopCreateCookieStore;
  delete window.vibetopCreateCookieStore;
  if (window.CookieStore && /^https:/.test(config.documentOrigin)) try {
    const store = createCookieStore({document, EventTarget: window.EventTarget, Event: window.Event, prototype: window.CookieStore.prototype});
    Object.defineProperty(window, 'cookieStore', {configurable: true, enumerable: true, get: () => store});
  } catch {}
  delete window.__vtBrowserConfig;
  if(config.navigation?.referrer && window.__vtClient?.referrer)window.__vtClient.referrer.arrived=config.navigation.referrer;
  if(config.messageParent && window.__vtClient?.referrer)window.__vtClient.referrer.embedder=config.messageParent;
  // The engine seam (docs/plans/browser-lite-engine.md, "Decoupling the page code"):
  // the hammerhead path aliases it to the engine object (extra-url-attrs.js, the file
  // just before this one in the bridge bundle), the native client bundle defines its
  // own (engine/client/engine-api.js). The surface is exactly what this file reads —
  // pinned against both engines by engine-seam.test.cjs.
  const engine = window.__vtEngine;
  const native = engine.nativeMethods;
  // Where the shim hands a stand-in instead of a raw window (WebKit — see message-shim.js),
  // every identity check below compares against the real window behind it.
  const unwrapWindow = window.vibetopUnwrapWindow || (w => w);
  const origins = config.origins;
  const physicalOrigin = window.location.origin;
  const messageOrigins = new Map();
  // The browser's native MessageEvent.origin is the authority. A sender can
  // forge every field in Hammerhead's message envelope, including originUrl.
  window.vibetopMessageOrigin = function (physical) {
    if (messageOrigins.has(physical)) return messageOrigins.get(physical);
    let origin = physical;
    try {
      const xhr = new native.XMLHttpRequest();
      native.xhrOpen.call(xhr,'GET',physicalOrigin+'/__vt/origin?physical='+encodeURIComponent(physical),false);
      native.xhrSend.call(xhr);
      if (xhr.status !== 200) return physical;
      origin = JSON.parse(xhr.responseText).origin || physical;
    } catch {return physical;}
    messageOrigins.set(physical,origin);
    return origin;
  };
  // A synchronous lookup per new sender froze the page: see message-gate.js.
  for (const known of [config.self && config.selfOrigin && {physical: physicalOrigin, original: config.selfOrigin}, config.messageParent])
    if (known && known.physical && known.original) messageOrigins.set(known.physical, known.original);
  const holdMessage = window.vibetopCreateMessageGate({
    origins: messageOrigins,
    lookUp(physical, done) {
      const xhr = new native.XMLHttpRequest();
      native.xhrOpen.call(xhr, 'GET', physicalOrigin + '/__vt/origin?physical=' + encodeURIComponent(physical), true);
      native.addEventListener.call(xhr, 'loadend', () => {
        let origin;
        try { if (xhr.status === 200) origin = JSON.parse(xhr.responseText).origin || physical; } catch {}
        done(origin);
      });
      native.xhrSend.call(xhr);
    },
    deliver: ({event, listener, sandbox}) => sandbox._onWindowMessage(event, listener),
    report: error => native.setTimeout.call(window, () => { throw error; }),
  });
  delete window.vibetopCreateMessageGate;
  window.vibetopMessageGate = function (event, listener, sandbox) {
    let physical;
    try { physical = native.messageEventOriginGetter.call(event); } catch { return false; }
    return holdMessage(physical, {event, listener, sandbox});
  };
  // A site's silence must remain silence: never probe a recipient or disclose
  // its current origin through a bridge-generated reply. Normal incoming
  // application messages already disclose their native source/origin.
  const knownWindows=new WeakMap(), messageTargets=new Map();
  const resolveMessageTarget=window.vibetopMessageTarget;
  delete window.vibetopMessageTarget;
  // Senders the page may answer, or whose event.origin it may read outside the
  // message gate (onmessage, ports): look their origin up in the background
  // now, so the synchronous lookup later finds it cached. One took 10 s on a
  // busy Yahoo Finance load.
  const prefetchingOrigins=new Set();
  function prefetchOrigin(physical) {
    if(!physical || messageOrigins.has(physical) || prefetchingOrigins.has(physical) || prefetchingOrigins.size>=32)return;
    prefetchingOrigins.add(physical);
    try {
      const xhr=new native.XMLHttpRequest();
      native.xhrOpen.call(xhr,'GET',physicalOrigin+'/__vt/origin?physical='+encodeURIComponent(physical),true);
      native.addEventListener.call(xhr,'loadend',()=>{
        prefetchingOrigins.delete(physical);
        try{if(xhr.status===200 && !messageOrigins.has(physical))messageOrigins.set(physical,JSON.parse(xhr.responseText).origin||physical);}catch{}
      });
      native.xhrSend.call(xhr);
    } catch {prefetchingOrigins.delete(physical);}
  }
  native.addEventListener.call(window,'message',function(event){
    const origin=native.messageEventOriginGetter.call(event);
    if(event.source && origin!=='null')knownWindows.set(event.source,origin);
    if(origin && origin!=='null')prefetchOrigin(origin);
  },true);
  function isChild(owner,target) {
    const own=(window.vibetopUnwrapWindow||(w=>w))(owner);   // a stand-in's frames are stand-ins, never `target`
    try {for(let i=0;i<own.frames.length;i++)if(own.frames[i]===target)return true;}catch{}
    return false;
  }
  function messageTarget(origin,relation) {
    const key=relation+':'+origin;
    if(messageTargets.has(key))return messageTargets.get(key);
    const xhr=new native.XMLHttpRequest();
    const query='?origin='+encodeURIComponent(origin)+'&relation='+relation
      +(relation==='sibling'?'&parent='+encodeURIComponent(config.messageParent.physical):'');
    native.xhrOpen.call(xhr,'GET',physicalOrigin+'/__vt/message-target'+query,false);
    native.xhrSend.call(xhr);
    if(xhr.status!==200)throw new Error('Message destination unavailable');
    const physical=JSON.parse(xhr.responseText).physical;
    rememberTarget(key,physical);return physical;
  }
  function rememberTarget(key,physical) {
    if(messageTargets.size>=256)messageTargets.delete(messageTargets.keys().next().value);
    messageTargets.set(key,physical);
  }
  // The lookup above blocks the page: from far away, or behind a busy page's
  // requests, one took 10 s on Yahoo Finance. When this document creates an
  // iframe, look up its message target in the background, so it is usually
  // known before the page first posts to the frame.
  const prefetchingTargets=new Set();
  function prefetchChildTarget(origin){prefetchTarget('child',origin);}
  function prefetchTarget(relation,origin) {
    const key=relation+':'+origin;
    if(!config.realmMode || messageTargets.has(key) || prefetchingTargets.has(key) || prefetchingTargets.size>=32)return;
    prefetchingTargets.add(key);
    try {
      const xhr=new native.XMLHttpRequest();
      native.xhrOpen.call(xhr,'GET',physicalOrigin+'/__vt/message-target?origin='+encodeURIComponent(origin)+'&relation='+relation,true);
      native.addEventListener.call(xhr,'loadend',()=>{
        prefetchingTargets.delete(key);
        try{if(xhr.status===200 && !messageTargets.has(key))rememberTarget(key,JSON.parse(xhr.responseText).physical);}catch{}
      });
      native.xhrSend.call(xhr);
    } catch {prefetchingTargets.delete(key);}
  }
  window.vibetopPostMessage=function(target,args,targetOrigin,send) {
    // The browser takes "where" in two shapes: the legacy `(message, origin, transfer)` and the
    // newer `(message, {targetOrigin, transfer})`. A second argument the DOMString overload will
    // not take — `null` or an object — is the dictionary, and both shapes default the origin to
    // `*`. Left as written, the options shape arrived as an object where an origin was expected:
    // `new URL(options)` read `[object Object]` as a path, which happens to yield the document's
    // own origin, and the transfer list was read from `args[2]`, which that shape never fills —
    // a page transferring a `MessageChannel` port got its message back with `event.ports` empty
    // (the realm fixture's MessageChannel check, 2026-12-30). A missing origin was worse than a
    // wrong one: `new URL(undefined)` read the string `"undefined"` as a path, so a one-argument
    // post — which means `*` — was routed to the document's own origin and dropped in transit.
    let transfer=args[2];
    if(targetOrigin===null||typeof targetOrigin==='object') {   // `typeof null` is 'object', and null is an empty dictionary
      const options=targetOrigin||{};
      // `''+` rather than `String()`: a Symbol must throw here as the browser's DOMString
      // conversion throws, and `String(symbol)` is the one conversion that does not.
      targetOrigin=options.targetOrigin===undefined?'*':''+options.targetOrigin;
      transfer=options.transfer;
    } else if(targetOrigin===undefined)targetOrigin='*';
    let samePhysical=false;
    // Resolved here rather than borrowed from the bridge's top: this function is sliced whole
    // by `bridge-hooks.test.cjs` and evaluated with only the names that test passes.
    const unwrap = window.vibetopUnwrapWindow || (w => w);
    // The recipient is the real window, whatever it was handed as. On WebKit the shim hands a
    // page a stand-in for another window, so `parent`/`event.source` reach here as that proxy;
    // every check below (the `knownWindows`/`popups`/`isChild` identity lookups) and the native
    // send at the end want the window itself, and `native.postMessage.call(standIn, …)` is a
    // `Window` brand check WebKit refuses. A real window unwraps to itself, so this is a no-op
    // everywhere the stand-in is not in play.
    target=unwrap(target);
    try {
      const physical=target.location.origin;
      samePhysical=physical===physicalOrigin || (physical==='null' && /^about:(?:blank|srcdoc)/.test(target.location.href) && !!target.document);
    }catch{}
    const destination=resolveMessageTarget({expected:targetOrigin,documentOrigin:config.documentOrigin,physicalOrigin,samePhysical,
      known:()=>{const physical=knownWindows.get(target);return physical?{physical,original:window.vibetopMessageOrigin(physical)}:null;},
      parent:()=>{const p=window.parent;return target===p||target===unwrap(p)?config.messageParent:null;},
      child:config.realmMode && isChild(window,target)?origin=>messageTarget(origin,'child'):null,
      sibling:config.realmMode && config.messageParent && target!==window && isChild(window.parent,target)?origin=>messageTarget(origin,'sibling'):null,
      // A popup this document opened, or the window that opened it: a main
      // document of that origin (see start(): popups).
      top:config.realmMode && (popups.has(target) || ((target===window.opener||target===unwrap(window.opener)) && target!==window))?origin=>messageTarget(origin,'top'):null});
    // Where the message is going, written into the message itself. On the old engine this always
    // lands on an envelope: it wraps every message in `{message, originUrl, targetUrl, type}`
    // before this runs, and its receiving half refuses a message whose `targetUrl` does not match,
    // so the field it rewrites is its own. The native engine sends the page's message as written,
    // so what is being stamped here is the page's value — and a page sends a *string* as often as
    // an object, which a property cannot be assigned to. Measured on YouTube: two `postMessage`s
    // per load with a string message, both lost, because the assignment threw (`Attempted to
    // assign to readonly property`) before the one native send below it. A message that cannot
    // carry the hint is sent without it, which is what an unproxied browser sends; the `new URL`
    // stays outside the guard, because a malformed `targetOrigin` is the page's own SyntaxError to
    // get, exactly as the browser gives it.
    // The base is what makes a relative `targetOrigin` parseable here as it is in the
    // browser; without it the hint line threw before the resolver below ever ran.
    const stamp=args[0],hint=targetOrigin==='*'?'*':new URL(targetOrigin==='/'?config.documentOrigin:targetOrigin,config.documentOrigin).origin;
    // The native engine has no envelope and nothing that reads the hint, so the page's own object is
    // left alone there: a receiver that validates its message is not handed a field nobody sent.
    if(!window.vibetopUnwrapWindow && stamp===Object(stamp))try{stamp.targetUrl=hint;}catch{}   // a frozen message is the page's, not ours to rewrite
    return send?send(native.postMessage,target,stamp,destination,transfer):native.postMessage.call(target,stamp,destination,transfer);
  };
  window.vibetopNativeOriginStorage = true;
  window.rammerheadDisableLocalStorageImplementation = true;
  const WorkerURL=native.URL, WorkerException=window.DOMException;
  const createWorkerBlob=WorkerURL.createObjectURL.bind(WorkerURL);
  const revokeWorkerBlob=WorkerURL.revokeObjectURL.bind(WorkerURL);
  const workerDiagnostic=window.console.warn.bind(window.console);
  const workerString=String;
  function workerDOMString(value) {
    if(typeof value==='symbol')throw new TypeError('Worker argument cannot be a Symbol');
    return workerString(value);
  }
  const workerRandom=window.crypto.getRandomValues.bind(window.crypto), workerBase64=window.btoa.bind(window);
  function workerId() {
    const bytes=workerRandom(new Uint8Array(32));let text='';
    for(const byte of bytes)text+=String.fromCharCode(byte);
    return workerBase64(text).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  }
  // The script text inside a data: URL, as a browser would read it.
  const workerDecoder=new window.TextDecoder('utf-8'), workerBase64Decode=window.atob.bind(window);
  function dataWorkerSource(href) {
    const text=href.slice(5).split('#')[0],comma=text.indexOf(',');
    if(comma<0)throw new Error('Worker source unavailable');
    const body=text.slice(comma+1);
    const binary=/;\s*base64\s*$/i.test(text.slice(0,comma))?workerBase64Decode(decodeURIComponent(body)):body.replace(/%([0-9a-f]{2})/gi,(_match,hex)=>String.fromCharCode(parseInt(hex,16)));
    const bytes=new Uint8Array(binary.length);
    for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    return workerDecoder.decode(bytes);
  }
  function uploadWorker(id,blobUrl,source,moduleTarget) {
    const upload=new native.XMLHttpRequest();
    native.xhrOpen.call(upload,'POST',physicalOrigin+'/__vt/worker',true);
    native.xhrSetRequestHeader.call(upload,'X-Browser-Worker-URL',blobUrl);
    native.xhrSetRequestHeader.call(upload,'X-Browser-Worker-Id',id);
    if(moduleTarget)native.xhrSetRequestHeader.call(upload,'X-Browser-Worker-Module',moduleTarget);
    native.addEventListener.call(upload,'loadend',()=>{
      if(upload.status!==200)workerDiagnostic('Browser Lite worker preparation failed','uploading',blobUrl.split(':')[0]+':',config.documentOrigin);
    });
    native.xhrSend.call(upload,source);
  }
  window.vibetopCreateWorker=function(input,options,base,map) {
    const original=workerDOMString(input);
    if(options!=null && typeof options!=='object' && typeof options!=='function')
      throw new TypeError('Worker options must be a dictionary');
    const normalized={credentials:'same-origin',name:'',type:'classic'};
    for(const key of ['credentials','name','type']) {
      const value=options==null?undefined:options[key];
      if(value!==undefined)normalized[key]=workerDOMString(value);
      if(key==='credentials' && !['omit','same-origin','include'].includes(normalized[key]))throw new TypeError('Invalid Worker credentials');
      if(key==='type' && !['classic','module'].includes(normalized[key]))throw new TypeError('Invalid Worker type');
    }
    let destination;
    try{destination=new WorkerURL(original,base);}catch{throw new WorkerException('Invalid Worker URL','SyntaxError');}
    let url,stage='mapping';
    try {
      const inData=destination.protocol==='data:',inline=inData || destination.protocol==='blob:';
      url=map(original,config.realmMode && !inline?normalized.type:'classic');
      if(config.realmMode && inline) {
        stage='reading';
        let source;
        if(inData)source=dataWorkerSource(destination.href);
        else {
          const read=new native.XMLHttpRequest();
          native.xhrOpen.call(read,'GET',destination.href,false);
          native.xhrOverrideMimeType.call(read,'text/javascript; charset=utf-8');
          native.xhrSend.call(read);
          if(read.status!==200)throw new Error('Worker source unavailable');
          source=read.responseText;
        }
        // Upload asynchronously: a synchronous upload held Yahoo Finance's
        // thread for 10 s while the server rewrote the source. The worker
        // starts now, and the server holds its script request until the
        // upload arrives. The blob itself is read synchronously above, since
        // pages often revoke the blob URL right after new Worker().
        stage='uploading';
        const id=workerId();
        // A module worker needs the address of a module of this site: its
        // runtime reads the session and window from there, and the server
        // answers that address with the uploaded source.
        const module=normalized.type==='module';
        url=module?map(config.documentOrigin+'/.vibetop-worker/'+id,'module'):physicalOrigin+'/__vt/worker?id='+id;
        uploadWorker(id,inData?'data:':destination.href,source,module?url:'');
      }
    } catch {
      workerDiagnostic('Browser Lite worker preparation failed',stage,destination.protocol,config.documentOrigin);
      // A dead, empty native Blob preserves the browser's asynchronous error
      // and termination behavior without ever executing unprocessed site code.
      url=createWorkerBlob(new native.Blob([],{type:'text/javascript'}));
      revokeWorkerBlob(url);
    }
    return new native.Worker(url,normalized);
  };
  const realmHost = window.vibetopRealmHost;
  // new Audio(url) sets src natively, so the sound loaded straight from the
  // site (TradingView's notification). Route it through the src property.
  (function hookAudioConstructor() {
    const NativeAudio = window.Audio;
    if (typeof NativeAudio !== 'function') return;
    window.Audio = new Proxy(NativeAudio, {construct(target, args, newTarget) {
      const audio = Reflect.construct(target, [], newTarget === window.Audio ? target : newTarget);
      if (args.length && args[0] !== undefined) audio.src = args[0];
      return audio;
    }});
  })();
  // The browser itself fetches media-session artwork and notification icons,
  // straight from the site: Twitch's streamer pictures (MediaMetadata) went
  // around the proxy. Proxy the URLs handed to those APIs.
  (function hookBrowserFetchedImages() {
    const url = engine.utils.url;
    const rewrite = value => {
      try {
        const text = String(value);
        if (/^\s*(data|blob):/i.test(text) || url.parseProxyUrl(text)) return text;
        return url.getProxyUrl(url.resolveUrlAsDest(text.trim()));
      } catch { return value; }
    };
    const artwork = list => Array.isArray(list) ? list.map(item => item && typeof item === 'object' && 'src' in item ? {...item, src: rewrite(item.src)} : item) : list;
    const icons = options => {
      if (!options || typeof options !== 'object') return options;
      const copy = {...options};
      for (const key of ['icon', 'image', 'badge']) if (copy[key]) copy[key] = rewrite(copy[key]);
      return copy;
    };
    const wrapConstructor = (name, fix) => {
      const Native = window[name];
      if (typeof Native !== 'function') return;
      window[name] = new Proxy(Native, {construct(target, args, newTarget) {
        return Reflect.construct(target, fix(args), newTarget === window[name] ? target : newTarget);
      }});
    };
    wrapConstructor('MediaMetadata', args => args[0] && typeof args[0] === 'object' && 'artwork' in args[0] ? [{...args[0], artwork: artwork(args[0].artwork)}, ...args.slice(1)] : args);
    const art = window.MediaMetadata && Object.getOwnPropertyDescriptor(window.MediaMetadata.prototype, 'artwork');
    if (art && art.set) Object.defineProperty(window.MediaMetadata.prototype, 'artwork', {...art, set(value) { art.set.call(this, artwork(value)); }});
    wrapConstructor('Notification', args => [args[0], icons(args[1]), ...args.slice(2)]);
    const registration = window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype;
    const show = registration && registration.showNotification;
    if (show) registration.showNotification = function (title, options) { return show.call(this, title, icons(options)); };
  })();
  // URL attributes and properties the engine leaves native: the browser fetched
  // them straight from the site (img/source srcset set by lazy loaders and Vue,
  // video posters, captions, responsive preloads; ping beacons).
  (function hookExtraUrls() {
    const extra = window.vibetopExtraUrlAttrs, url = engine.utils.url;
    const proxied = value => { try { return !!url.parseProxyUrl(String(value)); } catch { return false; } };
    const rewrite = value => url.getProxyUrl(url.resolveUrlAsDest(String(value).trim()));
    const rewriteSet = value => url.handleUrlsSet ? url.handleUrlsSet(rewrite, String(value)) : String(value).split(',').map(part => {
      const [first, ...rest] = part.trim().split(/\s+/); return [first && rewrite(first), ...rest].filter(Boolean).join(' '); }).join(', ');
    const createBlobFrames = window.vibetopCreateBlobFrames;
    delete window.vibetopCreateBlobFrames;
    const blobFrames = createBlobFrames({
      read(address) {
        const xhr = new native.XMLHttpRequest();
        native.xhrOpen.call(xhr, 'GET', address, false);
        native.xhrSend.call(xhr);
        return xhr.status === 200 ? {type: xhr.getResponseHeader('content-type'), text: xhr.responseText} : null;
      },
      remove(el) { el.removeAttribute('vt-blob'); el.removeAttribute('srcdoc'); }
    });
    window.vibetopFrameAttribute = (el, name, value) => blobFrames.attribute(el, name, value);
    window.vibetopFramePage = address => blobFrames.page(address);
    if (extra && engine.processors && engine.processors.domProcessor) {
      const processor = engine.processors.domProcessor, processElement = processor.processElement;
      processor.processElement = function (el, replacer) {
        try { blobFrames.element(this.adapter, el); } catch {}
        const result = processElement.apply(this, arguments);
        try { extra.processExtraUrlAttrs(this.adapter, el, {rewrite, rewriteSet, isProxied: proxied}); } catch {}
        return result;
      };
    }
    // SVG paint servers, masks and <use> are often referenced as
    // url(<location.href>#id). location.href is the site's address, but this
    // document lives on the realm host, so the browser fetched the site's page
    // as an external resource (Google Finance's chart masks): restore the
    // same-document reference.
    const sameDocument = value => {
      let here;
      try { here = String(url.parseProxyUrl(window.location.href).destUrl).split('#')[0]; } catch { return value; }
      return here && value.indexOf(here + '#') >= 0 ? value.split(here + '#').join('#') : value;
    };
    // Called by the engine's setAttribute before its own handling
    // (modern-script-patch.cjs): its override replaces any wrapper here.
    window.vibetopAttributeValue = function (el, name, value) {
      const attr = String(name).toLowerCase(), tag = String(el && el.tagName || '').toLowerCase();
      if ((tag === 'a' || tag === 'area') && attr === 'ping') return '';
      if (tag === 'iframe') blobFrames.attribute(el, attr, value);
      if (tag === 'link' && attr === 'imagesrcset' && value) return rewriteSet(value);
      // Captions: <track src> is not a URL attribute to the engine.
      if (tag === 'track' && attr === 'src' && value && !/^\s*(data|blob|about|javascript):/i.test(value) && !proxied(value)) return rewrite(value);
      if (el && el.namespaceURI === 'http://www.w3.org/2000/svg' && value.indexOf('#') >= 0
        && (value.indexOf('url(') >= 0 || attr === 'href' || attr === 'xlink:href')) return sameDocument(value);
      return value;
    };
    const hook = (proto, prop, attr, read) => {
      if (!proto) return;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || !desc.set) return;
      Object.defineProperty(proto, prop, {configurable: true, enumerable: desc.enumerable,
        get() { return read ? read.call(this, desc.get) : (this.getAttribute(attr) || ''); },
        set(value) { this.setAttribute(attr, String(value)); }});
    };
    const destination = function (getter) { const value = getter.call(this); try { return url.parseProxyUrl(value)?.destUrl || value; } catch { return value; } };
    hook(window.HTMLImageElement && HTMLImageElement.prototype, 'srcset', 'srcset');
    hook(window.HTMLSourceElement && HTMLSourceElement.prototype, 'srcset', 'srcset');
    hook(window.HTMLLinkElement && HTMLLinkElement.prototype, 'imageSrcset', 'imagesrcset');
    hook(window.HTMLVideoElement && HTMLVideoElement.prototype, 'poster', 'poster', destination);
    hook(window.HTMLTrackElement && HTMLTrackElement.prototype, 'src', 'src', destination);
    for (const proto of [window.HTMLAnchorElement && HTMLAnchorElement.prototype, window.HTMLAreaElement && HTMLAreaElement.prototype]) {
      const desc = proto && Object.getOwnPropertyDescriptor(proto, 'ping');
      if (desc) Object.defineProperty(proto, 'ping', {configurable: true, enumerable: desc.enumerable, get() { return ''; }, set() {}});
    }
  })();
  function mapOrigin(origin, iframe) {
    const key = iframe ? 'iframe:'+origin : origin;
    if (Object.prototype.hasOwnProperty.call(origins,key)) return origins[key];
    // Hosts in this document's own context are named locally: a synchronous
    // request per new origin blocked the page (and Vibetop with it) for ~14 s
    // of a weather.com load. A new iframe's context still comes from the server.
    if (config.realmMode && config.resourceKey && config.self && realmHost) {
      // A new iframe is named on this document's own host; the server sends
      // that navigation on to the child realm (Gateway.bindChildFrame).
      if (iframe && origin !== config.documentOrigin) prefetchChildTarget(origin);
      if (iframe || origin === config.documentOrigin) return origins[key] = config.self;
      return origins[key] = {physical: realmHost(config.resourceKey, origin, config.realmHost), windowId: config.self.windowId};
    }
    // Only the first occurrence of an origin needs a round trip. HTML/CSS
    // rewriting usually registered it already; dynamic imports use this fallback.
    const xhr = new native.XMLHttpRequest();
    native.xhrOpen.call(xhr, 'GET', physicalOrigin + '/__vt/map?origin=' + encodeURIComponent(origin)+(iframe?'&kind=iframe':''), false);
    native.xhrSend.call(xhr);
    if (xhr.status !== 200) throw new Error('Browser origin mapping failed');
    const mapped=JSON.parse(xhr.responseText);
    return origins[key] = config.realmMode ? mapped : mapped.physical;
  }
  window.overrideGetProxyUrl(original => function (url, options) {
    // Scripts may pass a URL already rewritten on another physical origin.
    // Hammerhead only recognizes its own two ports and otherwise nests it.
    try {
      const prior=engine.utils.url.parseProxyUrl(url);
      if (prior && prior.sessionId === config.sessionId) url=prior.destUrl;
    } catch {}
    const result = original(url, options);
    const parsed = engine.utils.url.parseProxyUrl(result);
    if (!parsed || !/^(https?|wss?):/.test(parsed.destUrl)) return result;
    const destination = new URL(parsed.destUrl.replace(/^ws:/,'http:').replace(/^wss:/,'https:'));
    const mapped = mapOrigin(destination.origin,config.realmMode && engine.utils.url.parseResourceType(parsed.resourceType).isIframe);
    let physical = config.realmMode ? mapped.physical : mapped;
    const proxy = new URL(result);
    if (config.realmMode) {
      const parts=proxy.pathname.split('/');
      parts[1]=parts[1].replace(/^[^!]+/,config.sessionId+'*'+mapped.windowId);
      proxy.pathname=parts.join('/');
    }
    if (/^wss?:/.test(proxy.protocol)) physical = physical.replace(/^http/,'ws');
    return physical + proxy.pathname + proxy.search + proxy.hash;
  });
  function originalUrl(url) {
    return engine.utils.url.parseProxyUrl(url)?.destUrl || url;
  }
  function send(message) {
    if (config.nested) return;
    native.postMessage.call(unwrapWindow(window.parent),
      Object.assign({type:'vibetop-browser'},config.navigation,message), config.parentOrigin);
  }
  const installHistory=window.vibetopInstallHistory;
  delete window.vibetopInstallHistory;
  const installLinkTargets=window.vibetopInstallLinkTargets;
  delete window.vibetopInstallLinkTargets;
  // Popups this document opened (real WindowProxy objects of UI-owned sibling
  // frames) and the ones it named.
  const popups=new Set(),namedPopups=new Map();
  const start = function () {
    // Keep new tabs inside the trusted Browser Lite app. The iframe's sandbox
    // independently prevents scripts from escaping into a top-level browser tab.
    // window.open returns a real window: the UI keeps a spare, UI-owned iframe
    // last among its frames; the opener takes its WindowProxy (indexed access
    // to a cross-origin parent's frames is allowed) and asks the UI to turn it
    // into a tab. The site then has closed/postMessage/event.source on a real
    // window, and the popup gets this window as its opener (see below).
    const tabTop=!!(config.navigation && !config.nested);
    const resolve=url=>originalUrl(new URL(url,originalUrl(window.location.href)).href);
    const app=unwrapWindow(window.parent);
    function popupIndex(w) {try{for(let i=0;i<app.length;i++)if(app[i]===w)return i;}catch{}return -1;}
    const closePopup=w=>{const index=popupIndex(w);if(index>=0)send({action:'close',popup:{index}});};
    function navigatePopup(w,url) {
      let target;try{target=resolve(String(url));}catch{return;}
      const index=popupIndex(w);
      if(index>=0){prefetchTarget('top',new URL(target).origin);send({action:'open',url:target,popup:{index}});}
    }
    function popupLocation(w) {
      const go=url=>navigatePopup(w,url);
      return {get href(){return '';},set href(url){go(url);},assign:go,replace:go,reload(){},toString(){return '';}};
    }
    // The native engine hands the page a stand-in that answers with these; the old one has its
    // helpers hooked below and hands out the window itself.
    const manage=window.vibetopManageWindow;delete window.vibetopManageWindow;
    const handOut=w=>manage?manage(w,{location:popupLocation(w),close(){closePopup(w);},focus(){},blur(){}}):w;
    const open = function (url,name,features) {
      let target='';
      if(url!=null && String(url)!==''){try{target=resolve(String(url));}catch{return null;}}
      name=name==null?'':String(name);
      if(/^_(self|top|parent)$/i.test(name)) {
        if(target)window.location.assign(engine.utils.url.getProxyUrl(target));
        return window;
      }
      if(!tabTop){if(target && navigator.userActivation?.isActive)ask('tab',target);return null;}
      if(name && name!=='_blank' && namedPopups.has(name)) {
        const existing=namedPopups.get(name);
        if(!existing.closed){if(target)navigatePopup(existing,target);return handOut(existing);}
        namedPopups.delete(name);popups.delete(existing);
      }
      // The UI refuses popups without a user gesture; answer like a browser.
      if(!navigator.userActivation?.isActive)return null;
      let w=null;try{const count=app.length;if(count>0)w=app[count-1];}catch{}
      if(!w || w===window)return null;
      popups.add(w);if(name && name!=='_blank')namedPopups.set(name,w);
      if(target)prefetchTarget('top',new URL(target).origin);
      send({action:'open',url:target,popup:{name,features:String(features==null?'':features).slice(0,256)}});
      return handOut(w);
    };
    window.open = open;
    // w.close()/w.focus() and w.location on a popup: the engine routes method
    // calls and location access through these helpers.
    // Every property a page reads passes here, also while a script (Taobao's bot
    // check) has put a function of its own in Function.prototype.apply.
    const pass=Reflect.apply;
    const hook=(name,replacement)=>{
      const original=window[name];
      if(typeof original!=='function')return;
      try{Object.defineProperty(window,name,{configurable:true,writable:true,value:replacement(original)});}catch{}
    };
    hook('__call$',original=>function(owner,method,args){
      if(popups.has(owner)) {
        if(method==='close'){closePopup(owner);return undefined;}
        if(method==='focus'||method==='blur')return undefined;
      }
      return pass(original,this,arguments);
    });
    hook('__get$Loc',original=>function(owner){return popups.has(owner)?popupLocation(owner):pass(original,this,arguments);});
    // w.location.href = url arrives as __set$(__get$(w,"location"),"href",url).
    hook('__get$',original=>function(owner,property){return property==='location' && popups.has(owner)?popupLocation(owner):pass(original,this,arguments);});
    hook('__set$',original=>function(owner,property,value){if(property==='location' && popups.has(owner)){navigatePopup(owner,value);return value;}return pass(original,this,arguments);});
    hook('__set$Loc',original=>function(owner,value){if(popups.has(owner)){navigatePopup(owner,value);return value;}return pass(original,this,arguments);});
    // This document is a popup tab: the UI sent the opener's frame number with
    // the open command and it arrives in this config. Give the page a real
    // opener and a close() that closes the tab.
    if(tabTop) {
      const index=config.navigation.opener;
      if(Number.isInteger(index)){try{const opener=window.parent[index];if(opener && opener!==window){Object.defineProperty(window,'opener',{configurable:true,writable:true,value:opener});prefetchTarget('top',config.documentOrigin);}}catch{}}
      window.close=function(){send({action:'close'});};
    }
    // An embedded frame has no line to the app. Its request goes up the frame
    // chain to the bridge that has one, or to the direct parent for _parent.
    // A click in a frame also activates the frames around it, so a frame cannot
    // open tabs or move the page by itself, as in a browser.
    const ask=(kind,url)=>{
      for(let w=window;;){let up;try{up=w.parent;}catch{return;}if(!up||up===w)return;w=up;
        try{native.postMessage.call(unwrapWindow(w),{type:'vibetop-frame-link',kind,url},'*');}catch{}
        if(kind==='parent')return;}
    };
    native.addEventListener.call(window,'message',event=>{
      const data=event.data;
      if(!data||data.type!=='vibetop-frame-link'||event.source===window)return;
      event.stopImmediatePropagation();
      if(data.kind!=='parent' && !tabTop || !navigator.userActivation?.isActive)return;
      let url;try{url=new URL(String(data.url));}catch{return;}
      if(!/^https?:$/.test(url.protocol))return;
      if(data.kind==='tab')send({action:'open',url:url.href});
      else if(data.kind==='top'||data.kind==='parent')go(url.href);
    });
    const go=url=>window.location.assign(engine.utils.url.getProxyUrl(url));
    const linkActions=tabTop?{tab:url=>send({action:'open',url}),named:(url,name)=>open(url,name)}
      :{tab:url=>ask('tab',url),named:url=>ask('tab',url),top:url=>ask('top',url),parent:url=>ask('parent',url)};
    const watchLinks=(win,actions)=>installLinkTargets({window:win,document:win.document,resolve,FormData:win.FormData,actions,
      listen:(target,type,handler,options)=>native.addEventListener.call(target,type,handler,options),
      timeout:run=>native.setTimeout.call(window,run,0)});
    watchLinks(window,linkActions);
    // Frames without an address have the engine but no bridge (blank-frame.cjs).
    engine.vtChildFrame=child=>watchLinks(child,{...linkActions,named:linkActions.tab,top:tabTop?go:linkActions.top,parent:go});
    let previous='',nonce=null,journal=null,lastKind='sync',queuedHistory=[];
    // Bot walls (Cloudflare, DataDome, PerimeterX, Imperva, Akamai) refuse a rewriting
    // proxy by design. Report one so the UI can offer the full Browser instead
    // of a blank or looping page; Browser Lite never tries to pass them.
    const BOT_TITLE=/^(just a moment|attention required! \| cloudflare|pardon our interruption|human verification)/i;
    // Not window._cf_chl_opt: Cloudflare's bot script sets it on ordinary pages.
    // Only a challenge page loads the challenge orchestrator (ordinary pages
    // load jsd/precursor), and a challenge page may keep the site's own title.
    const challengeLoaded=()=>{try{return performance.getEntriesByType('resource').some(e=>/\/cdn-cgi\/challenge-platform\/.*\/orchestrate\/(chl_page|managed|jsch|captcha)/.test(decodeURIComponent(e.name)));}catch{return false;}};
    // Captcha pages that keep an ordinary title: Baidu sends this server to
    // one, Google's "unusual traffic" page lives at /sorry/. Reddit's own block
    // page ("You've been blocked by network security") has the title
    // "Blocked", too generic to match everywhere.
    const captchaPage=()=>{try{const u=new URL(originalUrl(window.location.href));return (u.hostname==='wappass.baidu.com'&&u.pathname.startsWith('/static/captcha'))
      ||(/(^|\.)google\.[a-z.]+$/.test(u.hostname)&&u.pathname.startsWith('/sorry/'))
      ||(/(^|\.)reddit\.com$/.test(u.hostname)&&document.title==='Blocked');}catch{return false;}};
    const botWall=()=>!!(BOT_TITLE.test(document.title||'')||challengeLoaded()||captchaPage()
      ||document.querySelector('iframe[src*="captcha-delivery.com"],#px-captcha,#sec-if-cpt-container,iframe[src*="challenges.cloudflare.com"],iframe[src*="/websitecaptcha/"],meta[name^="aliyun_waf"]'));
    const update = function () {
      if(config.navigation && !nonce)return;
      const state={url:originalUrl(window.location.href),title:document.title,nonce,blocked:botWall(),
        ...(journal?{history:journal.snapshot(),historyKind:lastKind}:{})};
      const serialized=JSON.stringify(state);
      if(serialized!==previous){previous=serialized;send({action:'state',...state});}
    };
    if(config.navigation && !config.nested) {
      journal=installHistory({native,originalUrl,changed:kind=>{lastKind=kind;update();},
        navigate:delta=>{if(!nonce){if(queuedHistory.length<8)queuedHistory.push(delta);}else send({action:'history',nonce,documentId:journal.documentId,delta});}});
      // A same-frame link would append to the HOST page's joint session history.
      // Safari's edge swipe then previews that entry even after Browser Lite has
      // closed. The tab keeps its own journal, so follow such links by replacement.
      // Bubble phase on window: page handlers (routers) see and cancel it first.
      // This frame is the tab's top, so _top/_parent mean the tab itself; left
      // alone they target Vibetop's page, and Chrome drops the click as an
      // unsafe navigation (Google's "Sign in" link is target=_top).
      const tabTarget=target=>!target||/^_(self|top|parent)$/i.test(target);
      native.addEventListener.call(window,'click',event=>{
        if(event.defaultPrevented||event.button!==0||event.altKey||event.shiftKey||event.ctrlKey||event.metaKey)return;
        const link=event.target.closest&&event.target.closest('a[href],area[href]');
        if(!link||link.hasAttribute('download'))return;
        const target=link.target||document.querySelector('base[target]')?.target||'';
        if(!tabTarget(target))return;
        const physical=(link.tagName==='AREA'?native.areaHrefGetter:native.anchorHrefGetter).call(link);
        let url;try{url=new URL(physical);}catch{return;}
        if(url.origin===new URL(window.location.href).origin){event.preventDefault();window.location.replace(url.href);}
        else if(/^_(top|parent)$/i.test(target)){event.preventDefault();window.location.assign(url.href);}
      });
      native.addEventListener.call(window,'submit',event=>{
        const form=event.target;
        if(event.defaultPrevented||!form||form.tagName!=='FORM')return;
        const submitter=event.submitter;
        const target=(submitter&&submitter.getAttribute('formtarget'))||form.getAttribute('target')||document.querySelector('base[target]')?.target||'';
        if(!/^_(top|parent)$/i.test(target))return;
        if(submitter&&submitter.hasAttribute('formtarget'))native.setAttribute.call(submitter,'formtarget','_self');
        native.setAttribute.call(form,'target','_self');
      });
      native.addEventListener.call(window,'message',event=>{
        // A listener before this one may have put the stand-in on the shared event.
        if(unwrapWindow(event.source)!==unwrapWindow(window.parent) || native.messageEventOriginGetter.call(event)!==config.parentOrigin)return;
        const data=event.data;
        if(!data || data.type!=='vibetop-browser-control' || data.tabId!==config.navigation.tabId || data.epoch!==config.navigation.epoch)return;
        event.stopImmediatePropagation();
        if(data.action==='attach' && typeof data.nonce==='string') {
          nonce=data.nonce;previous='';update();
          for(const delta of queuedHistory)send({action:'history',nonce,documentId:journal.documentId,delta});queuedHistory=[];
        }else if(data.action==='depth' && data.nonce===nonce && data.documentId===journal.documentId)journal.setDepth(data.depth);
        else if(data.action==='restore' && data.nonce===nonce && data.documentId===journal.documentId)journal.restore(data);
        else if(data.action==='traverse' && data.nonce===nonce && data.documentId===journal.documentId) {
          try{journal.traverse(data);send({action:'traversed',nonce,documentId:journal.documentId,requestId:data.requestId});}
          catch{send({action:'traversed',nonce,documentId:journal.documentId,requestId:data.requestId,failed:true});}
        }
      },true);
      // The toolbar learns of a page-initiated navigation only when the next
      // document's bridge reports; on a slow link that is seconds of nothing.
      // beforeunload fires when the navigation starts, before any fetch.
      let settle=0;
      const scrolled=()=>{settle=0;if(nonce)send({action:'scroll',nonce,documentId:journal.documentId,...journal.position()});};
      native.addEventListener.call(window,'scroll',()=>{if(!settle)settle=native.setTimeout.call(window,scrolled,250);},{passive:true});
      // Not `userActivation.hasBeenActive`: Chrome carries that over to the next page of a site, and
      // here every page is of one site.
      let untouched=true;
      for(const type of ['pointerdown','mousedown','touchend','keydown'])native.addEventListener.call(window,type,event=>{if(event.isTrusted)untouched=false;},{capture:true,passive:true});
      native.addEventListener.call(window,'beforeunload',()=>{if(nonce){scrolled();send({action:'navigating',nonce,untouched});}});
      send({action:'ready'});
    }
    native.addEventListener.call(window,'load',update);
    setInterval(update,750);
    update();
  };
  (window.rammerheadStartListeners || (window.rammerheadStartListeners=[])).push(start);
})();
