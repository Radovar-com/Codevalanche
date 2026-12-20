// Astra 91: static mockup of the new Settings → Local models screen, en and ro,
// light and dark. Rendered with the app's own Button and Input, settings layout
// classes and theme tokens; no JavaScript in the pages, no product code.
// Usage, from the repository root: node docs/mockups/modele-locale/build.mjs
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

// The four models of today's catalogue, with their real download sizes.
const MODELS=[
 {name:'DeepSeek R1 14B',size:'9,0',use:'thinks',state:'running'},
 {name:'Gemma 4 26B',size:'14,4',use:'writing',state:'installed'},
 {name:'Qwen3.8 27B',size:'16,5',use:'code',state:'downloading'},
 {name:'LFM2.5 24B',size:'14,5',use:'quick',state:'tooBig'},
];
for(const locale of Object.keys(copy)){
 const t=copy[locale];
 const num=(value)=>locale==='en'?value.replace(',','.'):value;
 let key=0;
 const card=(children,extra='')=>h('div',{key:'card-'+key++,className:SETTINGS_CARD_CLASS+' '+extra},children);
 const button=(label,href,variant='outline',extra={})=>h(Button,{asChild:true,size:'sm',variant,...extra},h('a',{href},label));
 const more=(name)=>h(Button,{asChild:true,size:'sm',variant:'ghost'},h('a',{href:'#more',"aria-label":t.moreFor.replace('{model}',name)},'⋯'));
 const heading=(id,label,trailing)=>h('div',{className:'group-head'},h('h2',{id,className:SETTINGS_GROUP_TITLE_CLASS},label),trailing?h('span',{className:'trailing'},trailing):null);
 const status=(kind,text)=>h('span',{className:'state state-'+kind},h('span',{className:'dot','aria-hidden':true}),text);
 const modelRow=(m)=>{
  const states={
   running:[status('on',t.running),button(t.stop,'#my')],
   installed:[status('ready',t.installed),button(t.start,'#my','default')],
   downloading:[status('busy',t.downloading.replace('{percent}','42').replace('{minutes}','4')),button(t.pause,'#my')],
   tooBig:[status('off',t.tooBig),null],
  }[m.state];
  return h('li',{className:'model-row',key:m.name},
   h('div',{className:'model-main'},h('strong',null,m.name),h('span',{className:'use'},t['use_'+m.use])),
   h('span',{className:'size'},num(m.size)+' GB'),
   states[0],
   h('span',{className:'action'},states[1]),
   m.state==='tooBig'?h('span',{className:'action-slot'}):more(m.name),
  );
 };
 const progress=h('div',{className:'progress',role:'progressbar','aria-label':t.downloading.replace('{percent}','42').replace('{minutes}','4'),'aria-valuenow':42,'aria-valuemin':0,'aria-valuemax':100},h('span',{style:{width:'42%'}}));
 const body=h('div',{className:'shell'},
  h('aside',null,h('a',{href:'#my',className:'wordmark'},'Codevalanche'),h('p',null,t.settings),h('a',{href:'#my'},t.navProviders),h('a',{href:'#my',className:'active','aria-current':'page'},t.title),h('a',{href:'#my'},t.navVoice),
   h('nav',{'aria-label':t.scenes},h('a',{href:'#my'},t.sceneMain),h('a',{href:'#discover'},t.sceneDiscover),h('a',{href:'#empty'},t.sceneEmpty),h('a',{href:'#advanced'},t.advanced))),
  h('main',null,
   h('p',{className:'preview',role:'note'},t.preview),
   h('section',{'aria-labelledby':'my',className:'scene'},
    h('h1',{id:'my',className:SETTINGS_PAGE_TITLE_CLASS},t.title),
    h('p',{className:'lead'},t.lead),
    card(h('div',{className:'recommend'},
     h('div',null,h('p',{className:'eyebrow'},t.bestForPc),h('strong',null,'Gemma 4 26B'),h('p',null,t.bestWhy.replace('{ram}','32'))),
     button(t.start,'#my','default'))),
    heading('mine',t.myModels,t.storage.replace('{used}',num('23,4')).replace('{free}','212')),
    card(h('ul',null,MODELS.map(modelRow))),
    h('div',{className:'download-note'},progress,h('span',null,t.downloadDetail.replace('{done}',num('6,9')).replace('{total}',num('16,5')))),
    h('div',{id:'more',className:'menu-preview'},h('p',{className:'eyebrow'},t.menuTitle.replace('{model}','Gemma 4 26B')),
     card(h('ul',{role:'menu','aria-label':t.moreFor.replace('{model}','Gemma 4 26B')},[t.menuDefault,t.menuFolder,t.menuRemove].map((label)=>h('li',{role:'none',key:label},h('a',{role:'menuitem',href:'#my',className:'menu-item'},label)))))),
    heading('find',t.findMore),
    card(h('a',{href:'#discover',className:'link-row'},h('span',null,h('strong',null,t.sceneDiscover),h('span',{className:'use'},t.findMoreBody)),h('span',{'aria-hidden':true},'›'))),
    card(h('a',{href:'#advanced',className:'link-row'},h('span',null,h('strong',null,t.advanced),h('span',{className:'use'},t.advancedBody)),h('span',{'aria-hidden':true},'›'))),
   ),
   h('section',{'aria-labelledby':'discover',className:'scene'},
    h('h2',{id:'discover',className:SETTINGS_PAGE_TITLE_CLASS},t.sceneDiscover),
    h('label',{htmlFor:'search',className:'sr-only'},t.search),
    h(Input,{id:'search',type:'search',placeholder:t.search,autoComplete:'off'}),
    card(h('ul',null,
     [['Mistral Small 3.2 24B','14,3','code','fits'],['Phi-4 14B','9,1','thinks','fits'],['Llama 4 Scout','62','writing','tooBig']].map(([name,size,use,fit])=>h('li',{className:'model-row',key:name},
      h('div',{className:'model-main'},h('strong',null,name),h('span',{className:'use'},t['use_'+use])),
      h('span',{className:'size'},num(size)+' GB'),
      fit==='fits'?status('ready',t.fits):status('off',t.tooBig),
      h('span',{className:'action'},fit==='fits'?button(t.download,'#my','default'):null),
      h('span',{className:'action-slot'}),
     ))),'list-card'),
    h('p',{className:'fine'},t.discoverNote),
   ),
   h('section',{'aria-labelledby':'empty',className:'scene'},
    h('h2',{id:'empty',className:SETTINGS_PAGE_TITLE_CLASS},t.sceneEmpty),
    card(h('div',{className:'recommend'},
     h('div',null,h('p',{className:'eyebrow'},t.bestForPc),h('strong',null,'Gemma 4 26B'),h('p',null,t.emptyWhy.replace('{size}',num('14,4')))),
     button(t.download,'#my','default'))),
    card(h('div',{className:'notice'},h('div',null,h('strong',null,t.engineDown),h('p',null,t.engineDownBody)),button(t.fix,'#my'))),
   ),
   h('section',{'aria-labelledby':'advanced',className:'scene'},
    h('h2',{id:'advanced',className:SETTINGS_PAGE_TITLE_CLASS},t.advanced),
    h('p',{className:'lead'},t.advancedLead),
    heading('adv-all',t.allModels),
    card(h('ul',null,
     [[t.unloadIdle,t.unloadIdleBody,t.oneHour],[t.guard,t.guardBody,t.guardValue],[t.defaultModel,t.defaultModelBody,'DeepSeek R1 14B']].map(([label,desc,value])=>h('li',{className:'setting-row',key:label},h('div',null,h('strong',null,label),h('span',{className:'use'},desc)),button(value+' ▾','#advanced'))))),
    heading('adv-model',t.perModel.replace('{model}','DeepSeek R1 14B')),
    card(h('ul',null,
     [[t.contextLength,t.contextBody,'32K'],[t.quant,t.quantBody,'Q4_K_M'],[t.gpuLayers,t.gpuLayersBody,'49 / 49'],[t.kvCache,t.kvCacheBody,'q8_0']].map(([label,desc,value])=>h('li',{className:'setting-row',key:label},h('div',null,h('strong',null,label),h('span',{className:'use'},desc)),button(value+' ▾','#advanced'))))),
    heading('adv-pc',t.thisPc),
    card(h('ul',null,
     [[t.memory,'32 GB · 16 CPU'],[t.freeMemory,num('22,0')+' GB'],[t.engine,t.running],[t.folder,t.openFolder]].map(([label,value])=>h('li',{className:'detail-row',key:label},h('strong',null,label),h('span',null,value))))),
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
fs.writeFileSync(path.join(here,'index.html'),`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Local models · mockup</title><body><h1>Local models · mockup</h1><p>Static examples. Nothing is downloaded or started.</p><ul>${links}</ul></body></html>\n`);
console.log(`Built ${manifest.pages.length} static pages with shared controls and theme tokens.`);
