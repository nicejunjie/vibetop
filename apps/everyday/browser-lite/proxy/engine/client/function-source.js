(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopFunctionSource=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `Function.prototype.toString` answers with what the browser runs, which is the door's spelling
  // (`rewrite-js.cjs`), and some code reads its own: Assertive Yield's ad script (n-tv.de, Yahoo) decodes
  // base64 spelled by the names in one of its functions, and `atob` was handed `__vt$get(`. So what the
  // rewriter put around an expression is taken off again. An address it resolved stays resolved: the
  // spelling it had is gone.
  const HELPER = /(?<![\w$.])__vt\$(loc|top|parent|get|win|code|to|moduleUrl)\(/g;
  const REF = '__vt$ref(()=>location,$=>location=$).v';
  const GUARD = /(?:void 0,)?\(([\w$]+)==="location"\?__vt\$win\(([\w$.]+)\):\2\)(?=\[)/g;
  // Index just past the bracket that closes the one opened at `open`,
  // skipping strings, template literals, comments and regex literals.
  function closing(text,open) {
    let depth=0;
    for(let i=open;i<text.length;i++) {
      const c=text[i];
      if(c==='"'||c==="'"||c==='`'){i=skipString(text,i);if(i<0)return -1;continue;}
      if(c==='/'&&text[i+1]==='/'){const end=text.indexOf('\n',i);if(end<0)return -1;i=end;continue;}
      if(c==='/'&&text[i+1]==='*'){const end=text.indexOf('*/',i+2);if(end<0)return -1;i=end+1;continue;}
      if(c==='/'&&regexAllowed(text,i)){i=skipRegex(text,i);if(i<0)return -1;continue;}
      if(c==='('||c==='['||c==='{')depth++;
      else if(c===')'||c===']'||c==='}'){depth--;if(depth===0)return i+1;if(depth<0)return -1;}
    }
    return -1;
  }
  function skipString(text,i) {
    const quote=text[i];
    for(let j=i+1;j<text.length;j++) {
      if(text[j]==='\\'){j++;continue;}
      if(quote==='`'&&text[j]==='$'&&text[j+1]==='{'){const end=closing(text,j+1);if(end<0)return -1;j=end-1;continue;}
      if(text[j]===quote)return j;
    }
    return -1;
  }
  function regexAllowed(text,i) {
    let j=i-1;while(j>=0&&/\s/.test(text[j]))j--;
    if(j<0)return true;
    if(/[\w$)\]]/.test(text[j]))return /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/.test(text.slice(Math.max(0,j-10),j+1));
    return true;
  }
  function skipRegex(text,i) {
    let inClass=false;
    for(let j=i+1;j<text.length;j++) {
      const c=text[j];
      if(c==='\\'){j++;continue;}
      if(c==='\n')return -1;
      if(inClass){if(c===']')inClass=false;continue;}
      if(c==='[')inClass=true;
      else if(c==='/'){while(/[a-z]/i.test(text[j+1]||''))j++;return j;}
    }
    return -1;
  }
  function reverse(text) {
    let out='',last=0,match;
    const helper=new RegExp(HELPER.source,'g');
    while((match=helper.exec(text))) {
      const open=match.index+match[0].length-1,end=closing(text,open);
      if(end<0)break;
      let inner=text.slice(open+1,end-1);
      if(match[1]==='moduleUrl')inner=inner.replace(/,\s*"(?:[^"\\]|\\.)*"$/,'');
      out+=text.slice(last,match.index)+reverse(inner);
      last=helper.lastIndex=end;
    }
    return out+text.slice(last);
  }
  const known=new Map();
  function written(text) {
    if(typeof text!=='string'||!text.includes('__vt$'))return text;
    let value=known.get(text);
    if(value===undefined) {
      try { value=reverse(text.split(REF).join('location').replace(GUARD,'$2')); } catch { value=text; }
      if(known.size>=512)known.clear();
      known.set(text,value);
    }
    return value;
  }
  function patch(globals) {
    const proto=globals.Function&&globals.Function.prototype,native=proto&&proto.toString;
    if(typeof native!=='function'||typeof globals.Proxy!=='function')return {patched:[],skipped:['Function.toString']};
    const shown=new globals.Proxy(native,{apply:(target,self,args)=>written(Reflect.apply(target,self===shown?target:self,args))});
    Object.defineProperty(proto,'toString',{configurable:true,writable:true,enumerable:false,value:shown});
    return {patched:['Function.toString'],skipped:[]};
  }
  return {written,patch};
});
