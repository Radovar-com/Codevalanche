import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import ts from 'typescript'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'
import { chromium } from '@playwright/test'
import { buildCodevalancheChromiumBundle } from '../_helpers/codevalancheChromiumComponentBundle.mts'

const stage=process.argv[2]
assert.ok(stage==='before'||stage==='after','use before or after')
const migration=JSON.parse(await fs.readFile('audit/ASTRA-111/migration.json','utf8'))
// Each literal is exercised with its original utility and its migrated utility,
// including boundary sizes and paints; application orchestration is not mocked into this proof.
const probes=[...new Map(migration.files.flatMap((f:any)=>f.edits).filter((e:any)=>e.token && !e.before.startsWith('#')).map((e:any)=>[e.before,e])).values()] as any[]
const base='6237a81bef9009c07efe64bdfc8d3ea77d32d7c2'
const globalCss=stage==='before'?execFileSync('git',['show',`${base}:app/globals.css`],{encoding:'utf8'}):await fs.readFile('app/globals.css','utf8')
const candidates=probes.map(p=>stage==='before'?p.before:p.after).join(' ')
const css=(await postcss([tailwind()]).process(globalCss+'\n@source inline('+JSON.stringify(candidates)+');',{from:path.resolve('app/globals.css')})).css
const originalShared:Record<string,string>={}
if(stage==='before')for(const f of migration.files)originalShared[f.path.replace(/\.tsx$/,'')]=ts.transpileModule(execFileSync('git',['show',`${base}:${f.path}`],{encoding:'utf8'}),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,esModuleInterop:true,target:ts.ScriptTarget.ES2022}}).outputText.replace(/require\((["'])(\.[^"']+)\1\)/g,(_all,_quote,spec)=>`require(${JSON.stringify('@/'+path.posix.normalize(path.posix.join(path.posix.dirname(f.path),spec)))})`)
const bundle=await buildCodevalancheChromiumBundle({stubsByModule:originalShared,entry:`
 import React from 'react';import {createRoot} from 'react-dom/client';
 import {Button} from './components/ui/button';import {Switch} from './components/ui/switch';
 import {Input} from './components/ui/input';import {Skeleton} from './components/ui/skeleton';
 import {Select,SelectTrigger,SelectValue,SelectContent,SelectItem} from './components/ui/select';
 import {CodevalancheDesktopPluginIcon} from './app/studio/settings/_components/CodevalancheDesktopPluginIcons';
 import {CodevalancheDesktopLocalAiProducerMark} from './app/studio/settings/_components/CodevalancheDesktopLocalAiProducerMark';
 import {CodevalancheStudioComposerTextarea} from './app/studio/_components/CodevalancheStudioComposerTextarea';
 import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuItem} from './components/ui/dropdown-menu';
 const labels=globalThis.__labels;
 createRoot(document.getElementById('root')).render(<section><h1>{labels.title}</h1><div className="commons">
 <Button>{labels.action}</Button><Button variant="secondary">{labels.cancel}</Button><Button disabled>{labels.action}</Button>
 <Switch aria-label={labels.switch} defaultChecked/><Switch aria-label={labels.switch}/><Input aria-label={labels.input} defaultValue={labels.title}/><Skeleton className="w-20"/>
 <Select defaultValue="first"><SelectTrigger aria-label={labels.select}><SelectValue/></SelectTrigger><SelectContent><SelectItem value="first">{labels.title}</SelectItem></SelectContent></Select>
 <DropdownMenu><DropdownMenuTrigger asChild><Button variant="secondary">{labels.menu}</Button></DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>{labels.action}</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
 </div><CodevalancheStudioComposerTextarea inputRef={React.createRef()} value={labels.title} disabled={false} readOnlyReason={null} label={labels.input} placeholder={labels.input} slashCommandMenuOpen={false} handlersRef={{current:{onChangeAgentPrompt:()=>{},syncAgentPromptFromTextarea:()=>{},setSlashCommandTriggerFromTextarea:()=>{},handlePasteAttachment:()=>{},handleComposerKeyDown:()=>{}}}}/>
 <div className="commons">{['github','figma','google-drive','gmail','vercel','lovable','data-analytics','code-review','frontend-design','deep-research','documents','spreadsheets','presentations','pdf','template-creator','sites','visualize','computer-use','browser','mcp','skill','fallback'].map(id=><CodevalancheDesktopPluginIcon key={id} iconId={id}/>)}</div>
 <div className="commons">{['qwen','deepseek','gemma','other'].map(producer=><CodevalancheDesktopLocalAiProducerMark key={producer} producer={producer} className="h-6 w-6"/>)}</div></section>);requestAnimationFrame(()=>globalThis.__ready=true);
 `})
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true})
const out=`audit/ASTRA-111/screenshots/${stage}`;await fs.mkdir(out,{recursive:true})
const labels:any={en:{title:'Common components',action:'Continue',cancel:'Cancel',switch:'Notifications',input:'Search',select:'Language',menu:'Options'},ro:{title:'Componente comune',action:'Continuă',cancel:'Anulează',switch:'Notificări',input:'Caută',select:'Limba',menu:'Opțiuni'},ar:{title:'المكونات المشتركة',action:'متابعة',cancel:'إلغاء',switch:'الإشعارات',input:'بحث',select:'اللغة',menu:'خيارات'}}
const results:any[]=[]
try {
for(const locale of ['en','ro','ar'])for(const theme of ['light','dark']) {
 const page=await browser.newPage({viewport:{width:1000,height:800},deviceScaleFactor:1,reducedMotion:'reduce'})
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message))
 await page.setContent(`<!doctype html><html lang="${locale}" dir="${locale==='ar'?'rtl':'ltr'}" class="${theme==='dark'?'dark':''}"><head><meta charset="utf-8"></head><body><div id="root"></div><div id="probes"></div></body></html>`)
 await page.addStyleTag({content:css+`\nbody{margin:0;padding:24px;background:var(--ui-bg-page);color:var(--ui-text-primary)}h1{font-size:22px;margin-bottom:16px}.commons{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:24px}.probe-card{position:relative;contain:layout paint;display:inline-block;vertical-align:top;width:225px;height:135px;border:1px solid var(--ui-border-default);padding:12px;overflow:hidden}.sample{background:var(--ui-bg-surface-2);border:1px solid var(--ui-border-default);color:var(--ui-text-primary)}*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}`})
 await page.evaluate(data=>{(globalThis as any).__labels=data},labels[locale]);await page.addScriptTag({content:bundle});await page.waitForFunction(()=>(globalThis as any).__ready===true)
 await page.evaluate(({probes,stage,label})=>{
 const root=document.getElementById('probes')!;
 for(const p of probes){const card=document.createElement('div');card.className='probe-card';const el=document.createElement('div');el.className='sample '+(stage==='before'?p.before:p.after);el.dataset.probe=p.before;el.textContent=label;card.appendChild(el);root.appendChild(card)}
 },{probes,stage,label:labels[locale].title})
 await page.evaluate(({colors,statics,stage,label})=>{
 const root=document.getElementById('probes')!;
 for(const [token,value] of colors){const card=document.createElement('div');card.className='probe-card';const el=document.createElement('div');el.className='sample';el.dataset.probe=token;el.style.backgroundColor=stage==='before'?value:`var(${token})`;el.textContent=label;card.appendChild(el);root.appendChild(card)}
 for(const [i,p] of statics.entries()){if(!p.afterClass)continue;const card=document.createElement('div');card.className='probe-card';const el=document.createElement('div');el.className='sample '+(stage==='after'?p.afterClass:'');el.dataset.probe='static-'+i;if(stage==='before')Object.assign(el.style,p.beforeStyle);el.textContent=label;card.appendChild(el);root.appendChild(card)}
 },{colors:Object.entries(migration.tokens).filter(([,t]:any)=>t.category==='color').map(([k,t]:any)=>[k,t.value]),statics:migration.staticStyles,stage,label:labels[locale].title})
 const switchControl=page.getByRole('switch',{name:labels[locale].switch}).first()
 await switchControl.click();assert.equal(await switchControl.getAttribute('aria-checked'),'false');await switchControl.click()
 await page.getByRole('button',{name:labels[locale].action,exact:true}).first().focus()
 await page.evaluate(({theme,locale})=>{const root=document.documentElement;root.removeAttribute('style');root.classList.toggle('dark',theme==='dark');root.lang=locale;root.dir=locale==='ar'?'rtl':'ltr'}, {theme,locale})
 const paintedTheme=await page.evaluate(()=>({ink:getComputedStyle(document.documentElement).getPropertyValue('--ui-text-primary').trim(),page:getComputedStyle(document.body).backgroundColor}))
 assert.equal(paintedTheme.ink.toLowerCase(),theme==='dark'?'#eef4f5':'#0c1518',`${theme} must really be painted`)
 // Force layout and font completion before saving immutable baseline artifacts.
 await page.evaluate(()=>document.fonts.ready)
 const computed=await page.locator('[data-probe]').evaluateAll(els=>els.map(el=>{const c=getComputedStyle(el);return {probe:(el as HTMLElement).dataset.probe,values:Object.fromEntries(['width','height','min-width','max-width','min-height','max-height','color','background-color','border-radius','box-shadow','font-size','letter-spacing','grid-template-columns','z-index','top','bottom','outline-width','overflow','text-overflow','white-space','display','scrollbar-gutter'].map(k=>[k,c.getPropertyValue(k)]))}}))
 const name=`${locale}-${theme}`
 await page.screenshot({path:`${out}/${name}.png`,fullPage:true})
 await fs.writeFile(`${out}/${name}.json`,JSON.stringify(computed,null,2)+'\n')
 assert.deepEqual(errors,[])
 if(stage==='after') {
  const expected=JSON.parse(await fs.readFile(`audit/ASTRA-111/screenshots/before/${name}.json`,'utf8'));assert.deepEqual(computed,expected,`${name}: computed styles`)
  const before=await fs.readFile(`audit/ASTRA-111/screenshots/before/${name}.png`);const after=await fs.readFile(`${out}/${name}.png`)
  const pixels=await page.evaluate(async({a,b})=>{
   const decode=async(s:string)=>{const img=new Image();img.src='data:image/png;base64,'+s;await img.decode();const canvas=document.createElement('canvas');canvas.width=img.width;canvas.height=img.height;const ctx=canvas.getContext('2d')!;ctx.drawImage(img,0,0);return {width:img.width,height:img.height,data:ctx.getImageData(0,0,img.width,img.height).data}}
   const x=await decode(a),y=await decode(b);let different=0;for(let i=0;i<x.data.length;i+=4)if(x.data.slice(i,i+4).some((v,j)=>v!==y.data[i+j]))different++;return {width:x.width,height:x.height,afterWidth:y.width,afterHeight:y.height,different,total:x.width*x.height}
  },{a:before.toString('base64'),b:after.toString('base64')})
  results.push({locale,theme,...pixels});assert.equal(pixels.different,0,name);assert.equal(pixels.width,pixels.afterWidth);assert.equal(pixels.height,pixels.afterHeight)
 }
 await page.close()
}
if(stage==='after')await fs.writeFile('audit/ASTRA-111/visual-results.json',JSON.stringify(results,null,2)+'\n')
console.log(stage,': six Chromium captures; '+probes.length+' literal probes and real shared controls')
} finally {await browser.close()}
