import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// F01-03 (23 Dec 2026): the first screen of a project with no work yet is the conversation and a plain invitation; no team is set up first.
const overview = { coordinatorConversationId: "coord", tasks: [], ownerDecisions: { open: 0, items: [] } }
const decisions = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations: [], running: [], projections: new Map(), tasks: [], overview } as never)
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view: decisions, running: [], coordinatorTitle: "Coordinator" } as never)

test("a project with no work invites to write to the Coordinator, in the box and in the panel, and asks for nothing else", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioTeamContext": `exports.useCodevalancheStudioTeam=()=>({team:${JSON.stringify(team)},failed:false,staleSinceMs:null,retry(){}})`,
      "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": `exports.useCodevalancheStudioAgentWindowCoordinator=()=>({workspaceId:'w1',conversationId:'coord',overview:${JSON.stringify(overview)}})`,
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {TooltipProvider} from '@/components/ui/tooltip';
      import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
      import {CodevalancheStudioProjectPanel as Panel} from '@/app/studio/_components/CodevalancheStudioProjectPanel';
      import {CodevalancheStudioComposerEditorRow as Editor} from '@/app/studio/_components/CodevalancheStudioComposerEditorRowView';
      window.__posts=[];window.fetch=async(url,init)=>{if(init?.method==='POST')window.__posts.push(String(url));return Response.json({ok:true,settings:{}})};
      const noop=()=>{};
      function App(){const [draft,setDraft]=React.useState(''),box=React.useRef(null);
        return <TooltipProvider><Context.Provider value={{workspaceId:'w1',conversationId:'coord',overview:${JSON.stringify(overview)},refresh(){},openThread(){}}}>
          <div style={{display:'grid',gridTemplateColumns:'1fr 420px',height:600}}>
            <form onSubmit={event=>event.preventDefault()}><Editor input={{selectedWorkspace:{id:'w1'},conversationId:'coord',agentPrompt:draft,onChangeAgentPrompt:setDraft,chatInputRef:box,isRunningAgent:false,isSubmittingPrompt:false}}
              canQueuePrompt={false} canSubmitPrompt composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} isNewConversationDraft={false} slashCommandMenuOpen={false} slashMenuCommands={[]}
              handleComposerKeyDown={noop} handlePasteAttachment={noop} setSlashCommandTriggerFromTextarea={noop} syncAgentPromptFromTextarea={noop}/></form>
            <div style={{display:'flex',flexDirection:'column'}}><Panel controls={null} results={null}/></div></div></Context.Provider></TooltipProvider>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 1100, height: 700 }, initialCss: await motionRegressionCss() })
  page.setDefaultTimeout(8_000)
  const panel = page.getByTestId("project-panel"), box = page.locator("form").getByRole("textbox")
  assert.equal(await box.getAttribute("placeholder"), "Write to the Coordinator…")
  assert.equal(await panel.getByTestId("team-empty").innerText(), "No work here yet. Tell the Coordinator what you need.")
  assert.equal(await panel.locator('h3,[data-team-row],[data-testid="team-no-match"],[data-testid="team-loading"],[data-testid="team-unavailable"]').count(), 0, "no empty sections, and nothing that reads as a fault")
  assert.equal(await panel.locator("form,select,[role=combobox],[role=checkbox],[role=switch]").count(), 0, "no team to set up")
  // The filter has nothing to choose an AI or an agent from yet.
  await panel.getByTestId("team-filter").click()
  assert.equal(await page.getByRole("menuitemradio", { name: /^Any (AI|agent)$/u }).count(), 0)
  await page.keyboard.press("Escape")
  await box.fill("Build the shop")
  assert.equal(await page.locator("form").getByRole("button", { name: "Send message", exact: true }).isEnabled(), true, "the first message can go at once")
  assert.deepEqual(await page.evaluate(() => (window as any).__posts), [], "opening the project asked nothing of any agent")
  assert.deepEqual(errors, [])
})
