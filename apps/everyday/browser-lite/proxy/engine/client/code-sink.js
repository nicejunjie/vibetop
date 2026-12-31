(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopCodeSink=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The inline script a page builds and inserts itself.
  //
  // A served `<script>` body went through the door's JavaScript pass. One the page writes —
  // `s = document.createElement('script'); s.text = code; head.appendChild(s)`, which is how a tag
  // manager runs its custom HTML and how jQuery's `globalEval` runs a fetched fragment — never
  // touched the door, so its `location` was the realm's: `location.hostname` answered `bl-u1000-…`
  // and `location.href = '/next'` left for an address no site has. The same pass runs here, on the
  // text, before the element has it.
  //
  // WHY THE ACCESSORS SIT ON `HTMLScriptElement.prototype`
  //
  // `textContent` and `appendChild` belong to `Node`, `innerHTML` to `Element`, and a wrapper there
  // is paid by every DOM operation on the page. Defined one prototype lower they are found only
  // through a script element, and everything else keeps the path it had.
  //
  // `innerHTML` on a script is its text: the element's content is never parsed as markup, so it
  // must not reach the HTML sink either, which would read `'<a href=…>'` inside a string as a tag.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // `setAttribute('onclick', …)`, which is an attribute and so is `dom-urls.js`'s.

  // A `type` the browser does not execute makes the text data (`application/json`, a shader, a
  // template), and data is compared and parsed by the page: it stays as written.
  const EXECUTED=/^(?:module|(?:text|application)\/(?:x-)?(?:java|ecma|j|live)script(?:1\.\d)?)?$/i;

  /**
   * `createCodeSink({code})` — `code(text)` is `js-helpers.js`'s: script text in, the same text
   * with its window reads rewritten out.
   */
  function createCodeSink({code,importMap=text=>text}={}) {
    if(typeof code!=='function')throw new Error('the code sink needs the JavaScript pass');
    // What the page wrote, for the page that reads it back: element → [held text, written text].
    const written=new WeakMap();

    function patch(globals) {
      const patched=[],skipped=[];
      const proto=globals&&globals.HTMLScriptElement&&globals.HTMLScriptElement.prototype;
      const inherited=name=>{
        for(let owner=proto;owner;owner=Object.getPrototypeOf(owner)) {
          const found=Object.getOwnPropertyDescriptor(owner,name);
          if(found)return found;
        }
        return null;
      };
      const text=proto&&inherited('textContent');
      if(!text||typeof text.get!=='function'||typeof text.set!=='function')
        return{patched,skipped:['HTMLScriptElement (inline code)']};
      const read=text.get,write=text.set;

      function pass(element,value) {
        let type='';
        try { type=String(element.type||'').trim(); } catch { /* an element with no type is a script */ }
        if(/^importmap$/i.test(type))return importMap(String(value));   // data, but addresses
        return EXECUTED.test(type)?code(value,{module:/^module$/i.test(type)}):value;
      }
      function get() {
        const held=read.call(this),pair=written.get(this);
        return pair&&pair[0]===held?pair[1]:held;
      }
      function set(value) {
        const source=value===null||value===undefined?'':String(value),running=pass(this,source);
        if(running===source){written.delete(this);return write.call(this,value);}
        write.call(this,running);
        written.set(this,[running,source]);
      }
      for(const name of ['text','textContent','innerText','innerHTML']) {
        if(!inherited(name)){skipped.push('HTMLScriptElement.'+name);continue;}
        try {
          Object.defineProperty(proto,name,{configurable:true,enumerable:true,get,set});
          patched.push('HTMLScriptElement.'+name);
        } catch { skipped.push('HTMLScriptElement.'+name); }
      }

      // The same text arriving as a text node. The node is edited in place, so the one the page
      // holds is the one that gets inserted.
      const child=(element,node)=>{
        if(!node||typeof node!=='object'||node.nodeType!==3)return node;
        const running=pass(element,node.data);
        if(running!==node.data)node.data=running;
        return node;
      };
      const method=(name,rewriteArguments)=>{
        const found=inherited(name);
        if(!found||typeof found.value!=='function')return skipped.push('HTMLScriptElement.'+name);
        const native=found.value;
        try {
          Object.defineProperty(proto,name,{configurable:true,enumerable:true,writable:true,
            value:function(...args){return native.apply(this,rewriteArguments(this,args));}});
          patched.push('HTMLScriptElement.'+name);
        } catch { skipped.push('HTMLScriptElement.'+name); }
      };
      method('appendChild',(element,args)=>{child(element,args[0]);return args;});
      method('insertBefore',(element,args)=>{child(element,args[0]);return args;});
      method('append',(element,args)=>args.map(part=>typeof part==='string'?pass(element,part):child(element,part)));

      // `setTimeout('step()', 10)`, the oldest way of all to run a string.
      for(const name of ['setTimeout','setInterval']) {
        const native=globals[name];
        if(typeof native!=='function'){skipped.push(name+' (string)');continue;}
        globals[name]=function(handler,...rest) {
          return native.call(this===undefined?globals:this,typeof handler==='string'?code(handler):handler,...rest);
        };
        patched.push(name+' (string)');
      }
      return{patched,skipped};
    }
    return{patch};
  }
  return{createCodeSink};
});
