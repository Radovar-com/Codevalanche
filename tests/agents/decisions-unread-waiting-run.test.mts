// DECISIONS when the waiting agent's request could not be read: it is not "Nothing is waiting on you",
// and the read is tried again, so the card comes without the agent asking anything new. Mounted in real
// Chromium; the running-work feed and the read of one run are stood in for.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a waiting request that could not be read is read again and never shown as nothing waiting", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioSidebarDecisions} from '@/app/studio/_components/CodevalancheStudioSidebarDecisions';
      import {useCodevalancheStudioProjectDecisions} from '@/app/studio/_components/useCodevalancheStudioProjectDecisions';
      window.fetch=async()=>new Response(JSON.stringify({ok:true,openActions:[],state:{}}),{status:200,headers:{'content-type':'application/json'}});
      const project={id:'w1'},conversations=[{id:'c1',title:'Checkout'}];
      function App(){const view=useCodevalancheStudioProjectDecisions({project,conversations,active:true});
        return <><output data-testid="count">{view.count}</output><CodevalancheStudioSidebarDecisions workspaceId="w1" view={view} hrefOf={()=>'#'}
          onOpenConversation={()=>{}} expandGroup={()=>{}} refreshOverview={view.refreshOverview} elsewhere={[]} onOpenProject={()=>{}} coordinatorConversationId={null}/></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`,
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": `exports.useCodevalancheTextDirection=()=>"ltr";`,
      "app/studio/_components/useCodevalancheRunningWork": `const items=[{runId:'run_1',workspaceId:'w1',conversationId:'c1',needsAttention:'approval',attentionId:'a1',attentionRevision:1,attentionCount:1,liveness:'live',startedAt:null}];
        exports.refreshCodevalancheRunningWork=async()=>{};exports.useCodevalancheRunningWork=()=>({items});`,
      "lib/agent/codevalancheAgentStudioClient": `window.__reads=0;window.__down=true;
        exports.restoreCodevalancheAgentStudioRun=async()=>{window.__reads++;if(window.__down)return {ok:false,error:'unavailable'};
          return {ok:true,projection:{runId:'run_1',pendingApproval:{approvalId:'a1',scope:'terminal.exec',expectedRequestRevision:1,expectedRequestEventRef:'e1',
            commandPreview:'npm test',cwd:'/ws',timeoutMs:null}}};};`,
    },
  }), { fakeClock: true })
  await page.waitForFunction(() => (window as any).__reads === 1)
  await page.clock.runFor(200)
  assert.equal(await page.getByTestId("count").innerText(), "1")
  assert.equal(await page.getByTestId("decisions-empty").count(), 0, "something waits: it only could not be read")
  await page.evaluate(() => { (window as any).__down = false })
  await page.clock.runFor(5_001)
  await page.getByText("npm test").first().waitFor({ timeout: 5_000 })
  await page.clock.runFor(20_000)
  assert.equal(await page.evaluate(() => (window as any).__reads), 2, "a request that was read is not read again")
  assert.deepEqual(errors, [])
})
