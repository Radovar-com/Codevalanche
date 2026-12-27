import assert from "node:assert/strict"
import test from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F04-D11: an agent that waits its turn, the limit or the project's pause can be stopped from its own thread.
test("a waiting agent has Stop in its band, and a stop that failed says so and can be pressed again", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsBySpec: { "next/link": `const React=require('react');module.exports=props=>React.createElement('a', {...props,prefetch:undefined},props.children);` },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/useCodevalancheAgentLimitReset": "exports.useCodevalancheAgentLimitReset=()=>null" },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioAgentBands as Bands} from '@/app/studio/_components/CodevalancheStudioAgentBands';
      window.__sent=[];window.__refuse=true;window.__refreshed=0;crypto.randomUUID??=()=>'11111111-1111-4111-8111-111111111111';
      window.fetch=async(url,init)=>{if(!init?.body)return Response.json({ok:true});const body=JSON.parse(init.body),lead='thread_coordinator',id=body.assignmentId;window.__sent.push(body);
        return window.__refuse?Response.json({ok:false,error:'projects_tool_failed'},{status:500}):Response.json({ok:true,state:{revision:7,controllerTerm:0,
          operations:{},assignments:{},attentionItems:{},targetSnapshots:{},project:{mode:'coordinator',lifecycle:'active',coordinatorThreadId:lead,workspaceIds:['w']},threads:{
            [lead]:{role:'coordinator',threadId:lead,conversationId:'coord',status:'idle',title:'Coordinator'},
            [id]:{role:'worker',threadId:id,conversationId:'chat-'+id,parentThreadId:lead,status:'resolved',title:id}}}})};
      const task=(id,more)=>({assignmentId:id,assignmentRevision:3,conversationId:'chat-'+id,title:id,state:'queued',ownerStatus:{group:'working',ownerNeed:null},...more});
      const tasks=[task('queued'),task('limit',{waitingForLimit:true}),task('paused',{pausedWithProject:true}),task('stopping',{state:'working',stopping:true})];
      const surface={workspaceId:'w',workspaceName:'Shop',conversationId:'coord',summary:null,overview:{coordinatorConversationId:'coord',lifecycle:'active',tasks,threads:[]},refresh(){window.__refreshed++}};
      createRoot(document.getElementById('root')).render(<Context.Provider value={surface}>{tasks.map(item=><section key={item.assignmentId} data-testid={item.assignmentId}><Bands conversationId={item.conversationId}/></section>)}</Context.Provider>);window.__ready=true;`,
  }, { viewport: { width: 800, height: 600 } })
  page.setDefaultTimeout(8_000)
  const band = (id: string) => page.getByTestId(id).getByTestId("agent-band"), stop = (id: string) => band(id).getByRole("button", { name: "Stop" })
  assert.match(await band("queued").innerText(), /^Starting…/)
  assert.match(await band("limit").innerText(), /limit resets/)
  assert.match(await band("paused").innerText(), /Paused with the project/)
  assert.equal(await stop("stopping").count(), 0, "it is already stopping")

  await stop("queued").click()
  await band("queued").getByRole("alert").waitFor()
  assert.match(await band("queued").innerText(), /That did not work/)
  assert.equal(await band("limit").getByRole("alert").count(), 0)
  await page.evaluate(() => { (window as any).__refuse = false })
  await stop("queued").click()
  await band("queued").getByRole("alert").waitFor({ state: "detached" })
  await stop("limit").click()
  await stop("paused").click()
  await page.waitForFunction(() => (window as any).__refreshed === 3)
  const sent = await page.evaluate(() => (window as any).__sent)
  assert.deepEqual(sent.map((body: any) => [body.action, body.taskAction, body.assignmentId, body.expectedTaskRevision]),
    [["task", "stop", "queued", 3], ["task", "stop", "queued", 3], ["task", "stop", "limit", 3], ["task", "stop", "paused", 3]])
  assert.equal(sent[0].requestId, sent[1].requestId, "one intent, however often it is pressed")
  assert.deepEqual(errors, [])
})
