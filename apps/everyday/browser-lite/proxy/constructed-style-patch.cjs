'use strict';
// Component libraries (Lit: MDN, Reddit and many more) keep their CSS in
// `new CSSStyleSheet()` objects filled by replaceSync()/replace(). Hammerhead
// rewrites only insertRule(), so url(/icon.svg) in such a sheet asked the realm
// itself and every icon was missing. Rewrite the URLs there too. Only URLs: the
// engine's :hover emulation does not reach into shadow roots, where these live.
const fs=require('node:fs');
const MARKER='/* vt-constructed-style */';
const ANCHOR='StyleSandbox.prototype.overrideInsertRuleInCSSStyleSheet = function () {';
function patchConstructedStyle(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  let code=fs.readFileSync(file,'utf8');
  if(code.includes(MARKER))return;
  if(code.split(ANCHOR).length!==2)throw new Error('Constructed style patch anchor changed');
  code=code.replace(ANCHOR,()=>ANCHOR+MARKER+`
        var sheetProto = this.window.CSSStyleSheet.prototype;
        ['replace', 'replaceSync'].forEach(function (name) {
            var nativeReplace = sheetProto[name];
            if (!nativeReplace) return;
            overrideFunction(sheetProto, name, function (css) {
                var args = Array.prototype.slice.call(arguments);
                if (args.length) args[0] = styleProcessor._replaceStylesheetUrls(String(css), getProxyUrl);
                return nativeReplace.apply(this, args);
            });
        });
`);
  fs.writeFileSync(file,code);
}
module.exports={patchConstructedStyle};
