// N34: a task that waits because one of the agents before it failed names that one, not all of them. The state of each
// is given in both places the fix may read: the overview's tasks (today) and `after[].state` (proposed; the engine's
// `mark_dependencies` sends only id and title). Control: the line is the one of a failed dependency and names the failed agent.
import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("probe_n34: only the agent that failed is named", async t => {
  const { page } = await mountMotionRegression(t, {
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/link": "module.exports=()=>null", "next/navigation": "exports.useRouter=()=>({push(){},refresh(){}});" },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{CodevalancheStudioCoordinatorContext as Context}from'@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import{CodevalancheStudioAgentBands as Bands}from'@/app/studio/_components/CodevalancheStudioAgentBands';
      window.fetch=async()=>Response.json({ok:false},{status:503});
      const task=(id,title,state,more)=>({assignmentId:id,assignmentRevision:1,conversationId:'c-'+id,title,state,activeAssignment:true,stale:false,attentionItems:[],...more});
      const tasks=[task('light','Light variant','failed',{nativeError:{outcome:'failed',reason:'x'}}),task('dark','Dark variant','verified',{check:{outcome:'passed',verification:'passed'}}),
        task('review','Review','queued',{queueReason:'dependency_failed',after:[{assignmentId:'light',title:'Light variant',state:'failed'},{assignmentId:'dark',title:'Dark variant',state:'verified'}]})];
      createRoot(document.getElementById('root')).render(<Context.Provider value={{workspaceId:'w1',conversationId:'coord',refresh(){},overview:{tasks,threads:[]}}}><Bands conversationId="c-review"/></Context.Provider>);window.__ready=true;`,
  }, { viewport: { width: 760, height: 400 }, theme: "light", direction: "ltr", language: "en" })
  const line = page.locator('[data-testid="agent-band"][data-queue="dependency_failed"]')
  await line.waitFor()
  const words = await line.innerText()
  assert.match(words, /Light variant/, "control: the failed agent is named")
  assert.doesNotMatch(words, /Dark variant/, "the verified agent did not fail")
})
