import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_SETTINGS_MESSAGES_EN } from "../../lib/localization/bundles/enSettings.ts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("without internet the model library says it is unavailable and does not blame the engine", async t => {
  const copy = CODEVALANCHE_SETTINGS_MESSAGES_EN as Record<string, unknown>
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheSettingsLocalization": `const COPY=${JSON.stringify(copy)};
        exports.translateCodevalancheSettings=key=>String(COPY[key]??key);exports.createCodevalancheSettingsMessage=(key,values)=>({key,values});
        exports.translateCodevalancheSettingsMessage=m=>String(COPY[m.key]??m.key);exports.readCodevalancheSettingsFormattingLocale=()=>'en';
        exports.formatCodevalancheSettingsRelativeTime=()=>'';exports.formatCodevalancheSettingsDate=()=>'';exports.formatCodevalancheSettingsTime=()=>'';exports.formatCodevalancheSettingsHourBucket=()=>'';`,
      // The native route's own answer when huggingface.co cannot be reached.
      "lib/desktop/local-models/codevalancheDesktopLocalAiRequest": `
        exports.requestCodevalancheDesktopLocalAiBrowse=async params=>new Response(JSON.stringify({ok:false,op:params.get('op'),error:'local_models_unavailable',
          errorInfo:{area:'local-models',code:'local_models_unavailable',messageKey:'errors.localModels.unavailable',retryable:true}}),{status:502});
        exports.requestCodevalancheDesktopLocalAi=async()=>new Response('{}');exports.cancelCodevalancheDesktopLocalAiDownload=async()=>new Response('{}');`,
      "lib/desktop/notifications/observeStateWithQuietFallback": "exports.observeStateWithQuietFallback=(_name,read)=>{const run=()=>{void read(new AbortController().signal).catch(()=>{})};run();return{release(){},refresh:run}};",
    },
    stubsBySpec: { "mermaid": "exports.__esModule=true;exports.default={initialize(){},render(){}};" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {CodevalancheDesktopLocalAiDiscoverPane} from '@/app/studio/settings/_components/CodevalancheDesktopLocalAiDiscoverPane';
      const pageFetch=window.fetch.bind(window);window.fetch=(url,init)=>String(url).includes('/api/codevalanche-desktop/settings')?Promise.resolve(new Response('{}',{status:503})):pageFetch(url,init);
      createRoot(document.getElementById('root')).render(<TooltipProvider><CodevalancheDesktopLocalAiDiscoverPane engineAvailable onModelsChanged={()=>{}}/></TooltipProvider>);window.__ready=true;
    `,
  })
  await page.getByText(String(copy["settings.localModels.discover.listUnavailable"])).first().waitFor()
  const text = await page.locator("#root").innerText()
  assert.ok(text.includes(String(copy["settings.localModels.discover.listUnavailable"])), text)
  assert.ok(!/engine/i.test(text), text)
  assert.deepEqual(errors, [])
})
