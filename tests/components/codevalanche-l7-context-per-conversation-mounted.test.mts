import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// L7 (plan nota 10, round 3): Maintainer clicks the Coordinator, then an agent; each window shows ITS OWN context
// ("how much is used out of how much"). The composer of a Coordinator project window is not where that
// conversation's model is chosen: the Coordinator's and each agent's turns run on the model the project and the
// Coordinator gave them, while the composer may sit on the owner's last-chosen model. The reading the conversation's
// own run reported is that conversation's context; hiding it because the composer names another model left the ring
// empty ("No measurement") in exactly the windows L7 checks.

const CODEX = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const CLAUDE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

function bundle(surface: "coordinator" | "agent" | "ordinary") {
  return buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioModelPicker": "exports.CodevalancheStudioModelPicker=()=>null;",
      "app/studio/_components/CodevalancheStudioEffortPicker": "exports.CodevalancheStudioEffortPicker=()=>null;",
      "app/studio/_components/useCodevalancheModelFavorites": "exports.useCodevalancheModelFavorites=()=>({});",
      "app/studio/_components/useCodevalancheModelFavoritesToggle": "exports.useCodevalancheModelFavoritesToggle=()=>async()=>\"failed\";",
      "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>window.__coordinator??null;",
      "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": "exports.useCodevalancheStudioAgentWindowCoordinator=()=>window.__agentWindow??null;",
    },
    entry: `import React from 'react'; import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {CodevalancheStudioComposerModelControls as Controls} from '@/app/studio/_components/CodevalancheStudioComposerModelControls';
      window.fetch=async url=>{if(new URL(String(url),location.origin).pathname==='/api/codevalanche-desktop/settings')return Response.json({ok:true,settings:{}});throw Error('Unexpected request: '+url)};
      const surface=${JSON.stringify(surface)};
      const workspace={id:'project-1'};
      // The project: the Coordinator's conversation and one agent's task.
      if(surface==='coordinator')window.__coordinator={workspaceId:'project-1',conversationId:'coordinator-chat',overview:{tasks:[{conversationId:'agent-chat'}]}};
      if(surface!=='ordinary')window.__agentWindow={workspaceId:'project-1',conversationId:'coordinator-chat',overview:{tasks:[{conversationId:'agent-chat'}]}};
      // The composer sits on the owner's last-chosen model (Claude), not the model each conversation ran on.
      const composerModel={id:'anthropic:sonnet',modelChoice:{connectionId:'${CLAUDE}',driverId:'anthropic'}};
      const reading=(selectedModelId,connectionId,active,window)=>({kind:'retained_context',precision:'exact',source:'provider_reported',selectedModelId,connectionId,activeContextTokens:active,effectiveWindowTokens:window});
      const readings={'coordinator-chat':reading('codex:gpt-6-sol','${CODEX}',42000,200000),'agent-chat':reading('codex:gpt-6-terra','${CODEX}',91000,400000),'owner-chat':reading('codex:gpt-6-sol','${CODEX}',42000,200000)};
      function View({conversationId}){const occupancy=readings[conversationId];return <Controls input={{conversationId,selectedWorkspace:workspace,selectedChatModelId:composerModel.id,selectedChatModel:composerModel,selectedChatRunModelChoice:null,contextOccupancySnapshot:{status:'completed',occupancy},desktopAgentProjection:{contextOccupancy:occupancy}}}
        selectedChatModelEffortLevels={[]} selectedChatModelBaseEffortLevels={[]} selectedChatModelPolicyOption={null} fastModeAvailability={{available:false}} fastModeEnabled={false} fastModeBindingKey={null} setFastModeSelection={()=>{}} retainedContextOccupancy={occupancy} isNewConversationDraft={false}/>}
      const root=createRoot(document.getElementById('root'));
      window.__show=conversationId=>root.render(<TooltipProvider><View key={conversationId} conversationId={conversationId}/></TooltipProvider>);
      window.__show(surface==='coordinator'?'coordinator-chat':surface==='agent'?'agent-chat':'owner-chat');
      window.__ready=true;`,
  })
}

async function readMeter(page: import("playwright").Page) {
  const meter = page.getByTestId("codevalanche-context-window-meter")
  const label = await meter.getAttribute("aria-label") ?? ""
  await meter.click()
  const ratio = await page.getByTestId("codevalanche-context-usage-ratio").innerText()
  await page.keyboard.press("Escape")
  return { label, ratio, provenance: await meter.getAttribute("data-occupancy-provenance") }
}

test("L7: the Coordinator's window shows the Coordinator's own context, used of window", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle("coordinator"))
  const meter = await readMeter(page)
  assert.equal(meter.provenance, "provider_reported")
  assert.match(meter.label, /42[,. ]?000/u)
  assert.match(meter.label, /200[,. ]?000/u)
  assert.match(meter.ratio, /42.*\/.*200/u)
})

test("L7: an agent's window shows that agent's own context, not the Coordinator's and not 'No measurement'", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle("agent"))
  const meter = await readMeter(page)
  assert.equal(meter.provenance, "provider_reported")
  assert.match(meter.label, /91[,. ]?000/u)
  assert.match(meter.label, /400[,. ]?000/u)
  assert.match(meter.ratio, /91.*\/.*400/u)
})

test("L7: clicking the Coordinator, then the agent, each window reads its own numbers", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle("coordinator"))
  assert.match((await readMeter(page)).ratio, /42.*\/.*200/u)
  // The Coordinator's chat is left for the agent's window: the full coordinator surface is gone, the light one stays.
  await page.evaluate(() => { const w = window as unknown as { __coordinator: unknown; __show(id: string): void }; w.__coordinator = null; w.__show("agent-chat") })
  await page.waitForFunction(() => /91[,. ]?000/u.test(document.querySelector("[data-testid=codevalanche-context-window-meter]")?.getAttribute("aria-label") ?? ""))
  const agent = await readMeter(page)
  assert.match(agent.ratio, /91.*\/.*400/u)
  assert.doesNotMatch(agent.label, /42[,. ]?000/u)
})

test("L7: an ordinary conversation still hides a reading that belongs to another model than the one selected", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await bundle("ordinary"))
  const meter = await readMeter(page)
  assert.equal(meter.provenance, "unavailable")
  assert.doesNotMatch(meter.label, /42[,. ]?000/u)
})
