import assert from 'node:assert/strict'
import test from 'node:test'
import {CODEVALANCHE_SETTINGS_MESSAGES_EN} from '../../lib/localization/bundles/enSettings.ts'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'

test('a saved connection name closes the rename fields though the save changed the connection first',async t=>{
  const {page,errors}=await mountMotionRegression(t,{stubsByModule:{
    'lib/localization/codevalancheSettingsLocalization':`const copy=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};exports.translateCodevalancheSettings=key=>copy[key]??key;exports.translateCodevalancheSettingsMessage=value=>copy[value?.key]??'';exports.formatCodevalancheSettingsRelativeTime=()=>'';exports.formatCodevalancheSettingsDate=()=>'';`,
  },entry:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AiConnectionDetails} from '@/app/studio/settings/_components/AiConnectionDetails';
    const id='cvconn_11111111-1111-4111-8111-111111111111';
    const axis=state=>({state,freshness:'unknown',reason:'owner_observation'});
    const connection=(label,revision)=>({kind:'local',connectionId:id,driverId:'openai-compatible-local',label,configurationRevision:revision,modelReferences:[],
      stateVector:{mutationState:'idle',configuration:axis('saved'),install:axis('unknown'),auth:axis('unknown'),probe:axis('untested'),policy:axis('allowed'),
        catalog:axis('discovered'),role:axis('not_qualified'),credential:{saved:axis('saved'),loaded:axis('unknown')},observedAt:'2026-12-23T00:00:00.000Z'}});
    function App(){
      const [entry,setEntry]=React.useState(connection('Old name','r1'));
      const actions=[
        {id:'rename',connectionId:id,label:{key:'settings.aiConnections.rename'},applies:'now',input:'label',initialValue:entry.label,run:async value=>{
          setEntry(connection(value,'r2'));
          await new Promise(resolve=>setTimeout(resolve,50));
          return {state:'succeeded',connectionId:id}}},
        {id:'delete',connectionId:id,label:{key:'settings.aiConnections.remove'},applies:'now',input:'none',run:async()=>({state:'succeeded',connectionId:id})}];
      return <AiConnectionDetails entry={entry} display={{methodLabel:'Local'}} actions={actions} operations={[]} modelsContent={<p/>}/>;
    }
    createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
  `})
  await page.locator('h2').waitFor()
  await page.getByTestId('ai-connection-primary-status').locator('h2 + button').click()
  await page.locator('form input').fill('New name')
  await page.locator('form button[type=submit]').click()
  await page.locator('h2').filter({hasText:'New name'}).waitFor()
  assert.equal(await page.locator('h2').first().innerText(),'New name','the name is back in the header')
  assert.equal(await page.locator('[data-action-id=delete]').count(),1,'and so is Delete')
  assert.equal(await page.locator('[data-action-id=rename]').count(),0)
  assert.deepEqual(errors,[])
})
