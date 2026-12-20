// Astra 85: static mockup of the Settings → Limits panel for Codex and Claude
// Code, en and ro, light and dark. Rendered with the app's own Button and Input, settings layout
// classes and theme tokens; no JavaScript in the pages, no product code.
// Usage, from the repository root: node docs/mockups/limite/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import Module, {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';

const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../../..');
const require=createRequire(import.meta.url);
const resolve=Module._resolveFilename;
Module._resolveFilename=function(name,...args){
  if(name.startsWith('@/'))name=path.join(root,name.slice(2));
  return resolve.call(this,name,...args);
};
for(const ext of ['.ts','.tsx'])Module._extensions[ext]=(module,file)=>{
  const source=fs.readFileSync(file,'utf8');
  module._compile(ts.transpileModule(source,{fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,file);
};
const React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const {Button}=require('../../../components/ui/button.tsx');
const {Input}=require('../../../components/ui/input.tsx');
const {SETTINGS_CARD_CLASS,SETTINGS_PAGE_TITLE_CLASS,SETTINGS_GROUP_TITLE_CLASS}=require('../../../lib/ui/settings-layout-styles.ts');
const theme=require('../../../lib/ui/theme-tokens.ts');
const copy=JSON.parse(fs.readFileSync(path.join(here,'copy.json'),'utf8'));
const h=React.createElement;
const SHARED=['components/ui/button.tsx','components/ui/input.tsx','lib/ui/settings-layout-styles.ts','lib/ui/theme-tokens.ts'];
const manifest={kind:'static-design-preview',productCodeChanged:false,locales:Object.keys(copy),sharedSources:{},pages:[]};
for(const file of SHARED)manifest.sharedSources[file]=createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex');


// Illustrative readings. Every field shown has an official source (audit/ASTRA-85.md, step 1).
for(const locale of Object.keys(copy)){
 const t=copy[locale];
 let key=0;
 const card=(children,extra='')=>h('div',{key:'card-'+key++,className:SETTINGS_CARD_CLASS+' '+extra},children);
 const heading=(id,label,trailing)=>h('div',{className:'group-head'},h('h2',{id,className:SETTINGS_GROUP_TITLE_CLASS},label),trailing?h('span',{className:'trailing'},trailing):null);
 const meter=(left,label)=>h('div',{className:'meter'+(left<20?' low':''),role:'meter','aria-label':label,'aria-valuenow':left,'aria-valuemin':0,'aria-valuemax':100},h('span',{style:{width:left+'%'}}));
 const windowRow=(provider,windowKey,left,resets,age,stale)=>{
  const label=t.window.replace('{provider}',provider).replace('{window}',t[windowKey]);
  return h('li',{className:'limit-row',key:label},
   h('div',{className:'limit-main'},h('strong',null,t[windowKey]),h('span',{className:'use'},t.resets.replace('{when}',resets))),
   meter(left,label),
   h('span',{className:'left'+(left<20?' low-text':'')},t.left.replace('{percent}',left)),
   h('span',{className:'age'+(stale?' stale':'')},stale?t.stale.replace('{age}',age):t.age.replace('{age}',age)));
 };
 const body=h('div',{className:'shell'},
  h('aside',null,h('a',{href:'#limits',className:'wordmark'},'Codevalanche'),h('p',null,t.settings),h('a',{href:'#limits'},t.navProviders),h('a',{href:'#limits',className:'active','aria-current':'page'},t.title),h('a',{href:'#limits'},t.navLocal),
   h('nav',{'aria-label':t.scenes},h('a',{href:'#limits'},t.sceneNow),h('a',{href:'#notices'},t.sceneNotices),h('a',{href:'#unknown'},t.sceneUnknown))),
  h('main',null,
   h('p',{className:'preview',role:'note'},t.preview),
   h('section',{'aria-labelledby':'limits',className:'scene'},
    h('h1',{id:'limits',className:SETTINGS_PAGE_TITLE_CLASS},t.title),
    h('p',{className:'lead'},t.lead),
    heading('codex','Codex',t.timezone),
    card(h('ul',null,windowRow('Codex','fiveHours',62,t.todayAt.replace('{time}','14:30'),t.minutes.replace('{n}','2'),false),windowRow('Codex','weekly',81,t.dayAt.replace('{day}',t.monday).replace('{time}','09:00'),t.minutes.replace('{n}','2'),false))),
    card(h('div',{className:'banked'},h('div',null,h('strong',null,t.banked.replace('{count}','2')),h('span',{className:'use'},t.bankedExpiry.replace('{date}',t.bankedDate))),h('span',{className:'use how'},t.bankedHow))),
    heading('claude','Claude Code'),
    card(h('ul',null,windowRow('Claude Code','fiveHours',14,t.todayAt.replace('{time}','17:00'),t.minutes.replace('{n}','9'),false),windowRow('Claude Code','weekly',55,t.dayAt.replace('{day}',t.thursday).replace('{time}','11:00'),t.hours.replace('{n}','3'),true))),
    h('p',{className:'fine'},t.claudeNoBanked),
   ),
   h('section',{'aria-labelledby':'notices',className:'scene'},
    h('h2',{id:'notices',className:SETTINGS_PAGE_TITLE_CLASS},t.sceneNotices),
    h('p',{className:'lead'},t.noticesLead),
    card(h('div',{className:'notice'},h('strong',null,t.lowTitle.replace('{provider}','Claude Code')),h('p',null,t.lowBody.replace('{percent}','14').replace('{time}','17:00')))),
    card(h('div',{className:'notice'},h('strong',null,t.expiryTitle),h('p',null,t.expiryBody.replace('{time}','10:00')))),
   ),
   h('section',{'aria-labelledby':'unknown',className:'scene'},
    h('h2',{id:'unknown',className:SETTINGS_PAGE_TITLE_CLASS},t.sceneUnknown),
    card(h('ul',null,
     h('li',{className:'limit-row unknown',key:'c'},h('div',{className:'limit-main'},h('strong',null,'Claude Code'),h('span',{className:'use'},t.unknownClaude))),
     h('li',{className:'limit-row unknown',key:'x'},h('div',{className:'limit-main'},h('strong',null,'Codex'),h('span',{className:'use'},t.unknownCodex))))),
   ),
  ));
 for(const mode of ['light','dark']){
  const file=`${locale}-${mode}.html`;
  const tokens=theme.themeTokensToCssText(theme.resolveThemeTokens(theme.CODEVALANCHE_STUDIO_THEME,mode));
  const html='<!doctype html>'+renderToStaticMarkup(h('html',{lang:locale,className:mode==='dark'?'dark':undefined},h('head',null,h('meta',{charSet:'utf-8'}),h('meta',{name:'viewport',content:'width=device-width, initial-scale=1'}),h('meta',{httpEquiv:'Content-Security-Policy',content:"default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'"}),h('title',null,t.title+' · Codevalanche'),h('link',{rel:'stylesheet',href:'mockup.css'}),h('style',null,tokens)),h('body',null,body)));
  fs.writeFileSync(path.join(here,file),html+'\n');manifest.pages.push(file);
 }
}
const styles=fs.readFileSync(path.join(here,'layout.css'),'utf8');
const globals=fs.readFileSync(path.join(root,'app/globals.css'),'utf8').replace(/^@import[^;]+;/gm,'');
const sources=['components/ui/button.tsx','components/ui/input.tsx','lib/ui/settings-layout-styles.ts'].map(p=>`@source "../../../${p}";`).join('\n');
const result=await postcss([tailwind({base:here})]).process(`@import "tailwindcss" source(none);\n@source "./*.html";\n${sources}\n${globals}\n${styles}`,{from:path.join(here,'source.css')});
fs.writeFileSync(path.join(here,'mockup.css'),result.css);
fs.writeFileSync(path.join(here,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
const links=manifest.pages.map(file=>`<li><a href="${file}">${file.replace('.html','')}</a></li>`).join('');
fs.writeFileSync(path.join(here,'index.html'),`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Limits · mockup</title><body><h1>Limits · mockup</h1><p>Static examples. Illustrative readings, no account is read.</p><ul>${links}</ul></body></html>\n`);
console.log(`Built ${manifest.pages.length} static pages with shared controls and theme tokens.`);
