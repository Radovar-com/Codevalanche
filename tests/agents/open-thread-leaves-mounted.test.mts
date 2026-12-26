import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { codevalancheStudioPanesFixtureStubs } from "../_helpers/codevalancheStudioPanesFixture.mts"

// F01: the open thread is left by Escape when nothing inside wanted it, and in a narrow window it has the whole area.
const chat = `const R=require('react');exports.AgentChatContainer=()=>R.createElement('div',{'data-testid':'chat'},
  R.createElement('button',null,'Approve'),R.createElement('button',{onKeyDown:e=>{if(e.key==='Escape')e.preventDefault()}},'Recording'),
  R.createElement('input',{'aria-label':'Find'}),R.createElement('div',{role:'menu'},R.createElement('button',null,'Item')),
  R.createElement('div',{'data-testid':'codevalanche-composer-editor-row'},R.createElement('textarea',{'aria-label':'Box',onKeyDown:e=>{if(e.key==='Escape'&&window.__running){e.preventDefault();window.__stops++}}})))`
const entry = `
  import React from 'react';import{createRoot}from'react-dom/client';import{TooltipProvider}from'@/components/ui/tooltip';
  import{useCodevalancheStudioPanes}from'@/app/studio/_components/useCodevalancheStudioPanes';
  import{CodevalancheStudioPaneWorkspace as Workspace}from'@/app/studio/_components/CodevalancheStudioPaneWorkspace';
  import{CodevalancheStudioPaneHost as Host}from'@/app/studio/_components/CodevalancheStudioPaneHost';
  import{CodevalancheStudioProjectWorkerPanel as Thread}from'@/app/studio/_components/CodevalancheStudioProjectWorkerPanel';
  window.fetch=async url=>String(url).includes('/report')?Response.json({ok:true,report:{workspaceId:'w1',entries:[],entryTotal:0,modelId:'m',permissionMode:'read-only'},agentLoopHistory:[]}):Response.json({ok:true,settings:{},providerReadiness:[]});window.__stops=0;window.__running=false;window.__backs=0;
  const subject={tenantId:'t',userId:'u'};
  function App(){const composerHostRef=React.useRef(null),[thread,setThread]=React.useState(true);
    const panes=useCodevalancheStudioPanes({workspaceId:'w1',conversationId:'coord',composerHostRef});window.__panes=panes;window.__thread=setThread;
    return <TooltipProvider><div style={{height:'100vh',display:'grid'}}><Workspace panes={panes} sidebarCollapsed={false} frame="chat">
      <div ref={composerHostRef} data-testid="talk"><textarea aria-label="Coordinator box"/></div>
      <Host panes={panes} renderPane={(kind,chrome)=>thread?<Thread target={{...subject,workspaceId:'w1',coordinatorConversationId:'coord',conversationId:'chat-a',title:'Import'}} controls={chrome.controls} visible={!chrome.hidden}
        onBack={()=>{window.__backs++;setThread(false)}} composerDraftStorageSubject={subject} workspaces={[]} selectedWorkspace={{id:'w1'}} previewSession={null} workspaceModelPreference={null} intakeReport={null} latestWorkspaceSnapshotId={null}/>
        :<div data-testid="list">{chrome.controls}</div>}/>
    </Workspace></div></TooltipProvider>}
  createRoot(document.getElementById('root')).render(<App/>);window.__ready=true;`

async function mount(t: TestContext, width: number) {
  const { page, errors } = await mountMotionRegression(t, { ...codevalancheStudioPanesFixtureStubs({ "app/studio/_components/containers/AgentChatContainer": chat }), entry }, { viewport: { width, height: 700 } })
  page.setDefaultTimeout(10_000)
  await page.getByTestId("talk").waitFor()
  return { page, errors, backs: () => page.evaluate(() => (window as any).__backs), openThread: async () => {
    await page.evaluate(() => { (window as any).__thread(true); (window as any).__panes.open("worker") }); await page.getByTestId("chat").waitFor() } }
}

test("Escape goes back to the list only when nothing inside the thread uses it", async t => {
  const { page, backs, openThread } = await mount(t, 1400)
  await openThread()
  const press = async (target: ReturnType<typeof page.getByRole>) => { await target.focus(); await page.keyboard.press("Escape") }
  await press(page.getByRole("button", { name: "Recording" }))
  await press(page.getByRole("textbox", { name: "Find" }))
  await press(page.getByRole("button", { name: "Item" }))
  await press(page.getByRole("textbox", { name: "Coordinator box" }))
  await page.getByRole("textbox", { name: "Box", exact: true }).dispatchEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true })
  await page.evaluate(() => { (window as any).__running = true })
  await press(page.getByRole("textbox", { name: "Box", exact: true }))
  assert.equal(await page.evaluate(() => (window as any).__stops), 1, "in the box of a running agent Escape is Stop")
  assert.equal(await backs(), 0)
  await page.evaluate(() => { (window as any).__running = false })
  await press(page.getByRole("textbox", { name: "Box", exact: true }))
  await page.getByTestId("list").waitFor()
  assert.equal(await backs(), 1, "with nothing to stop it goes back")
  await openThread()
  await press(page.getByRole("button", { name: "Approve" }))
  await page.getByTestId("list").waitFor()
  assert.equal(await backs(), 2, "on a decision it leaves too, and answers nothing")
})

test("in a narrow window the thread takes the whole area, Back and Close stay in reach, and Close shows the Coordinator", async t => {
  const { page, openThread } = await mount(t, 640)
  await page.getByRole("textbox", { name: "Coordinator box" }).waitFor()
  assert.equal(await page.getByTestId("chat").count(), 0, "nothing covers the Coordinator at the start")
  await openThread()
  const area = (await page.getByTestId("codevalanche-pane-workspace").boundingBox())!
  const thread = (await page.getByTestId("project-worker-panel").boundingBox())!
  assert.ok(thread.width >= area.width - 4 && thread.height >= area.height - 4, JSON.stringify({ area, thread }))
  assert.equal(await page.getByRole("textbox", { name: "Coordinator box" }).count(), 0, "what is covered is not offered to the keyboard or a screen reader")
  await page.getByTestId("project-worker-back").click()
  await page.getByTestId("list").getByRole("button", { name: /close/iu }).first().click()
  await page.getByRole("textbox", { name: "Coordinator box" }).waitFor()
  assert.equal(await page.getByTestId("list").count(), 0)
})
