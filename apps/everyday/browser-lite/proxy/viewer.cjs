'use strict';
// A tab can be sent to something that is not a web page: a picture, a video, a
// JSON answer, a .txt file. A browser shows these itself. The engine forced a
// download (a blank tab) or ran text through its HTML parser, which lost every
// line break. Give the tab a small page instead: text is shown as it is, and
// media is loaded by an ordinary element from the same address. PDF still
// downloads: browsers refuse their PDF viewer inside our sandboxed frame.
const {hammerhead}=require('./engine.cjs');
const TEXT=/^(text\/(plain|css|markdown|xml|(x-)?(java|ecma)script|x-[\w.-]+)|application\/((x-)?(java|ecma)script|json|xml|x-ndjson|(?!xhtml)[\w.-]+\+(json|xml)))$/;
const escape=text=>String(text).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function viewerKind(headers,status) {
  if(status===204||status===205||status===304||status>=300&&status<400)return null;
  if(/^\s*attachment/i.test(headers['content-disposition']||''))return null;
  const type=String(headers['content-type']||'').split(';')[0].trim().toLowerCase();
  if(!type)return /nosniff/i.test(headers['x-content-type-options']||'')?'text':null;
  if(status===200) {
    const media=/^(image|video|audio)\//.exec(type);
    if(media&&!/mpegurl/.test(type))return media[1];
  }
  return TEXT.test(type)?'text':null;
}
function fileName(url) {
  try{const parsed=new URL(url);return decodeURIComponent(parsed.pathname.split('/').pop())||parsed.hostname;}catch{return '';}
}
const page=(title,style,body)=>'<!DOCTYPE html><html><head><title>'+escape(title)+'</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+style+'</style></head><body>'+body+'</body></html>';
// JSON on one line is unreadable; a browser's own viewer offers "pretty print".
function readable(text,json) {
  if(!json||/\n/.test(text.trim())||text.length>2e6)return text;
  // Re-indent the text itself: parsing would round large numbers.
  try{JSON.parse(text);}catch{return text;}
  let out='',depth=0;
  for(const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s"{}[\],:]+/g)) {
    if(token==='}'||token===']'){depth--;out+=/[{[]$/.test(out)?token:'\n'+'  '.repeat(depth)+token;}
    else {
      if(/[{[]$/.test(out))out+='\n'+'  '.repeat(depth);
      out+=token==='{'||token==='['?(depth++,token):token===','?',\n'+'  '.repeat(depth):token===':'?': ':token;
    }
  }
  return out;
}
const textPage=(text,url,type)=>page(fileName(url),
  ':root{color-scheme:light dark}body{margin:8px}pre{margin:0;font:13px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}',
  // The parser drops one newline right after <pre>.
  '<pre>\n'+escape(readable(text,/json/i.test(type||'')))+'</pre>');
function mediaPage(kind,url) {
  const src=escape(url);
  return page(fileName(url),
    'html,body{height:100%;margin:0;background:#0e0e0e}body{display:flex}img,video,audio{margin:auto;max-width:100%;max-height:100%}img{cursor:zoom-in}img.full{max-width:none;max-height:none;cursor:zoom-out}',
    kind==='image'?'<img src="'+src+'" alt="" onclick="this.classList.toggle(\'full\')">'
      :'<'+kind+' src="'+src+'" controls autoplay playsinline></'+kind+'>');
}
function installViewer(Context) {
  const buildContentInfo=Context.prototype.buildContentInfo;
  Context.prototype.buildContentInfo=function(...args) {
    const headers=this.destRes.headers;
    if(this.isPage&&!this.isIframe&&!this.dest.isIframe&&!this.isAjax&&this.req.headers['sec-fetch-mode']==='navigate') {
      const kind=viewerKind(headers,this.destRes.statusCode);
      if(kind==='text'||kind&&this.req.method==='GET') {
        const type=headers['content-type']||'',charset=/charset\s*=\s*"?([\w.:-]+)/i.exec(type);
        this.vtViewer={kind,type};
        headers['content-type']='text/html; charset='+(kind==='text'&&charset?charset[1]:'utf-8');
        // Written for the bare file ("default-src 'none'; sandbox"); it would stop our own page.
        delete headers['content-security-policy'];delete headers['content-disposition'];
        if(kind!=='text')delete headers['content-encoding'];
      }
    }
    return buildContentInfo.apply(this,args);
  };
  const fetchDestResBody=Context.prototype.fetchDestResBody;
  Context.prototype.fetchDestResBody=function(...args) {
    if(!this.vtViewer||this.vtViewer.kind==='text')return fetchDestResBody.apply(this,args);
    // The element asks for the file again; do not read a film into memory.
    this.destResBody=Buffer.from(mediaPage(this.vtViewer.kind,this.dest.url));
    this.destRes.destroy?.();return Promise.resolve();
  };
  const processor=hammerhead('processing/resources/page'),processResource=processor.processResource;
  processor.processResource=function(html,ctx,...args) {
    return processResource.call(this,ctx.vtViewer?.kind==='text'?textPage(html,ctx.dest.url,ctx.vtViewer.type):html,ctx,...args);
  };
}
module.exports={viewerKind,textPage,mediaPage,readable,installViewer};
