// N31: the line of a Coordinator that is off promises only what works. This test first asked for a line that invites no
// message, because the engine refused one. The other way was chosen: the owner's message now really turns the Coordinator
// back on (mission_finish_tests.rs has the send path), so the line must say that, and that Turn on alone starts nothing.
// Control: the line is drawn and its Turn on button asks the engine to reopen.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("probe_n31: a Coordinator that is off says what a message and its button really do", async t => {
  const { page } = await mountMotionRegression(t, {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import{CodevalancheStudioCoordinatorFinishedBar as Bar}from'@/app/studio/_components/CodevalancheStudioCoordinatorNotices';
      window.__posts=[];window.fetch=async(url,init)=>{if(init?.body)window.__posts.push(JSON.parse(init.body));return Response.json({ok:true})};
      createRoot(document.getElementById('root')).render(<Context.Provider value={{workspaceId:'w1',conversationId:'coord',refresh(){},summary:{lifecycle:'archived',goal:null}}}><Bar conversationId="coord"/></Context.Provider>);window.__ready=true;`,
  }, { viewport: { width: 760, height: 400 }, theme: "light", direction: "ltr", language: "en" })
  const bar = page.getByTestId("coordinator-finished-bar")
  await bar.waitFor()
  const words = await bar.innerText()
  await page.getByTestId("coordinator-finished-reopen").click()
  await page.waitForFunction(() => (window as any).__posts.length === 1)
  assert.equal(await page.evaluate(() => (window as any).__posts[0].action), "reopen_mission")
  assert.match(words, /The Coordinator is off/)
  assert.match(words, /Send it a message and it turns back on and answers you/)
  assert.match(words, /If you only turn it on, it waits for your message/)
  assert.doesNotMatch(words, /continues where it left off/, "the old promise, which Turn on did not keep")
})
