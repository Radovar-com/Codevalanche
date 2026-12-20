import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

// Maintainer, 13 Nov 2026: in a project task (worker) conversation the bottom filled with rows about the agent
// ("Working in ~\…", "The result reached the Coordinator.", "The coordinator sees this message too").
// None of them takes a row of its own any more; the task card at the top still shows the agent's own folder.
test("a worker conversation with a delivered result and the owner's own message draws no status rows", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { "next/link": `const React=require('react');module.exports=props=>React.createElement('a', {...props,prefetch:undefined},props.children);` },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioAgentBands as Bands} from '@/app/studio/_components/CodevalancheStudioAgentBands';
      import {useCodevalancheStudioFromCoordinatorRow as useRow} from '@/app/studio/_components/CodevalancheStudioFromCoordinator';
      window.fetch=async()=>new Response(JSON.stringify({ok:true}),{status:200,headers:{'Content-Type':'application/json'}});
      const Row=p=>{const r=useRow(p);return <div data-case={p.name}>{r?.replace ?? <p data-testid="bubble">{p.body}</p>}{r?.after}</div>};
      const task={assignmentId:'a1',assignmentRevision:3,activeAssignment:false,conversationId:'cwc_night_b',title:'MOB Night B',state:'done_not_verified',
        instructions:'Fix the login screen on Android.',worktreePath:'C:/Users/dev/Desktop/Sample Travel - West/.worktrees/night-b'};
      const surface={workspaceId:'w',workspaceName:'Sample Travel - West',conversationId:'coord',workspaceRootDir:'C:/Users/dev/Desktop/Sample Travel - West',
        summary:null,overview:{coordinatorConversationId:'coord',lifecycle:'active',localAccess:true,tasks:[task],threads:[]},refresh(){}};
      createRoot(document.getElementById('root')).render(<div style={{width:720,padding:16}}><Context.Provider value={surface}>
        <section data-testid="worker">
          <Row name="task" role="user" conversationId="cwc_night_b" body="Fix the login screen on Android." runId="run_missions_a"/>
          <Row name="owner" role="user" conversationId="cwc_night_b" body="Also check the dark theme." runId="run_owner_1"/>
          <Bands conversationId="cwc_night_b"/>
        </section>
      </Context.Provider></div>);window.__ready=true;`,
  }, { viewport: { width: 800, height: 600 } })
  const worker = page.getByTestId("worker")
  const taskCard = worker.getByTestId("coordinator-task-hero")
  await taskCard.waitFor()
  assert.equal(await taskCard.locator("header").innerText(), "Task from the Coordinator · Sample Travel - West")
  assert.equal(await taskCard.locator('[data-slot="from-box-body"]').innerText(), "Fix the login screen on Android.")
  assert.equal(await taskCard.locator('[data-slot="chat-card-footer"]').count(), 0)
  assert.equal(await worker.getByTestId("bubble").count(), 1, "the owner's message stays a plain bubble")
  assert.equal(await worker.getByTestId("coordinator-sees-note").count(), 0, "no note under the owner's message")
  assert.equal(await worker.getByTestId("agent-band").count(), 0, "no 'result reached the Coordinator' row")
  assert.equal(await worker.getByTestId("mission-working-in").count(), 0, "no 'Working in' row")
  const text = await worker.innerText()
  for (const words of ["Working in", "The result reached the Coordinator", "The coordinator sees this message too"])
    assert.equal(text.includes(words), false, `"${words}" is not drawn`)
  assert.deepEqual(errors, [])
})
