import assert from 'node:assert/strict'
import test from 'node:test'
import {CODEVALANCHE_SETTINGS_MESSAGES_EN} from '../helpers/localizedTexts.mts'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'

test('a server address that is not on this PC is explained beside the field and is not lost',async t=>{
  const {page,errors}=await mountMotionRegression(t,{stubsByModule:{
    'lib/localization/codevalancheSettingsLocalization':`const copy=${JSON.stringify(CODEVALANCHE_SETTINGS_MESSAGES_EN)};exports.translateCodevalancheSettings=key=>copy[key]??key;exports.translateCodevalancheSettingsMessage=value=>copy[value?.key]??'';`,
  },entry:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AiConnectionActionFields,AiConnectionConnectFields} from '@/app/studio/settings/_components/AiConnectionFields';
    window.__sent=[];
    createRoot(document.getElementById('root')).render(<main>
      <section data-testid='add'><AiConnectionConnectFields offer={{id:'x',driverId:'openai-compatible-local',title:'Local',method:'local',requiresEndpoint:true}} onSubmit={value=>window.__sent.push(value.endpoint)}/></section>
      <section data-testid='edit'><AiConnectionActionFields action={{id:'configure-local',input:'endpoint',initialValue:'http://127.0.0.1:8000/v1'}} onSubmit={value=>window.__sent.push(value)} onCancel={()=>{}}/></section>
    </main>);window.__ready=true;
  `})
  const sent=()=>page.evaluate(()=>(window as unknown as {__sent:string[]}).__sent)
  const explained=CODEVALANCHE_SETTINGS_MESSAGES_EN['settings.aiConnections.localEndpointInvalid']
  for(const form of ['add','edit']) {
    const area=page.getByTestId(form),field=area.locator('input[type=url]'),before=(await sent()).length
    await field.fill('http://192.168.1.5:8000/v1')
    await area.locator('button[type=submit]').click()
    assert.equal((await sent()).length,before,form+': the refused address is not sent')
    assert.equal(await area.getByText(explained).count(),1,form+': the reason is said')
    assert.equal(await field.inputValue(),'http://192.168.1.5:8000/v1',form+': the typed address stays')
    await field.fill('http://localhost:8000/v1')
    assert.equal(await area.getByText(explained).count(),0,form+': correcting it clears the reason')
    await area.locator('button[type=submit]').click()
    assert.equal((await sent()).at(-1),'http://localhost:8000/v1')
  }
  assert.deepEqual(errors,[])
})

test('Ollama is one click away: its button fills the address Codex speaks to',async t=>{
  const {page,errors}=await mountMotionRegression(t,{stubsByModule:{
    'lib/localization/codevalancheSettingsLocalization':"exports.translateCodevalancheSettings=key=>key;exports.translateCodevalancheSettingsMessage=()=>'';",
  },entry:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AiConnectionConnectFields} from '@/app/studio/settings/_components/AiConnectionFields';
    window.__sent=[];
    createRoot(document.getElementById('root')).render(
      <AiConnectionConnectFields offer={{id:'x',driverId:'openai-compatible-local',title:'Local',method:'local',requiresEndpoint:true}} onSubmit={value=>window.__sent.push(value.endpoint)}/>);
    window.__ready=true;
  `})
  assert.equal(await page.getByRole('button',{name:'Ollama'}).count(),1)
  await page.getByRole('button',{name:'Ollama'}).click()
  await page.locator('button[type=submit]').click()
  assert.deepEqual(await page.evaluate(()=>(window as unknown as {__sent:string[]}).__sent),['http://127.0.0.1:11434/v1'])
  assert.deepEqual(errors,[])
})
