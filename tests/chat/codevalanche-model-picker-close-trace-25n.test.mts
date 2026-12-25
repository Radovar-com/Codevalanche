// PICKER-24n 0003 (25 Nov 2026, drum-18): the closed model menu names the path
// that closed it (`data-model-picker-closed-by` on its trigger), so the real-app
// run says which path shuts the menu after New task instead of a third guess.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const stubs = {
  "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>'ltr';exports.readCodevalancheTextDirection=()=>'ltr';",
}
const entry = `import React from 'react';import{createRoot}from'react-dom/client';import{CodevalancheStudioModelPicker}from'@/app/studio/_components/CodevalancheStudioModelPicker';
  const m=(id,label)=>({id,label,provider:'claude',providerStatus:'ready',modelChoice:{connectionId:'conn-claude',driverId:'claude',modelId:id.split(':')[1],harnessId:'claude-code'},harnessAvailability:[{harnessId:'claude-code',executable:true,reason:null}]});
  const models=[m('claude:claude-opus-5-5','Opus 5.5'),m('claude:claude-haiku-5-5','Haiku 5.5')];
  function App(){const[open,setOpen]=React.useState(false);const[selected,setSelected]=React.useState(models[1].id);const model=models.find(x=>x.id===selected)||models[0];
    return <div style={{position:'fixed',left:20,bottom:20}}><CodevalancheStudioModelPicker anchor={{rootLeft:20,submenuLeft:380,top:20,maxHeight:460,placement:'bottom',direction:'ltr'}} availableIntelligenceSet={new Set()} containerRef={React.useRef(null)} disabled={false} fallbackNote='' onOpenChange={setOpen} onSelectIntelligence={()=>{}} onSelectModelIntelligence={()=>{}} onSelectModelId={setSelected} onViewChange={()=>{}} open={open} orderedModelOptions={models} modelFavorites={{version:1,items:[]}} favoriteOriginalModelOptions={models} favoriteAccountSelections={{}} selectedIntelligence='high' selectedIntelligenceLabel='High' selectedModel={model} selectedModelId={model.id} selectedModelShortLabel={model.label} selectedModelTriggerShortLabel={model.label} status='live' triggerLabel={model.label} triggerTitle={model.label} view='models'/></div>;
  }createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`

test("the closed model menu names the path that closed it: trigger, Escape on the surface, a selection", async t => {
  const { page } = await mountMotionRegression(t, { stubsByModule: stubs, entry }, { viewport: { width: 760, height: 620 } })
  const trigger = page.getByTestId("playlist-model-picker-trigger")
  const menu = page.getByTestId("codevalanche-model-picker-menu")
  const closedBy = () => trigger.getAttribute("data-model-picker-closed-by")

  await trigger.click()
  await menu.waitFor()
  assert.equal(await closedBy(), null, "an open menu carries no close reason")
  await trigger.click()
  await menu.waitFor({ state: "hidden" })
  assert.equal(await closedBy(), "trigger")

  await trigger.click()
  await menu.waitFor()
  await page.keyboard.press("Escape")
  await menu.waitFor({ state: "hidden" })
  assert.equal(await closedBy(), "surface-dismiss")

  await trigger.click()
  await menu.waitFor()
  await page.getByTestId("codevalanche-model-picker-option-claude-claude-opus-5-5").click()
  await menu.waitFor({ state: "hidden" })
  assert.equal(await closedBy(), "select")
})

test("every path the container closes the menu by names itself", async () => {
  const read = (file: string) => readFile(new URL(`../../app/studio/_components/${file}`, import.meta.url), "utf8")
  const container = await read("containers/useAgentChatTranscript.ts")
  for (const reason of ["outside-press", "escape", "run-started"]) {
    assert.match(container, new RegExp(`noteCodevalancheModelPickerClose\\("${reason}"\\)\\n\\s*dispatch\\(\\{ type: "chat/setModelPickerOpen", open: false \\}\\)`), reason)
  }
})
