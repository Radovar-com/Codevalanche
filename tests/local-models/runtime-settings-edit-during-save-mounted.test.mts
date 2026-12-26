// The local AI settings have one Save for every field. A field changed while an earlier save is still being answered
// was not in that save, so it must stay unsaved on screen. The real pane is mounted; only the save itself is held,
// answering {ok,message} as saveCodevalancheLocalAiRuntimeSettingsAction does after the engine's
// {ok:true,runtimeSettings} (codevalanche-ai-connections/src/local_ai/mod.rs, `common_action`).
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

test("a setting changed while a save is running stays unsaved and is sent by the next Save", async t => {
  const { page, errors } = await mountMotionRegression(t, { entry: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {TooltipProvider} from '@/components/ui/tooltip';
    import {CodevalancheDesktopLocalAiRuntimePane} from '@/app/studio/settings/_components/CodevalancheDesktopLocalAiRuntimePane';
    const pageFetch=window.fetch.bind(window);window.fetch=(url,init)=>String(url).includes('/api/codevalanche-desktop/settings')?Promise.resolve(Response.json({ok:true,settings:{}})):pageFetch(url,init);
    window.patches=[];
    const model={binding:{modelId:'creator-local:fixture',artifactSha256:'a'.repeat(64)},label:'Fixture',tag:'fixture',reason:null,plannedContextTokens:8192,weightsBytes:1e9,agentContextWarning:null,
      settings:{contextTokens:null,keepInMemory:true,parallelRequests:null,sampling:null,kvCachePreference:null},responseTokenCap:null,autoResponseTokenCap:null,thinking:null};
    function App(){
      const[settings,setSettings]=React.useState({defaultContextTokens:8192,idleUnloadSeconds:600,loadGuardrails:'balanced',customMaxModelBytes:null,speedProfile:'balanced'});
      const[models,setModels]=React.useState([model]);
      const save=async patch=>{window.patches.push(patch);await new Promise(resolve=>window.answer=resolve);
        const {modelRuntime,...global}=patch;setSettings(current=>({...current,...global}));
        if(modelRuntime)setModels(rows=>rows.map(row=>({...row,settings:{...row.settings,...modelRuntime.settings}})));
        return{ok:true}};
      return <CodevalancheDesktopLocalAiRuntimePane runtime={null} status={null} hardware={null} runtimeSettings={settings} modelRuntimeSettings={models} onRunAction={async()=>({ok:true})} onSaveRuntimeSettings={save}/>;
    }
    createRoot(document.getElementById('root')).render(<TooltipProvider><App/></TooltipProvider>);window.__ready=true;
  ` }, { language: "en", viewport: { width: 1000, height: 1100 } })
  page.setDefaultTimeout(5000)
  const choose = async (testId: string, option: string) => {
    await page.getByTestId(testId).click()
    await page.getByRole("option", { name: option, exact: true }).click()
  }
  const save = page.getByTestId("local-ai-runtime-save")
  const answered = () => page.locator('[data-testid="local-ai-runtime-save"][aria-busy="true"]').waitFor({ state: "detached" })

  await choose("local-ai-runtime-idle-ttl", "30 min")
  await save.click()
  await page.waitForFunction("window.patches.length===1")
  await choose("local-ai-runtime-speed-profile", "Deep")
  await choose("local-ai-model-keep-weights", "Automatic")
  await page.evaluate("window.answer()")
  await answered()
  await page.waitForFunction("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")

  assert.equal(await save.count(), 1, "the later changes are still unsaved")
  await save.click()
  await page.waitForFunction("window.patches.length===2")
  const [first, second] = await page.evaluate("window.patches") as any[]
  assert.deepEqual(first, { idleUnloadSeconds: 1800 })
  assert.equal(second.speedProfile, "deep")
  assert.equal(second.idleUnloadSeconds, undefined, "the saved field does not travel again")
  assert.equal(second.modelRuntime.settings.keepInMemory, null)
  await page.evaluate("window.answer()")
  await save.waitFor({ state: "detached" })
  assert.deepEqual(errors, [])
})
