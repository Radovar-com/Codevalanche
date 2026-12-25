import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// N52 (23 Dec 2026): "1 to decide", then the row of the Coordinator's question: nothing happened.
const question = { requestId: "q1", state: "open", question: "Blue or green?", options: [{ label: "Blue", consequence: "" }, { label: "Green", consequence: "" }], recommended: 0, atMs: 1 }
const ownerApprovals = { pending: [], openActions: [{ actionId: "push-1", state: "unknown", action: { kind: "git_push", push_url: "https://example.test/lab.git", updates: [{ source: "main", destination: "main" }], force: false, repository: "C:/lab" }, from: { coordinator: true } }] }
const conversations = [{ id: "coord", title: "Coordinator" }]
const seen = (overview: object, approvals: object | null) => {
  const decisions = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations, running: [], projections: new Map(), tasks: [], overview } as never)
  const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view: decisions, running: [], titles: new Map([["coord", "Coordinator"]]), coordinatorTitle: "Coordinator", unknownActions: approvals ? 1 : 0 } as never)
  return { decisions: { ...decisions, ownerApprovals: approvals }, team, overview }
}
const base = { coordinatorConversationId: "coord", tasks: [], ownerQuestions: [] as object[] }
const asked = seen({ ...base, ownerQuestions: [question] }, null), unknown = seen(base, ownerApprovals)

test("the row of what the Coordinator waits for opens it where it is answered; one that closed shows its conversation", async t => {
  assert.deepEqual([asked, unknown].map(({ team }) => team.counts.decide), [1, 1])
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "exports.useRouter=()=>({push:to=>window.__opened.push(to),refresh(){}});", "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/useCodevalancheStudioProjectDecisions": "exports.useCodevalancheStudioProjectDecisions=()=>({...window.__now.decisions,running:[],tasks:[],refreshOverview(){}})",
      "app/studio/_components/useCodevalancheStudioProjectsAttention": "exports.useCodevalancheStudioProjectsAttention=()=>window.__discovery",
      "app/studio/_components/useCodevalancheStudioProjectsViews": "exports.useCodevalancheStudioProjectsViews=()=>window.__snapshot",
      "app/studio/_components/useCodevalancheStudioProjectsNotifications": "exports.useCodevalancheStudioProjectsNotifications=()=>{}",
      "app/studio/_components/codevalancheStudioTeamContext": "exports.CodevalancheStudioTeamProvider=({children})=>children;exports.useCodevalancheStudioTeam=()=>({team:window.__now.team,failed:false,staleSinceMs:null,retry(){},openPanel(){}})",
      "app/studio/_components/CodevalancheStudioAgentWindowCoordinator": "exports.CodevalancheStudioAgentWindowCoordinatorProvider=({children})=>children",
      "app/studio/_components/project-settings/CodevalancheStudioProjectSettingsWindow": "exports.CodevalancheStudioProjectSettingsWindow=()=>null",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioCoordinatorWorkspace as Workspace} from '@/app/studio/_components/CodevalancheStudioCoordinatorWorkspace';
      import {CodevalancheStudioProjectPanel as Panel} from '@/app/studio/_components/CodevalancheStudioProjectPanel';
      import {AgentActivity} from '@/app/studio/_components/AgentActivity';
      const states=${JSON.stringify({ asked, unknown })};
      Object.assign(window,{__opened:[],__shown:0,__now:states.asked,__discovery:{},__snapshot:{snapshot:{phase:'ready',overview:states.asked.overview},refresh(){}}});
      window.fetch=async()=>Response.json({ok:true,conversations:[]});
      const projects=[{id:'w1',name:'Lab',coordinatorSummary:{coordinatorConversationId:'coord'}}],none=new Map(),one=new Map([['w1',1]]),running=[];
      function App(){const [name,setName]=React.useState('asked'),[listed,setListed]=React.useState(true);
        window.__show=(next,inList)=>{window.__now=states[next];setName(next);setListed(inList)};
        const overview=React.useMemo(()=>listed?new Map([['w1',states[name].overview]]):none,[name,listed]);
        return <><AgentActivity projects={projects} running={running} overview={overview} approvals={listed&&name==='unknown'?one:none} onOpen={()=>{}}/>
          <Workspace workspaceId="w1" conversationId="coord" onOpenFile={()=>{}} onOpenProjectThread={(id,ref)=>{window.__opened.push([id,ref]);return true}}><Panel controls={null} results={null} onShowCoordinator={()=>{window.__shown++}}/></Workspace></>}
      createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;
    `,
  }), { viewport: { width: 900, height: 700 } })
  page.setDefaultTimeout(6_000)
  const row = page.locator('[data-team-row][data-conversation-id="coord"]')
  const place = async () => {
    await page.waitForFunction(() => document.activeElement?.closest("[data-decision-key],[data-decision-place]"))
    return page.evaluate(() => { const { decisionKey, decisionPlace } = (document.activeElement!.closest("[data-decision-key],[data-decision-place]") as HTMLElement).dataset; return decisionKey ?? decisionPlace })
  }
  const shown = () => page.evaluate(() => (window as any).__shown)

  await row.click()
  assert.equal(await place(), "coordinator_question:q1")
  await page.keyboard.press("Escape")

  // An action whose outcome nobody knows stands in the same section, under the Coordinator's name.
  await page.evaluate(() => (window as any).__show("unknown", true))
  await row.click()
  assert.equal(await place(), "settle:push-1")
  assert.equal(await shown(), 0, "what is answered in the list moves nothing else")
  await page.keyboard.press("Escape")

  // Answered a moment ago in another window: the press still leads somewhere.
  await page.evaluate(() => (window as any).__show("asked", false))
  await page.getByTestId("agent-activity").waitFor({ state: "detached" })
  await row.click()
  await page.waitForFunction(() => (window as any).__shown === 1)
  assert.deepEqual(errors, [])
})
