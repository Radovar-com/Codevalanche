import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Maintainer, 13 Nov 2026: the project's Coordinator offers no side chat; a plain chat does.
// The real pane bar, fed by the real predicate the shell uses; the copy note names the source and the copy's time.
test("the Coordinator's pane bar has no Side chat button, a plain chat's has one; the copy note says what and up to when", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioPaneBar as Bar} from '@/app/studio/_components/CodevalancheStudioPaneBar';
      import {codevalancheStudioUnofferedPaneKinds as unoffered} from '@/app/studio/_components/codevalancheStudioSideChatAvailability';
      import {codevalancheStudioSideChatCopyNote as note, codevalancheStudioSideChatSourceTitle as sourceTitle} from '@/app/studio/_components/CodevalancheStudioSideChatPanel';
      window.fetch=async()=>new Response('{}',{status:404,headers:{'Content-Type':'application/json'}});
      const badges={changedFileCount:null,terminalBusy:false,sideChatUnread:false};
      const coordinator={id:'c',title:'New conversation',coordinatorIntent:{admittedRunId:null}}, plain={id:'p',title:'Fix login'};
      window.__notes={coordinator:note({sourceTitle:sourceTitle(coordinator),forkedAt:'2026-11-13T18:05:00Z'}),plain:note({sourceTitle:sourceTitle(plain),forkedAt:null})};
      createRoot(document.getElementById('root')).render(<div style={{display:'flex',gap:20,height:500}}>
        <section data-which="coordinator"><Bar openKinds={[]} badges={badges} onToggle={()=>{}} unofferedKinds={unoffered(coordinator)}/></section>
        <section data-which="plain"><Bar openKinds={[]} badges={badges} onToggle={()=>{}} unofferedKinds={unoffered(plain)}/></section>
      </div>);window.__ready=true;` }, { viewport: { width: 400, height: 600 } })
  const bar = (which: string) => page.locator(`[data-which="${which}"]`)
  await bar("plain").getByTestId("codevalanche-pane-bar-terminal").waitFor()
  assert.equal(await bar("plain").getByTestId("codevalanche-pane-bar-chat").count(), 1, "a plain chat offers side chat")
  assert.equal(await bar("coordinator").getByTestId("codevalanche-pane-bar-chat").count(), 0, "the Coordinator does not")
  assert.equal(await bar("coordinator").getByTestId("codevalanche-pane-bar-terminal").count(), 1, "its other panes stay")
  const notes = await page.evaluate(() => (window as any).__notes)
  assert.match(notes.coordinator, /^Copy of “Coordinator”, up to .*2026.*\. The agent knows the conversation up to then\./u, notes.coordinator)
  assert.doesNotMatch(notes.coordinator, /New conversation/u)
  assert.match(notes.plain, /^Copy of “Fix login”\. /u, "no time known: the older note")
  assert.deepEqual(errors, [])
})
