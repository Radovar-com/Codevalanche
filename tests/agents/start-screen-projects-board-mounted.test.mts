import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

// 27 Dec 2026: with no project made yet, "Projects" in the sidebar of the start screen opened nothing.
test("with no project, Projects opens its board over the start screen and keeps what was typed there", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=>'ltr'",
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioNewBarEnabled=()=>true;exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/ProviderIcon": "exports.ProviderIcon=()=>null",
      "app/studio/_components/CodevalancheStudioRunningWorkNotice": "exports.CodevalancheStudioRunningWorkNotice=()=>null",
      "app/studio/_components/CodevalancheStudioSettingsDialog": "exports.CodevalancheStudioSettingsDialog=()=>null",
      // The real header and the real board, without the lists' reads.
      "app/studio/_components/CodevalancheStudioConversationSidebar": `const React=require('react');
        const {CodevalancheStudioSidebarHeader:Header}=require('@/app/studio/_components/CodevalancheStudioConversationSidebarButtons');
        const {CodevalancheStudioProjectsBoard:Board}=require('@/app/studio/_components/CodevalancheStudioHomeBoards');
        const {useCodevalancheStudioHomeBoards}=require('@/app/studio/_components/codevalancheStudioHomeBoardsStore');
        const noop=()=>{};
        exports.CodevalancheStudioConversationSidebar=props=>{const {board}=useCodevalancheStudioHomeBoards();
          return React.createElement('nav',null,
            React.createElement(Header,{showCodevalancheIdentity:true,newBarEnabled:true,homeBoard:board,creating:false,onStartNewTask:noop,onOpenSearch:noop,onOpenAutomations:noop}),
            board==='projects'?React.createElement(Board,{projects:[],onOpen:noop,onToggleFavorite:noop,onNewProject:props.onNewProject}):null)};`,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioShellEmptyState as Empty} from "@/app/studio/_components/CodevalancheStudioShellEmptyState"
      import {closeCodevalancheStudioHomeBoard} from "@/app/studio/_components/codevalancheStudioHomeBoardsStore"
      const tasks={id:"tasks",name:"Tasks",reservedRole:"tasks_home"}, noop=()=>{}
      window.closeBoard=closeCodevalancheStudioHomeBoard
      function App(){
        const [missing,setMissing]=React.useState(null)
        window.setMissing=setMissing
        return <Empty selectedWorkspace={null} missingIdentity={missing} startRailWorkspace={tasks} startRailConversations={[]} startScreenInUse={true}
          workspaces={[tasks]} sidebarWidth={240} getSidebarMaxWidth={()=>400} sidebarMinWidth={180} setStartScreenInUse={noop}
          isConversationSidebarCollapsed={false} isConversationSidebarPresent={true} desktopTitleBar={null} startHarness={{state:"unknown"}}
          isSettingsOpen={false} settingsWorkspace={null} settingsSection="general" handleSettingsOpenChange={noop} renderSettingsDialog={()=>null} />
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  page.setDefaultTimeout(5000)
  const prompt = page.getByTestId("codevalanche-start-task-prompt")
  await prompt.fill("not sent yet")
  await page.getByTestId("sidebar-board-projects").click()
  const board = page.getByTestId("board-projects")
  await board.waitFor()
  assert.match(await board.innerText(), /No projects yet/u)
  assert.equal(await board.getByTestId("board-first").count(), 1)
  assert.equal(await board.getByTestId("board-new").count(), 1, "one way to make the first, where it always is")
  assert.equal(await prompt.isVisible(), false, "the board stands in place of the start screen")

  await page.evaluate(() => (window as any).closeBoard())
  await prompt.waitFor()
  assert.equal(await prompt.inputValue(), "not sent yet")
  assert.equal(await board.count(), 0)

  // A link to a project that no longer exists still says so, whatever board was open.
  await page.getByTestId("sidebar-board-projects").click()
  await board.waitFor()
  await page.evaluate(() => (window as any).setMissing({ kind: "workspace", id: "gone" }))
  await page.getByText("could not be found").first().waitFor()
  assert.equal(await board.count(), 0)
  assert.deepEqual(errors, [])
})
