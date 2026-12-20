import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import ts from 'typescript'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'

const common={
  'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";exports.readCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";',
}
const checkIcon='svg[data-app-icon="Check"]'

test('actual native report hydrates an explicit picker without erasing newer next-turn intent',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:common,entry:`import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';
  const catalog={harnessId:'codex',providerSupported:true,profiles:[':workspace',':danger-full-access'].map(id=>({id,description:null,allowed:true}))};
  function Probe(){const[pending,setPending]=React.useState(false);window.__pendingPermission=setPending;return <Picker harnessId="codex" catalog={catalog} value={{contractId:'codex',value:':danger-full-access',native:{permissions:':danger-full-access'}}} policyReady={true} preferredProfileId={null} vocabulary={null} hasPendingSelection={pending} reportedMode={{harnessId:'codex',modeId:':workspace',approvalPolicy:'on-request',approvalsReviewer:'user'}} onChange={()=>{}}/>};createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`})
  const trigger=page.getByTestId('codevalanche-native-permission-picker')
  assert.equal(await trigger.getAttribute('data-permission-mode'),':workspace','confirmed run mode must override the pre-run explicit selection')
  await page.evaluate(()=>(window as any).__pendingPermission(true))
  await page.waitForFunction(()=>document.querySelector('[data-testid="codevalanche-native-permission-picker"]')?.getAttribute('data-permission-mode')===':danger-full-access')
  await trigger.press('Enter')
  assert.deepEqual(await page.locator('[role="menuitemradio"][aria-checked="true"]').evaluateAll(rows=>rows.map(row=>row.getAttribute('data-permission-mode'))),[':danger-full-access'])
})

test('shared radio reserves padding for its end check while the custom indicator owns only its slot',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:common,entry:`import React from 'react';import {createRoot} from 'react-dom/client';import * as M from '@/components/ui/dropdown-menu';
  const Indicator=M.DropdownMenuItemIndicator??(props=>props.children);
  function Probe(){const[value,setValue]=React.useState('a');return <div data-studio-viewport style={{padding:40}}><M.DropdownMenu><M.DropdownMenuTrigger>Radio options</M.DropdownMenuTrigger><M.DropdownMenuContent><M.DropdownMenuRadioGroup value={value} onValueChange={setValue}><M.DropdownMenuRadioItem value="a" data-testid="default">Default Alpha</M.DropdownMenuRadioItem><M.DropdownMenuRadioItem value="b" indicator="custom" data-testid="rich" className="min-h-10 items-start px-3 py-2"><svg className="size-4"/><span>Rich Beta</span><span data-testid="end-slot" className="ms-auto flex size-4"><Indicator><svg data-testid="check" className="size-3.5"/></Indicator></span><span data-testid="hotkey">2</span></M.DropdownMenuRadioItem></M.DropdownMenuRadioGroup></M.DropdownMenuContent></M.DropdownMenu></div>};createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`});
  await page.getByRole('button',{name:'Radio options'}).press('Enter')
  const defaultRow=page.getByTestId('default'),rich=page.getByTestId('rich')
  assert.deepEqual(await defaultRow.evaluate(el=>{const style=getComputedStyle(el);return [style.paddingInlineStart,style.paddingInlineEnd]}),['12px','32px'])
  const defaultCheck=defaultRow.locator(checkIcon)
  assert.equal(await defaultCheck.count(),1)
  assert.equal(await defaultCheck.evaluate(el=>Math.round(el.closest('[role="menuitemradio"]')!.getBoundingClientRect().right-el.getBoundingClientRect().right)),12,'the shared check is at the inline end')
  // One scale (16 Nov 2026): menu rows are the 32 control (were 36).
  assert.equal(await defaultRow.evaluate(el=>el.offsetHeight),32)
  // One scale (16 Nov 2026): the rich row of this probe carries the picker's own inset, px-3 py-2 (12 px). Its old
  // px-2.5 py-1.5 is no longer used by any product file, so those classes are not in the compiled stylesheet any more.
  assert.deepEqual(await rich.evaluate(el=>{const style=getComputedStyle(el);return [style.paddingInlineStart,style.paddingInlineEnd]}),['12px','12px'],'the custom row does not reserve a second indicator slot')
  assert.equal(await rich.locator(checkIcon).count(),0)
  assert.equal(await rich.getByTestId('end-slot').evaluate(el=>el.offsetWidth),16)
  assert.equal(await rich.getByTestId('check').count(),0)
  await rich.press('Enter');await page.getByRole('menu').waitFor({state:'hidden'})
  await page.getByRole('button',{name:'Radio options'}).press('Enter')
  assert.equal(await rich.getByTestId('check').count(),1)
  assert.equal(await rich.locator(checkIcon).count(),0)
  assert.equal(await defaultCheck.count(),0)
})

test('real permission picker keeps catalog safety, hotkeys, explicit null and per-instance description relations',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:common,entry:`import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';import {readCodevalancheStudioNativePermissionCatalog} from '@/app/studio/_components/codevalancheStudioNativePermissionModel';
  const catalog=readCodevalancheStudioNativePermissionCatalog({ok:true,harnessId:'claude-code',providerSupported:true,profiles:['manual','dontAsk','auto','acceptEdits','plan','bypassPermissions'].map(id=>({id,allowed:true,description:null}))});
  function Probe(){const[value,setValue]=React.useState(null),[ready,setReady]=React.useState(true),[calls,setCalls]=React.useState([]);window.__permissionReady=setReady;return <div data-studio-viewport style={{padding:'300px 40px 40px'}}><section data-testid="primary"><Picker harnessId="claude-code" catalog={catalog} value={value} policyReady={ready} preferredProfileId={null} vocabulary={null} unselectedLabel="Choose a mode" side="bottom" onChange={p=>{setValue(p);setCalls(c=>[...c,p])}}/></section><section data-testid="secondary"><Picker harnessId="claude-code" catalog={catalog} value={null} policyReady={true} preferredProfileId={null} vocabulary={null} side="bottom" onChange={()=>{}}/></section><output data-testid="calls">{JSON.stringify(calls)}</output></div>};createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`});
  const primary=page.getByTestId('primary').getByRole('button'),secondary=page.getByTestId('secondary').getByRole('button')
  await primary.press('Enter')
  // Owner, 11 Oct 2026: exactly Claude Code's five modes, nothing of Codevalanche's; Manual is row 2.
  assert.equal(await page.getByRole('menuitemradio').count(),5)
  assert.equal(await page.getByTestId('codevalanche-native-permission-hotkey').count(),0)
  assert.equal(await page.getByRole('menuitemradio').filter({has:page.locator('[data-state="checked"]')}).count(),0)
  assert.equal(await page.locator('[data-permission-mode="dontAsk"][role="menuitemradio"]').count(),0)
  const firstIds=await page.getByRole('menuitemradio').evaluateAll(es=>es.map(e=>e.getAttribute('aria-describedby')))
  assert.equal(await page.getByRole('menuitemradio').evaluateAll(es=>es.every(e=>e.parentElement.contains(document.getElementById(e.getAttribute('aria-describedby'))))),true)
  await page.getByRole('menu').press('2');await page.getByRole('menu').waitFor({state:'hidden'})
  assert.deepEqual(JSON.parse(await page.getByTestId('calls').innerText()),[{contractId:'claude-code',value:'manual',native:{permissionMode:'manual'}}])
  await primary.press('Enter')
  const selected=page.getByRole('menuitemradio').and(page.locator('[aria-checked="true"]'))
  assert.equal(await selected.count(),1)
  assert.equal(await selected.getAttribute('data-permission-mode'),'manual')
  assert.equal(await selected.locator(`[data-slot="dropdown-menu-item-indicator"] ${checkIcon}`).count(),1)
  await page.getByRole('menu').press('Escape');await page.getByRole('menu').waitFor({state:'hidden'})
  await secondary.press('Enter');const secondIds=await page.getByRole('menuitemradio').evaluateAll(es=>es.map(e=>e.getAttribute('aria-describedby')))
  assert.equal(firstIds.some(id=>secondIds.includes(id)),false,'separate picker instances must not reuse description IDs')
  await page.getByRole('menu').press('Escape');await page.getByRole('menu').waitFor({state:'hidden'})
  assert.equal(await secondary.evaluate(el=>document.activeElement===el),true)
  await page.evaluate(()=>window.__permissionReady(false));assert.equal(await primary.isDisabled(),true)
  assert.equal(JSON.parse(await page.getByTestId('calls').innerText()).length,1)
})

declare global {var __permissionReady:(ready:boolean)=>void}

test('permission shared adoption preserves the rendered baseline trigger and rich row geometry',async t=>{
  const file='app/studio/_components/CodevalancheStudioNativePermissionPicker.tsx'
  // The mandated product baseline is 1.1.21: trigger 136×32, rows 242×83/67/83 match exactly.
  const old=execFileSync('git',['show',`d7bf992f5:${file}`],{encoding:'utf8'})
  const oldModule=ts.transpileModule(old,{fileName:file,compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText.replace(/require\((['"])(\.[^'"]+)\1\)/gu,(_match,quote,relative)=>`require(${quote}@/${path.posix.normalize(path.posix.join('app/studio/_components',relative))}${quote})`)
  const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';import {readCodevalancheStudioNativePermissionCatalog} from '@/app/studio/_components/codevalancheStudioNativePermissionModel';const catalog=readCodevalancheStudioNativePermissionCatalog({ok:true,harnessId:'codex',providerSupported:true,profiles:[':read-only',':workspace',':danger-full-access'].map(id=>({id,description:null,allowed:true}))});createRoot(document.getElementById('root')).render(<div data-studio-viewport style={{padding:40}}><Picker harnessId="codex" catalog={catalog} value={{contractId:'codex',value:':workspace',native:{permissions:':workspace'}}} policyReady={true} preferredProfileId={null} vocabulary={null} side="bottom" onChange={()=>{}}/></div>);window.__ready=true;`
  const probes=[]
  for(const baseline of [true,false]){
    // The baseline file brings its own utilities (`size-3.5`, `size-3`), which no current source spells since the
    // one scale (16 Nov 2026): compile them for the baseline mount, as the shell conformance test does.
    const {page}=await mountMotionRegression(t,{entry,stubsByModule:{...common,...(baseline?{[file.replace('.tsx','')]:oldModule}:{})}},baseline?{baselineUtilities:{sha:'d7bf992f5',files:[file]}}:{})
    const trigger=page.getByTestId('codevalanche-native-permission-picker')
    const triggerGeometry=await trigger.evaluate(el=>({width:el.offsetWidth,height:el.offsetHeight,padding:getComputedStyle(el).padding,font:getComputedStyle(el).fontSize,svg:[...el.querySelectorAll('svg')].map(s=>getComputedStyle(s).width)}))
    await trigger.press('Enter')
    const geometry=await page.getByRole('menuitemradio').evaluateAll(es=>es.map(el=>{const meta=document.getElementById(el.getAttribute('aria-describedby')!)!,metaLine=parseFloat(getComputedStyle(meta).lineHeight);return {width:el.offsetWidth,height:el.offsetHeight,padding:getComputedStyle(el).padding,font:getComputedStyle(el).fontSize,svg:[...el.querySelectorAll('svg')].map(s=>getComputedStyle(s).width),meta:{font:getComputedStyle(meta).fontSize,line:metaLine,lines:Math.round(meta.offsetHeight/metaLine)}}}))
    probes.push({trigger:triggerGeometry,rows:geometry})
  }
  // One scale (16 Nov 2026): the trigger's two icons are the 16 icon step (were 14 and 12), so the trigger is
  // exactly 2 + 4 = 6px wider and nothing else; a row's text is the 13/20 label role (was the inherited 14), and
  // its description line the 12/18 caption role (was 12/16).
  // Those measures are pinned by number below; everything else still equals the baseline.
  t.diagnostic(`permission geometry baseline/current: ${JSON.stringify(probes)}`)
  const withoutScale=(probe:any)=>({trigger:{...probe.trigger,width:undefined,svg:undefined},rows:probe.rows.map((row:any)=>({...row,font:undefined,height:undefined,width:undefined,meta:{...row.meta,line:undefined,lines:undefined}}))})
  assert.deepEqual(withoutScale(probes[1]),withoutScale(probes[0]),'the tighter panel retains row typography and padding')
  assert.deepEqual(probes[0].trigger.svg,['14px','12px'],'the baseline trigger icons, as 1.1.21 drew them')
  assert.deepEqual(probes[1].trigger.svg,['16px','16px'],'the trigger icons on the scale')
  assert.equal(probes[1].trigger.width-probes[0].trigger.width,6,'the trigger grows by its icons only')
  assert.deepEqual(probes[1].rows.map((row:any)=>row.font),['13px','13px','13px'],'the rows on the 13 label role')
  // A row's description is the 12/18 caption role (was 12 on a 16px leading-4 line): with the same number of
  // wrapped lines, the row grows by 2px per line and by nothing else.
  assert.deepEqual(probes[0].rows.map((row:any)=>row.meta.line),[16,16,16],'the baseline description lines')
  assert.deepEqual(probes[1].rows.map((row:any)=>row.meta.line),[18,18,18],'the description lines on the scale')
  assert.ok(probes[1].rows.every((row:any,index:number)=>row.width<probes[0].rows[index].width&&row.height>=40),'rows are narrower and descriptions can wrap without losing the click target')
})

test('permission loading uses the canonical spinner and names the actual ZCode harness',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:common,entry:`import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';createRoot(document.getElementById('root')).render(<Picker harnessId="zcode" catalog={null} value={null} policyReady={false} preferredProfileId={null} vocabulary={null} discoveryStatus="loading" onChange={()=>{}}/>);window.__ready=true;`})
  const trigger=page.getByTestId('codevalanche-native-permission-picker')
  assert.match(await trigger.getAttribute('aria-label')??'',/^ZCode\b/u)
  assert.equal(await trigger.isDisabled(),true)
  assert.equal(await trigger.locator('svg.lucide-loader-circle.cv-permission-loading').count(),1)
  // One scale (16 Nov 2026): the spinner is the 16 icon step (was size-3.5 = 14).
  assert.equal(await trigger.locator('svg').evaluate(el=>getComputedStyle(el).width),'16px')
})
