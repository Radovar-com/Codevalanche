import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F02-D6: why a takeover did not start, in true words: whether the old agent was stopped, and what helps.
test("a refusal says what to change; once the old agent was stopped, it is not said that it was not", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioAgentTakeover as Takeover} from '@/app/studio/_components/CodevalancheStudioAgentTakeover';
      window.fetch=async(url,init)=>{const body=JSON.parse(init?.body??'null');
        if(body?.action==='plan_options')return Response.json({ok:true,options:{agents:[],models:[{model:'small',name:'Small',tool:null,efforts:null}]}});
        return Response.json({ok:false,error:window.__refuse},{status:409})};
      function App(){const [stopped,setStopped]=React.useState(false);
        return <Takeover workspaceId="w1" assignmentId="a" title="Work a" modelId="small" effort={null} stoppedForNothing={stopped} onChanged={()=>setStopped(window.__stopped===true)}/>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
  }), { viewport: { width: 700, height: 800 } })
  page.setDefaultTimeout(8_000)
  await page.getByTestId("agent-takeover").click()
  await page.getByTestId("agent-takeover-model").waitFor()
  const dialog = page.getByTestId("agent-takeover-dialog"), alert = dialog.getByRole("alert")
  await dialog.getByRole("textbox").fill("A long note")
  const refuse = async (code: string, stopped = false) => {
    await page.evaluate(([code, stopped]) => { Object.assign(window, { __refuse: code, __stopped: stopped }) }, [code, stopped] as const)
    await page.getByTestId("agent-takeover-dialog-confirm").click()
  }
  await refuse("missions_takeover_too_long")
  await alert.filter({ hasText: "Shorten the note" }).waitFor()
  assert.match(await alert.innerText(), /This agent was not stopped/)
  assert.doesNotMatch(await alert.innerText(), /model/)
  assert.equal(await dialog.getByRole("textbox").inputValue(), "A long note")
  await refuse("missions_takeover_cannot_start")
  // The engine refuses for other reasons than the model too, so the model is not the only thing blamed.
  await alert.filter({ hasText: "Change the model or the note" }).waitFor()
  assert.match(await alert.innerText(), /This agent was not stopped/)
  await refuse("missions_takeover_cannot_start", true)
  await alert.filter({ hasText: "could not be handed over" }).waitFor()
  assert.doesNotMatch(await alert.innerText(), /not stopped/)
  assert.deepEqual(errors, [])
})
