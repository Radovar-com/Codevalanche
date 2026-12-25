import assert from 'node:assert/strict'
import test from 'node:test'
import {CODEVALANCHE_SETTINGS_MESSAGES_EN} from '../../lib/localization/bundles/enSettings.ts'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'

test('native authentication not observed remains distinct from an explicit signed-out result',async t=>{
  const {page,errors}=await mountMotionRegression(t,{stubsByModule:{
    'lib/localization/codevalancheSettingsLocalization':`const copy=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};exports.translateCodevalancheSettings=key=>copy[key]??key;exports.formatCodevalancheSettingsRelativeTime=()=>'';`,
  },entry:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AiConnectionState,aiConnectionStatus} from '@/app/studio/settings/_components/aiConnectionsPresentation';
    const axis=state=>({state,freshness:'unknown',reason:'owner_observation'});
    const cases=[['unobserved','unknown','untested','unknown'],['inconclusive','unknown','inconclusive','unknown'],
      ['checking','pending','checking','unknown'],['signed-in','authenticated','verified','unknown'],
      ['signed-out','missing','failed','unknown'],['expired','expired','failed','unknown'],['installed','unknown','inconclusive','installed']];
    const rows=['native_account','managed_account'].flatMap(kind=>['codex','anthropic-cli'].flatMap(driver=>cases.map(([name,auth,probe,install])=>({name:kind+'-'+driver+'-'+name,
      entry:{kind,connectionId:'cvconn_11111111-1111-4111-8111-111111111111',driverId:driver,
        stateVector:{mutationState:'idle',configuration:axis('saved'),install:axis(install),auth:axis(auth),probe:axis(probe),
          policy:axis('unknown'),catalog:axis('fallback'),role:axis('not_qualified'),
          credential:{saved:axis('unknown'),loaded:axis('unknown')},observedAt:'2026-11-07T00:00:00.000Z'}}}))));
    window.__nativeAuthBefore=JSON.stringify(rows);
    createRoot(document.getElementById('root')).render(<main>{rows.map(({name,entry})=><section key={name} data-testid={name}>
      <output>{aiConnectionStatus(entry)}</output><AiConnectionState entry={entry}/>
      <span data-testid='first-reading'>{aiConnectionStatus(entry,true)}</span></section>)}</main>);
    window.__nativeAuthUnchanged=JSON.stringify(rows)===window.__nativeAuthBefore;window.__ready=true;
  `})
  for(const kind of ['native_account','managed_account']) for(const driver of ['codex','anthropic-cli']) for(const [name,expected,first] of [
    // 1.1.69.7 live: a check under way reads "Checking", and so does an account while the page's first
    // reading of it runs (`first`); once read, an unknown sign-in is still "Not observed".
    ['unobserved','Not observed','Checking'],['inconclusive','Not observed','Checking'],['checking','Checking','Checking'],['signed-in','Signed in','Signed in'],
    ['signed-out','Not signed in','Not signed in'],['expired','Not signed in','Not signed in'],['installed','Installed','Installed'],
  ]) {
    const row=page.getByTestId(kind+'-'+driver+'-'+name)
    assert.equal(await row.locator('output').innerText(),expected,kind+' '+driver+' '+name)
    assert.equal(await row.getByTestId('ai-connection-state').innerText(),expected)
    assert.equal(await row.getByTestId('first-reading').innerText(),first,kind+' '+driver+' '+name+' first reading')
  }
  assert.equal(await page.evaluate(()=>(window as unknown as {__nativeAuthUnchanged:boolean}).__nativeAuthUnchanged),true,'presentation never changes authentication evidence')
  assert.deepEqual(errors,[])
})

test('a local server reads connected while it answers and never asks for a sign-in',async t=>{
  const {page,errors}=await mountMotionRegression(t,{stubsByModule:{
    'lib/localization/codevalancheSettingsLocalization':`const copy=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};exports.translateCodevalancheSettings=key=>copy[key]??key;exports.formatCodevalancheSettingsRelativeTime=()=>'';`,
  },entry:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {aiConnectionConfirmed,aiConnectionStatus} from '@/app/studio/settings/_components/aiConnectionsPresentation';
    const axis=state=>({state,freshness:'unknown',reason:'owner_observation'});
    const rows=['discovered','stale','not_loaded'].map(catalog=>({catalog,entry:{kind:'local',connectionId:'cvconn_11111111-1111-4111-8111-111111111111',driverId:'lmstudio',
      stateVector:{mutationState:'idle',configuration:axis('saved'),install:axis('unknown'),auth:axis('unknown'),probe:axis('untested'),policy:axis('allowed'),
        catalog:axis(catalog),role:axis('not_qualified'),credential:{saved:axis('saved'),loaded:axis('unknown')},observedAt:'2026-12-23T00:00:00.000Z'}}}));
    createRoot(document.getElementById('root')).render(<main>{rows.map(({catalog,entry})=><output key={catalog} data-testid={catalog}>{aiConnectionStatus(entry)+' '+aiConnectionConfirmed(entry)}</output>)}</main>);
    window.__ready=true;
  `})
  assert.equal(await page.getByTestId('discovered').innerText(),'Connected true')
  assert.equal(await page.getByTestId('stale').innerText(),'Not connected false','the server stopped answering')
  assert.equal(await page.getByTestId('not_loaded').innerText(),'Not connected false','it never answered')
  assert.deepEqual(errors,[])
})
