import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { chromeOnly } from "../helpers/mixBrowser.mts"

// The real project tabs, with Pages open over a conversation that has unfinished work.
test("every tab that leaves the conversation asks with Pages out of the way", chromeOnly, async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/navigation": "const router={push:href=>window.lab.went.push(href)};exports.useRouter=()=>router;", "mermaid": "exports.__esModule=true;exports.default={};" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "const unread=[{workspaceId:'shop',conversationId:'c2',title:'Two'}];exports.useCodevalancheUnreadConversationItems=()=>unread;",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null;",
      "app/studio/_components/AgentActivity": "exports.AgentActivity=p=>require('react').createElement('button',{'data-testid':'activity-row',onClick:()=>p.onOpen({workspaceId:'shop',workspaceName:'Shop',conversationId:'c2',conversationTitle:'Two'})},'Two');",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioProjectTabBar } from "@/app/studio/_components/CodevalancheStudioProjectTabBar"
      import { updateCodevalancheStudioProjectTabs, writeCodevalancheStudioNewBarEnabled } from "@/app/studio/_components/codevalancheStudioProjectTabsStore"
      import { showCodevalancheStudioHomeBoard } from "@/app/studio/_components/codevalancheStudioHomeBoardsStore"
      import { registerStudioMixProtection } from "@/app/studio/_components/codevalancheStudioMixProtection"
      import { requestCodevalancheStudioNextWaitingConversation } from "@/app/studio/_components/codevalancheStudioNextWaitingConversation"
      document.body.prepend(Object.assign(document.createElement("div"),{id:"codevalanche-studio-top-bar-slot"}))
      writeCodevalancheStudioNewBarEnabled(true)
      const lab=window.lab={asked:0,went:[],next:requestCodevalancheStudioNextWaitingConversation,cover:()=>showCodevalancheStudioHomeBoard("pages"),
        board:()=>JSON.parse(sessionStorage.getItem("codevalanche-studio:home-boards:v1")).board}
      registerStudioMixProtection(()=>"Discard edits?",()=>{lab.asked++;return true})
      window.fetch=async()=>Response.json({ok:true,runs:[],conversations:[],settings:{},items:[],requests:[],openActions:[]})
      const projects=["home","shop"].map(id=>({id,name:id,tenantId:"t",ownerId:"u",rootDir:"C:/"+id,createdAt:"2026-12-01T00:00:00Z",updatedAt:"2026-12-01T00:00:00Z"}))
      updateCodevalancheStudioProjectTabs(state=>({...state,tabs:projects.map(({id,name})=>({workspaceId:id,name,conversationId:id==="home"?"c1":"c2"}))}))
      createRoot(document.getElementById("root")).render(<CodevalancheStudioProjectTabBar identityKey="demo" workspaces={projects} selectedWorkspaceId="home"
        selectedConversationId="c1" sidebarCollapsed={false} onToggleSidebar={()=>{}} onNavigateWorkspace={item=>lab.went.push(item.workspaceId)}/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { viewport: { width: 1180, height: 700 } })
  page.setDefaultTimeout(6000)
  const tab = (name: string) => page.getByTestId("project-tab").filter({ hasText: name })
  await tab("shop").waitFor()
  const ways: [string, () => Promise<unknown>][] = [
    ["closing the open tab", () => page.getByTestId("project-tab-close").first().click({ force: true })],
    ["another tab", () => tab("shop").click()],
    ["Agent activity", () => page.getByTestId("activity-row").click()],
    ["next waiting", () => page.evaluate("window.lab.next()")],
  ]
  for (const [index, [name, leave]] of ways.entries()) {
    await page.evaluate("window.lab.cover()")
    await leave()
    assert.deepEqual(await page.evaluate("[lab.asked, lab.went, lab.board()]"), [index + 1, [], null], name)
  }
  assert.deepEqual(errors, [])
})
