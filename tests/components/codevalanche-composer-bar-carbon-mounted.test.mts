import assert from 'node:assert/strict'
import test from 'node:test'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'

// Carbon composer bottom bar (Maintainer, 25 Nov 2026: "de ce nu bagam si selectorul"):
// Fast is a bolt at the end of the effort header's line (27 Dec 2026, a labelled pill before), and a permission's check
// sits right after the name it confirms, never in a column of its own.
const common={
  'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";exports.readCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";',
}

test('Carbon effort: Fast is a bolt on the same line as the effort level, inside the panel',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:common,entry:`import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioEffortPicker as Picker} from '@/app/studio/_components/CodevalancheStudioEffortPicker';
  function Probe(){const[level,setLevel]=React.useState('medium'),[fast,setFast]=React.useState(false);return <div data-studio-viewport style={{padding:'360px 40px 40px 300px'}}><div style={{position:'relative',display:'inline-block'}}><Picker levels={['low','medium','high']} selected={level} model={null} onSelect={setLevel} fastMode={{available:true,bindingKey:'b',capability:{parameterName:'serviceTierForTurn',parameterValue:'priority'}}} fastModeEnabled={fast} onFastModeChange={setFast}/></div></div>};createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`})
  await page.getByTestId('codevalanche-effort-picker').click()
  const panel=page.getByTestId('codevalanche-effort-picker-panel')
  await panel.waitFor()
  const range=panel.getByRole('slider')
  assert.equal(await range.getAttribute('data-slot'),'range','reasoning uses the shared input without an extra wrapper')
  assert.equal(await range.getAttribute('type'),'range')
  const pill=page.getByTestId('codevalanche-fast-mode-toggle')
  assert.equal((await pill.innerText()).trim(),'')
  assert.equal(await pill.getAttribute('aria-label'),'Fast mode','the bolt has a name for a screen reader')
  assert.equal(await pill.getAttribute('title'),'Fast mode','and on hover')
  const geometry=await page.evaluate(()=>{
    const panel=document.querySelector('[data-testid="codevalanche-effort-picker-panel"]')!.getBoundingClientRect()
    const pill=document.querySelector('[data-testid="codevalanche-fast-mode-toggle"]')!.getBoundingClientRect()
    const header=document.querySelector('[data-testid="codevalanche-effort-picker-header"]')
    const level=header?.querySelector('.font-semibold')?.getBoundingClientRect() ?? null
    return {panel:{l:panel.left,r:panel.right,t:panel.top,b:panel.bottom},pill:{l:pill.left,r:pill.right,t:pill.top,b:pill.bottom,cy:(pill.top+pill.bottom)/2},level:level&&{cy:(level.top+level.bottom)/2,r:level.right},inHeader:!!header?.contains(document.querySelector('[data-testid="codevalanche-fast-mode-toggle"]'))}
  })
  assert.equal(geometry.inHeader,true,'Fast sits in the header row, not pinned in a corner')
  assert.ok(geometry.level,'the level read-out is in the header')
  assert.ok(Math.abs(geometry.level!.cy-geometry.pill.cy)<=4,`Fast and the level share one line (${geometry.level!.cy} vs ${geometry.pill.cy})`)
  assert.ok(geometry.pill.l>=geometry.level!.r,'Fast comes after the level, never over it')
  assert.ok(geometry.pill.l>=geometry.panel.l&&geometry.pill.r<=geometry.panel.r&&geometry.pill.t>=geometry.panel.t&&geometry.pill.b<=geometry.panel.b,'the bolt stays inside the panel')
  await pill.click()
  assert.equal(await pill.getAttribute('aria-checked'),'true')
})

test('Carbon permissions: the check sits right after the selected mode name, on its line',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:common,entry:`import React from 'react';import {createRoot} from 'react-dom/client';import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';
  const catalog={harnessId:'codex',providerSupported:true,profiles:[':read-only',':workspace',':danger-full-access'].map(id=>({id,description:null,allowed:true}))};
  function Probe(){const[value,setValue]=React.useState({contractId:'codex',value:':workspace',native:{permissions:':workspace'}});return <div data-studio-viewport style={{padding:'300px 40px 40px'}}><Picker harnessId="codex" catalog={catalog} value={value} policyReady={true} preferredProfileId={null} vocabulary={null} side="bottom" onChange={setValue}/></div>};createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`})
  await page.getByTestId('codevalanche-native-permission-picker').press('Enter')
  const selected=page.getByRole('menuitemradio').and(page.locator('[aria-checked="true"]'))
  assert.equal(await selected.count(),1)
  const geometry=await selected.evaluate(row=>{
    const check=row.querySelector('[data-app-icon="Check"]')!.getBoundingClientRect()
    const label=row.querySelector('.font-medium')!.getBoundingClientRect()
    const rowBox=row.getBoundingClientRect()
    return {gap:check.left-label.right,checkCy:(check.top+check.bottom)/2,labelCy:(label.top+label.bottom)/2,checkRight:check.right,rowRight:rowBox.right}
  })
  assert.ok(geometry.gap>=0&&geometry.gap<=12,`the check follows the name (gap ${geometry.gap}px)`)
  assert.ok(Math.abs(geometry.checkCy-geometry.labelCy)<=3,'the check is on the name line')
  assert.ok(geometry.rowRight-geometry.checkRight>24,'no empty end column holds the check')
})
