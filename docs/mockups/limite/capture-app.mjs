// Astra 85: captures of the REAL Settings → Limits section (not the mockup),
// en/ro/ar × light/dark, with illustrative readings passed as a fixed answer.
// Same checks as capture.mjs: no disabled controls, no accordions, no
// horizontal overflow, no outside requests, axe WCAG 2.1 AA.
// Usage, from the repository root: node docs/mockups/limite/capture-app.mjs
import fs from 'node:fs';
import path from 'node:path';
import Module, {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import {chromium} from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../../..');
const out=path.join(root,'audit/ASTRA-85/aplicatie');
fs.mkdirSync(out,{recursive:true});
const require=createRequire(import.meta.url);
const resolve=Module._resolveFilename;
let active=null;
const RUNTIME=path.join(root,'lib/localization/codevalancheLocalizationRuntime.ts');
Module._resolveFilename=function(name,parent,...args){
  if(name.startsWith('@/'))name=path.join(root,name.slice(2));
  const resolved=resolve.call(this,name,parent,...args);
  return resolved;
};
for(const ext of ['.ts','.tsx'])Module._extensions[ext]=(module,file)=>{
  if(file===RUNTIME){module.exports={useCodevalancheLocalization:()=>active};return;}
  const source=fs.readFileSync(file,'utf8');
  module._compile(ts.transpileModule(source,{fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,file);
};
const React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');
const {createCodevalancheTranslator}=require('../../../lib/localization/codevalancheLocaleMessages.ts');
const {loadCodevalancheLocaleBundle}=require('../../../lib/localization/codevalancheLocaleBundleRegistry.ts');
const theme=require('../../../lib/ui/theme-tokens.ts');
const {CodevalancheDesktopSettingsLimitsSection}=require('../../../app/studio/settings/_components/CodevalancheDesktopSettingsLimitsSection.tsx');

const NOW=Date.UTC(2026,9,27,10,0);
const at=hours=>Math.floor((NOW+hours*3_600_000)/1000);
const scenes={
  limits:{
    providers:{
      codex:{rateLimitWindows:[{windowName:'primary',windowMinutes:300,resetsAt:at(4.5),usedPercent:38,observedAt:NOW-120_000},{windowName:'secondary',windowMinutes:10080,resetsAt:at(143),usedPercent:19,observedAt:NOW-120_000}]},
      'anthropic-cli':{rateLimitWindows:[{windowName:'five_hour',resetsAt:at(7),usedPercent:86,observedAt:NOW-540_000},{windowName:'seven_day',resetsAt:at(49),usedPercent:45,observedAt:NOW-3*3_600_000}]},
    },
    codexResetCredits:{availableCount:2,expiresAt:[at(24*7),at(24*12)],observedAt:NOW-120_000},
  },
  unknown:{providers:{}},
};
const html=[];
for(const locale of ['en','ro','ar']){
  await loadCodevalancheLocaleBundle(locale);
  const translator=createCodevalancheTranslator(locale);
  active={translator,presentation:{locale,timeFormat:'24-hour',timeZone:'UTC'}};
  for(const [scene,answer] of Object.entries(scenes)){
    const body=renderToStaticMarkup(React.createElement(CodevalancheDesktopSettingsLimitsSection,{answer,nowMs:NOW}));
    for(const mode of ['light','dark']){
      const tokens=theme.themeTokensToCssText(theme.resolveThemeTokens(theme.CODEVALANCHE_STUDIO_THEME,mode));
      html.push({file:`${locale}-${mode}-${scene}.png`,page:`<!doctype html><html lang="${locale}" dir="${locale==='ar'?'rtl':'ltr'}" class="${mode==='dark'?'dark':''}"><head><meta charset="utf-8"><title>Limits</title><link rel="stylesheet" href="app.css"><style>${tokens}</style></head><body style="margin:0;background:var(--ui-bg-page);color:var(--ui-text-primary);font-family:var(--font-sans)"><main style="max-width:960px;padding:28px 40px">${body}</main></body></html>`});
    }
  }
}
const tmp=fs.mkdtempSync(path.join(here,'.cap-'));
try{
  for(const entry of html)fs.writeFileSync(path.join(tmp,entry.file.replace('.png','.html')),entry.page);
  const globals=fs.readFileSync(path.join(root,'app/globals.css'),'utf8').replace(/^@import[^;]+;/gm,'');
  const rel=p=>path.relative(tmp,path.join(root,p));
  const sources=['app/studio/settings/_components/CodevalancheDesktopSettingsLimitsSection.tsx','components/ui/button.tsx','lib/ui/settings-layout-styles.ts'].map(p=>`@source "${rel(p)}";`).join('\n');
  const css=await postcss([tailwind({base:tmp})]).process(`@import "tailwindcss" source(none);\n${sources}\n${globals}`,{from:path.join(tmp,'source.css')});
  fs.writeFileSync(path.join(tmp,'app.css'),css.css);
  const browser=await chromium.launch({headless:true});
  const report={viewport:{width:1280,height:900},pages:[]};
  try{
    for(const entry of html){
      const context=await browser.newContext({viewport:report.viewport,reducedMotion:'reduce'});
      const page=await context.newPage();
      const requests=[];const errors=[];
      page.on('request',r=>{if(!r.url().startsWith('file://'))requests.push(r.url())});
      page.on('pageerror',e=>errors.push(e.message));
      await page.goto(pathToFileURL(path.join(tmp,entry.file.replace('.png','.html'))).href);
      const checks=await page.evaluate(()=>({
        overflow:document.documentElement.scrollWidth>innerWidth,
        disabledOrAccordion:document.querySelectorAll('[disabled],[aria-disabled="true"],details,summary').length,
      }));
      const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
      await page.locator('[data-testid="settings-limits"]').screenshot({path:path.join(out,entry.file)});
      const sha256=createHash('sha256').update(fs.readFileSync(path.join(out,entry.file))).digest('hex');
      report.pages.push({file:entry.file,...checks,errors,requests,sha256,accessibilityViolations:axe.violations.map(x=>({id:x.id,impact:x.impact,nodes:x.nodes.map(n=>n.target)}))});
      await context.close();
    }
  }finally{await browser.close();}
  fs.writeFileSync(path.join(out,'verificari.json'),JSON.stringify(report,null,2)+'\n');
  const bad=report.pages.filter(p=>p.overflow||p.disabledOrAccordion||p.errors.length||p.requests.length||p.accessibilityViolations.length);
  console.log(`${report.pages.length} captures, ${bad.length} with findings`);
  if(bad.length){console.log(JSON.stringify(bad,null,2));process.exitCode=1;}
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
