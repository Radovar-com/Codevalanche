import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../lib/localization/bundles/enSettings.ts"
import { mountMotionRegression } from "./_helpers/codevalancheMotionRegression.mts"

test("official authentication check keeps its own explanation while API model discovery retains catalog copy", async t => {
  const copy = CODEVALANCHE_SETTINGS_MESSAGES_EN
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": "const COPY=" + JSON.stringify(copy) + ";exports.translateCodevalancheSettings=k=>COPY[k]??k;exports.translateCodevalancheSettingsMessage=m=>COPY[m.key]??m.key;exports.formatCodevalancheSettingsRelativeTime=()=>'';",
    },
    entry: [
      "import React from 'react';import{createRoot}from'react-dom/client';import{AiConnectionActions}from'@/app/studio/settings/_components/AiConnectionDetails';",
      "const id='cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',msg=key=>({key:'settings.aiConnections.'+key});",
      "const action=(id,description)=>({id,connectionId:'cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',label:msg('verify'),applies:'now',purpose:'verify',verificationEffects:['network'],description:msg(description),input:'none',run:async()=>({state:'completed',operationId:id,connectionId:'cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})});",
      "const entry={connectionId:id,label:'Official agent',stateVector:{activationId:null,credentialRef:null}};",
      "createRoot(document.getElementById('root')).render(<AiConnectionActions entry={entry} actions={[action('auth','verifyAuthenticationEffects'),action('catalog','verifyCatalogEffects')]} onFocusFallback={()=>null}/>);window.__ready=true;",
    ].join('\n'),
  }, { viewport: { width: 900, height: 700 } })
  assert.equal(await page.getByText(String(copy['settings.aiConnections.verifyAuthenticationEffects']), { exact: true }).count(), 1)
  assert.equal(await page.getByText(String(copy['settings.aiConnections.verifyCatalogEffects']), { exact: true }).count(), 1)
  assert.equal(await page.getByText(String(copy['settings.aiConnections.verifyEffects']), { exact: true }).count(), 0)
  assert.deepEqual(errors, [])
})
