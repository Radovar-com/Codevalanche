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
const {CODEVALANCHE_UI_LOCALE_TAGS:locales}=require('../../../lib/localization/codevalancheLocaleCatalog.ts');
const copy=JSON.parse(fs.readFileSync(path.join(here,'copy.json'),'utf8'));
const h=React.createElement;
const docs={Supabase:'https://supabase.com/docs/guides/getting-started/mcp',Notion:'https://developers.notion.com/guides/mcp/get-started-with-mcp',Vercel:'https://vercel.com/docs/cli',Cloudflare:'https://developers.cloudflare.com/workers/wrangler/'};
const manifest={kind:'static-design-preview',connectedServices:0,locales:[...locales],sharedSources:{},pages:[]};
for(const file of ['components/ui/button.tsx','components/ui/input.tsx','lib/ui/settings-layout-styles.ts','lib/ui/theme-tokens.ts'])manifest.sharedSources[file]=createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex');
for(const locale of locales){
 const t=copy[locale]; if(!t)throw Error('Missing locale '+locale);
 const action=(key,href,variant='outline')=>h(Button,{asChild:true,size:'sm',variant},h('a',{href},t[key]));
 let cardIndex=0;
 const card=(children,extra='')=>h('div',{key:'card-'+cardIndex++,className:SETTINGS_CARD_CLASS+' '+extra},children);
 const row=(name,benefit,status,key,href)=>h('li',{className:'service-row',key:name},h('strong',null,name),h('span',{className:'benefit'},benefit),h('span',{className:'status'},status),action(key,href));
 const heading=(id,label)=>h('h2',{id,className:SETTINGS_GROUP_TITLE_CLASS},label);
 const line=(name,value)=>h('div',{key:name,className:'detail-row'},h('strong',null,name),h('span',null,value));
 const body=h('div',{className:'shell'},
  h('aside',null,h('a',{href:'#settings',className:'wordmark'},'Codevalanche'),h('p',null,t.settings),h('a',{href:'#settings',className:'active'},t.plugins),h('nav',{'aria-label':t.services},h('a',{href:'#connections'},t.connect),h('a',{href:'#scope'},t.choose),h('a',{href:'#chat'},t.chatTitle))),
  h('main',null,
   h('p',{className:'preview',role:'note'},t.preview),
   h('section',{'aria-labelledby':'settings',className:'scene'},h('h1',{id:'settings',className:SETTINGS_PAGE_TITLE_CLASS},t.plugins),heading('services',t.services),
    card(h('ul',null,
     row('Supabase',t.supabaseBenefit,t.connected+' · '+t.readonly,'manage','#scope'),
     row('Notion',t.notionBenefit,t.unconnected,'connect','#notion-token'),
     row('Vercel',t.vercelBenefit,t.unconnected,'connect','#cli'),
     row('Cloudflare',t.cloudflareBenefit,t.unconnected,'connect','#cli'),
     row('Lovable',t.browserTitle,t.unconnected,'connect','#browser'))),
    heading('capabilities',t.capabilities),card([
     line('Supabase',t.readonly+' · Website / Test'),line('Notion',t.notionBenefit),line('Vercel',t.vercelBenefit),line('Cloudflare',t.cloudflareBenefit)
    ])),
   h('section',{'aria-labelledby':'connections',className:'scene'},heading('connections',t.connect),
    h('div',{className:'flow-grid'},
     card(h('article',{id:'browser',className:'panel'},h('p',{className:'provider'},'Lovable'),h('h3',null,t.browserTitle),h('p',null,t.browserBody),h('div',{className:'actions'},action('continue','#scope','default'),action('cancel','#settings')))),
     card(h('article',{id:'token',className:'panel'},h('p',{className:'provider'},'Supabase'),h('h3',null,t.tokenTitle),h('p',null,t.tokenBody),h('label',{htmlFor:'personal-token'},t.tokenLabel),h(Input,{id:'personal-token',type:'password',autoComplete:'off',spellCheck:false,'aria-describedby':'token-note'}),h('p',{id:'token-note',className:'muted'},t.preview),h('div',{className:'actions'},action('save','#scope','default'),action('cancel','#settings')))),
     card(h('article',{id:'notion-token',className:'panel'},h('p',{className:'provider'},'Notion'),h('h3',null,t.tokenTitle),h('p',null,t.notionTokenBody),h('label',{htmlFor:'notion-personal-token'},t.notionTokenLabel),h(Input,{id:'notion-personal-token',type:'password',autoComplete:'off',spellCheck:false}),h('div',{className:'actions'},action('save','#scope','default'),action('cancel','#settings')))),
     card(h('article',{id:'cli',className:'panel'},h('p',{className:'provider'},'Vercel · Cloudflare'),h('h3',null,t.cliTitle),h('p',null,t.cliBody),h('pre',{dir:'ltr'},'vercel login\nwrangler login'),h('div',{className:'actions'},action('checkLogin','#scope','default'),action('cancel','#settings'))))
    ),
    card(h('article',{className:'panel',id:'connection-error'},h('h3',null,t.errorTitle),h('p',null,t.errorBody),h('div',{className:'actions'},action('back','#connections'),action('cancel','#settings'))))
   ),
   h('section',{'aria-labelledby':'scope',className:'scene'},heading('scope',t.scopeTitle),h('p',null,t.scopeBody),
    card(h('ul',null,
     row('Supabase',t.chooseSupabase,'Website / Test','choose','#chat'),
     row('Notion',t.chooseNotion,'Website / Launch','choose','#chat'),
     row('Vercel',t.chooseVercel,'Website / Preview','choose','#chat'),
     row('Cloudflare',t.chooseCloudflare,'Website / Worker','choose','#chat'))),
    h('div',{className:'actions'},action('continue','#chat','default'),action('disconnect','#settings'),action('cancel','#settings'))),
   h('section',{'aria-labelledby':'chat',className:'scene'},heading('chat',t.chatTitle),
    card(h('div',{className:'panel'},h('p',{className:'user-message'},t.userMessage),h('p',null,t.agentMessage),h('div',{className:'tool-row'},h('strong',null,'Claude Code · Supabase'),h('span',null,t.readonly+' · Website / Test')),h('div',{className:'tool-row'},h('strong',null,'Codex · Notion'),h('span',null,t.readonly+' · Website / Launch')))),
    h('h3',{className:'review-title'},t.changeTitle),h('p',null,t.changeBody),
    h('div',{className:'approval-stack'},
      ...[['Supabase','dbChange','Website / Test','CREATE TABLE public.launch_notes (title text);'],['Notion','pageChange','Website / Launch','## Launch → ## Launch checklist'],['Vercel','publishChange','Website / Preview','vercel deploy']].map(([provider,key,target,diff])=>card(h('article',{className:'panel approval','aria-label':t[key]},h('div',{className:'approval-head'},h('h3',null,t[key]),h('span',{className:'status'},provider)),line(provider,target),h('pre',{dir:'ltr'},diff),h('div',{className:'actions'},action('confirm','#result-'+provider,'default'),action('deny','#readonly')))))
    ),
    h('div',{id:'readonly',className:'panel'},h('strong',null,t.readonly),h('p',null,t.agentMessage)),
    ...['Supabase','Notion','Vercel'].map(provider=>card(h('article',{className:'panel result',id:'result-'+provider},h('h3',null,t.resultTitle+' · '+provider),h('p',null,t.resultBody),h(Button,{asChild:true,variant:'link',size:'sm'},h('a',{href:docs[provider],rel:'noreferrer'},t.openResult+' ↗')))))
   )
  ));
 for(const mode of ['light','dark']){
  const file=`${locale}-${mode}.html`;
  const tokens=theme.themeTokensToCssText(theme.resolveThemeTokens(theme.CODEVALANCHE_STUDIO_THEME,mode));
  const html='<!doctype html>'+renderToStaticMarkup(h('html',{lang:locale,dir:locale==='ar'?'rtl':'ltr',className:mode==='dark'?'dark':undefined},h('head',null,h('meta',{charSet:'utf-8'}),h('meta',{name:'viewport',content:'width=device-width, initial-scale=1'}),h('meta',{httpEquiv:'Content-Security-Policy',content:"default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'"}),h('title',null,t.services+' · Codevalanche'),h('link',{rel:'stylesheet',href:'mockup.css'}),h('style',null,tokens)),h('body',null,body)));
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
fs.writeFileSync(path.join(here,'index.html'),`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Codevalanche · Design previews</title><body><h1>Codevalanche · Design previews</h1><p>Static examples. No sign-in, credentials, or service calls.</p><ul>${links}</ul></body></html>\n`);
console.log(`Built ${manifest.pages.length} static pages with shared controls and theme tokens.`);
