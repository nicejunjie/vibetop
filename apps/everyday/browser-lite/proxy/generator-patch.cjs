'use strict';
// The engine rewrites some statements by parsing them and writing them out
// again. Its generator got these things wrong, each silently:
//  - "static type=1" came out as "statictype=1": the static property was gone
//    and tldraw.com refused to start; "static async m(){}" did not even parse;
//  - "({a=1})=>a" lost its default value;
//  - "(a**b)**c" lost its parentheses, which is a different number;
//  - so did "class A extends (b=c){}" (MapLibre), which no longer parsed;
//  - a pattern of one rest element, "({...a}=b)", threw.
const fs=require('node:fs');
const MARKER='/* vt-generator */';
const STATIC="'static' + _.optSpace";
const POWER='operandGenSettings = Preset.e16(precedence, allowIn),';
const SUPER='exprToJs($super, Preset.e4)';
const REST='$props[0].value.type !== Syntax.Identifier';
const SHORTHAND=/if \(\$expr\.shorthand\)(\s*)_\.js \+= keyJs;/;
function patchGenerator(engineRequire) {
  const Module=require('node:module');
  const inner=Module.createRequire(engineRequire.resolve('testcafe-hammerhead'));
  for(const file of [inner.resolve('esotope-hammerhead'),engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js')]) {
    let code=fs.readFileSync(file,'utf8');
    if(code.includes(MARKER))continue;
    if(code.split(STATIC).length!==3||code.split(POWER).length!==2||code.split(SUPER).length!==3||code.split(REST).length!==2||!SHORTHAND.test(code))throw new Error('Code generator patch anchor changed: '+file);
    code=code.replaceAll(STATIC,()=>"'static '").replaceAll(SUPER,()=>'exprToJs($super, Preset.e16(Precedence.Call, true))')
      .replace(REST,()=>'($props[0].value || $props[0]).type !== Syntax.Identifier').replace(POWER,()=>MARKER+"operandGenSettings = Preset.e16(op === '**' ? precedence + 1 : precedence, allowIn),")
      .replace(SHORTHAND,(_,space)=>"if ($expr.shorthand && $val && $val.type === 'AssignmentPattern')"+space+"ExprGen[$val.type]($val, Preset.e4);"
        +space+"else if ($expr.shorthand)"+space+"_.js += keyJs;");
    fs.writeFileSync(file,code);
  }
}
module.exports={patchGenerator};
