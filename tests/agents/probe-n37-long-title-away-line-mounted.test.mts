// N37: a long title in the "while you were away" line breaks inside the line and never runs under its close button.
// Control: a short title fits today.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("probe_n37: a long agent title stays inside the away line", async t => {
  const LONG = "Detailed comparison of all the report variants for the meeting at the end of the month, with table and charts"
  const { page } = await mountMotionRegression(t, {
    stubsBySpec: { "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import{CodevalancheStudioCoordinatorAwayLine as Line}from'@/app/studio/_components/CodevalancheStudioCoordinatorAwayLine';
      const view=title=>({coordinatorConversationId:'coord',threads:[],visit:{since:{atMs:1},changes:[{identity:'worker:a',kind:'verified',agentId:'a',title,attempt:1,state:{attempt:1}}]},ownerDecisions:{items:[]},missionResult:{workers:[{agentId:'a',title,conversationId:'c-a',attempt:1,status:'verified'}]}});
      window.fetch=async url=>Response.json({ok:true,view:view(String(url).includes('/short/')?'Menu':${JSON.stringify(LONG)})});
      const at=id=><section data-case={id} style={{width:460}}><Context.Provider value={{workspaceId:id,conversationId:'coord',overview:view('x'),summary:null,openThread(){}}}><Line/></Context.Provider></section>;
      createRoot(document.getElementById('root')).render(<>{at('short')}{at('long')}</>);window.__ready=true;`,
  }, { viewport: { width: 900, height: 500 }, theme: "light", direction: "ltr", language: "en" })
  const over = async (id: string) => {
    const box = page.locator(`[data-case="${id}"]`)
    const part = (await box.getByTestId("coordinator-away-part").boundingBox())!, close = (await box.getByTestId("coordinator-away-read").boundingBox())!
    return Math.max(0, Math.round(part.x + part.width - close.x))
  }
  await page.getByTestId("coordinator-away-part").nth(1).waitFor()
  assert.equal(await over("short"), 0, "control: a short title fits")
  assert.equal(await over("long"), 0, "pixels of the title over the close button")
})
