import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// 23 Dec 2026: with the Coordinator open the project's team was handed on anew at every render, so the window
// drew without end, held a processor core, and could no longer open another project.
test("the project's team is handed on once and then the window rests", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "app/studio/_components/codevalancheStudioCoordinatorContext": `
        const surface={workspaceId:'w1',conversationId:'coord',summary:null,error:null,staleSinceMs:null,
          overview:{coordinatorConversationId:'coord',tasks:[{assignmentId:'a1',conversationId:'chat-a1',title:'Login',state:'running',updatedAt:'2026-12-23T08:00:00Z',ownerStatus:{group:'working'}}]}};
        exports.useCodevalancheStudioCoordinator=()=>surface`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioTeamProvider as Provider,useCodevalancheStudioTeam} from '@/app/studio/_components/codevalancheStudioTeamContext';
      window.fetch=()=>new Promise(()=>{});
      window.__seen=[];
      function Reader(){const team=useCodevalancheStudioTeam();React.useEffect(()=>{window.__seen.push(team)},[team]);return <output>{team?.team?.rows.length??0}</output>}
      const conversations=[];
      createRoot(document.getElementById('root')).render(<Provider conversations={conversations}><Reader/></Provider>);window.__ready=true;
    `,
  }))
  await page.waitForFunction(() => document.querySelector("output")?.textContent === "1", undefined, { timeout: 5_000 })
  // Two hundred frames: a window that draws without end hands the team on at each of them.
  const handedOn = await page.evaluate(async () => {
    const seen = (window as unknown as { __seen: unknown[] }).__seen
    const before = seen.length
    for (let frame = 0; frame < 200; frame++) await new Promise(requestAnimationFrame)
    return seen.length - before
  })
  assert.equal(handedOn, 0, "nothing changed, so nothing is handed on again")
  assert.deepEqual(errors, [])
})
