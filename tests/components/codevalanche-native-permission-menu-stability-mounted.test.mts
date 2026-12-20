import assert from 'node:assert/strict'
import test from 'node:test'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'

const common={
  'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>"ltr";exports.readCodevalancheTextDirection=()=>"ltr";',
}

for(const [harness,full,ask,profiles] of [
  ['codex',':danger-full-access',':read-only',[':read-only',':workspace',':danger-full-access']],
  ['claude-code','bypassPermissions','manual',['auto','manual','acceptEdits','plan','bypassPermissions']],
] as const) test(`${harness} permission menu accepts an immediate second choice during close motion`,async t=>{
  const {page,errors}=await mountMotionRegression(t,{stubsByModule:common,entry:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {CodevalancheStudioNativePermissionPicker as Picker} from '@/app/studio/_components/CodevalancheStudioNativePermissionPicker';
    const harness=${JSON.stringify(harness)};
    const catalog={harnessId:harness,providerSupported:true,profiles:${JSON.stringify(profiles)}.map(id=>({id,description:null,allowed:true}))};
    function Probe(){const[value,setValue]=React.useState(null),[calls,setCalls]=React.useState([]),[outside,setOutside]=React.useState(0);return <div data-studio-viewport style={{padding:'400px 40px 40px'}}>
      <Picker harnessId={harness} catalog={catalog} value={value} policyReady={true} discoveryStatus="ready" vocabulary={null} preferredProfileId={null}
        harnessModeState={{mode:null,status:'ready'}} onChange={p=>{setValue(p);setCalls(previous=>[...previous,p.value])}}/>
      <output data-testid="selected-permission">{value?.value??''}</output>
      <output data-testid="permission-calls">{JSON.stringify(calls)}</output>
      <button data-testid="outside" style={{position:'absolute',top:600,left:600}} onClick={()=>setOutside(count=>count+1)}>Outside {outside}</button></div>}
    createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;
  `})
  const trigger=page.getByTestId('codevalanche-native-permission-picker')
  await trigger.click()
  await page.getByTestId('playlist-permission-'+full).click()
  assert.equal(await trigger.getAttribute('data-permission-mode'),full)
  assert.equal(await trigger.getAttribute('aria-expanded'),'false','selection closes the menu before its close motion finishes')
  await trigger.click()
  await page.getByTestId('playlist-permission-'+ask).click({timeout:3000})
  assert.equal(await trigger.getAttribute('data-permission-mode'),ask)
  assert.equal(await page.getByTestId('selected-permission').innerText(),ask)
  await page.getByRole('menu').waitFor({state:'hidden'})
  await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-testid="codevalanche-native-permission-picker"]'))
  assert.deepEqual(JSON.parse(await page.getByTestId('permission-calls').innerText()),[full,ask],'each selected item changes permission exactly once')

  await trigger.click()
  await page.getByRole('menu').press('Escape')
  await page.getByRole('menu').waitFor({state:'hidden'})
  await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-testid="codevalanche-native-permission-picker"]'))
  assert.equal(await trigger.getAttribute('aria-expanded'),'false','Escape closes and restores focus')

  await trigger.click()
  await page.getByTestId('outside').click()
  await page.getByRole('menu').waitFor({state:'hidden'})
  assert.equal(await trigger.getAttribute('aria-expanded'),'false','a genuine outside click still dismisses')
  assert.equal(await page.getByTestId('outside').innerText(),'Outside 1','outside clicks still reach their action')
  assert.equal(await page.getByTestId('outside').evaluate(el=>document.activeElement===el),true,'outside dismissal does not steal focus')
  assert.deepEqual(JSON.parse(await page.getByTestId('permission-calls').innerText()),[full,ask],'dismissal never selects a permission')
  assert.deepEqual(errors,[])
})
