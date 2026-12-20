import assert from "node:assert/strict"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB, CODEVALANCHE_TEST_REPO_ROOT, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function mountProjectChat(t: TestContext) {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/navigation": "const router={push:()=>{}};exports.useRouter=()=>router;",
      "mermaid": "exports.__esModule=true;exports.default={};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB + "\ntranslator.has = key => key in COPY;",
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useCodevalancheUnreadConversationItems=()=>[];",
      "app/studio/_components/useCodevalancheRunningWork": "exports.useCodevalancheRunningWork=()=>({items:[]});",
      "app/studio/_components/CodevalancheWindowControls": "exports.useCodevalancheWindowControlsModel=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null;",
      "app/studio/_components/CodevalancheStudioProjectTabCard": "exports.CodevalancheStudioProjectTabCard=()=>null;",
    },
    entry: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {unstable_IdlePriority, unstable_scheduleCallback} from 'scheduler';
      import {CodevalancheStudioProjectTabBar} from '@/app/studio/_components/CodevalancheStudioProjectTabBar';
      import {ChatMessage} from '@/app/studio/_components/CodevalancheStudioChatTimeline';
      import {ConnectedServiceConversation} from '@/app/studio/_components/ConnectedServiceConversation';
      import {connectedServiceCommands} from '@/app/studio/_components/codevalancheConnectedServiceCommands';
      import {useConnectedServiceConversation} from '@/app/studio/_components/useConnectedServiceConversation';
      import {readCodevalancheStudioProjectTabs, updateCodevalancheStudioProjectTabs, writeCodevalancheStudioNewBarEnabled} from '@/app/studio/_components/codevalancheStudioProjectTabsStore';
      import {openCodevalancheStudioBoardProject, useCodevalancheStudioHomeBoards} from '@/app/studio/_components/codevalancheStudioHomeBoardsStore';
      document.body.prepend(Object.assign(document.createElement('div'),{id:'codevalanche-studio-top-bar-slot'}));
      const ws={id:'a',name:'Alpha',tenantId:'tenant',ownerId:'owner',rootDir:'C:/fixture/a',createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'};
      const beta={...ws,id:'b',name:'Beta',rootDir:'C:/fixture/b'};
      const probe=window.probe={reads:0,closes:0,bar:writeCodevalancheStudioNewBarEnabled,selection:[],tabs:readCodevalancheStudioProjectTabs,
        add:()=>updateCodevalancheStudioProjectTabs(s=>({...s,tabs:[...s.tabs,{workspaceId:'b',name:'Beta',conversationId:'cb'}]})),
        settle:()=>new Promise(resolve=>unstable_scheduleCallback(unstable_IdlePriority,resolve))};
      window.fetch=async url=>{
        if(url==='/api/codevalanche-desktop/agent/workspace-close') probe.closes++;
        else if(url==='/api/codevalanche-desktop/connected-services?workspaceId=a&conversationId=ca') {
          probe.reads++;
          if (probe.reply) return probe.reply();
        }
        else throw Error('unexpected request '+url);
        return new Response(JSON.stringify({ok:true,actions:[],available:probe.closes?['supabase']:[]}));
      };
      updateCodevalancheStudioProjectTabs(()=>({tabs:[{workspaceId:'a',name:'Alpha',conversationId:'ca'}],closed:[],home:null}));
      openCodevalancheStudioBoardProject('a');
      function Fixture(){
        const [active,setActive]=React.useState(false);
        probe.run=setActive;
        const {board}=useCodevalancheStudioHomeBoards();
        const services=useConnectedServiceConversation('a','ca',active);
        return <>
          <CodevalancheStudioProjectTabBar identityKey="demo" workspaces={[ws,beta]} selectedWorkspaceId="a"
            selectedConversationId="ca" selectedConversationTitle="Fixture" sidebarCollapsed={false}
            onToggleSidebar={()=>{}} onNavigateWorkspace={item=>probe.selection.push(item.conversationId)}/>
          <main inert={!!board} data-board={board} data-services={services.available.join(',')}>
            <ChatMessage title="Demo" workspaceId="a" conversationId="ca" createdAt="2026-11-17T08:40:00Z"
              id="answer" role="assistant" body="Complete." changedPaths={[]} changedFiles={[]} changedFileDiffs={[]}/>
            <section data-testid="services" data-commands={connectedServiceCommands(services.available, name=>name).map(c=>c.label).join(',')}>
              <ConnectedServiceConversation {...services}/>
            </section>
            <textarea/>
          </main>
        </>
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
      window.__ready=true;
    `,
  })
  // The close owner is reached through the tab bar. All four must be real modules in the browser fixture.
  for (const source of [
    "app/studio/_components/CodevalancheStudioProjectTabBar.tsx",
    "app/studio/_components/codevalancheStudioProjectTabClose.ts",
    "app/studio/_components/codevalancheStudioHomeBoardsStore.ts",
    "app/studio/_components/useConnectedServiceConversation.ts",
  ]) {
    assert.ok(script.includes(JSON.stringify(path.join(CODEVALANCHE_TEST_REPO_ROOT, source))), source)
  }
  return openCodevalancheChromiumBundle(t, script, { fakeClock: true })
}

test("only closing the last idle project suspends its service reads until reopen", async t => {
  const { page, errors } = await mountProjectChat(t)
  const project = page.getByRole("tab", { name: "Alpha", exact: true })
  const close = () => project.locator("..").getByTestId("project-tab-close").click()
  const settle = () => page.evaluate(() => (window as any).probe.settle())
  const reads = () => page.evaluate(() => (window as any).probe.reads)
  const wake = async () => {
    await page.clock.runFor(500)
    const start = await reads()
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await settle()
    const focus = await reads()
    await page.evaluate(() => window.dispatchEvent(new Event("codevalanche-connected-services-changed")))
    await settle()
    return [focus - start, (await reads()) - focus]
  }
  await project.waitFor()
  await settle()
  assert.ok(await reads() >= 1, "initial availability was read")
  await page.locator("textarea").fill("draft")
  await page.locator("textarea").evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(1, 4))
  const article = await page.getByTestId("studio-chat-message-assistant").elementHandle()
  await page.getByTestId("project-tab-home").click()
  await settle()
  assert.equal(await page.locator("main").getAttribute("data-board"), "projects")
  assert.deepEqual(await wake(), [1, 1], "switching boards keeps the subscription")
  await project.click()
  await close()
  await settle()
  assert.deepEqual(await page.evaluate(() => {
    const { tabs, closed } = (window as any).probe.tabs()
    return [tabs.length, closed[0].conversationId, (window as any).probe.closes, document.querySelector("main")!.inert]
  }), [0, "ca", 1, true])
  assert.equal(await article.evaluate(el => el.isConnected), true)
  assert.deepEqual(await wake(), [0, 0], "no focus or change reads after the last idle close")
  const before = await reads()
  await page.keyboard.press("Control+Shift+t")
  await project.waitFor()
  await settle()
  assert.equal(await reads(), before + 1)
  assert.deepEqual(await page.evaluate(() => (window as any).probe.selection), ["ca", "ca"])
  assert.equal(await page.locator("main").getAttribute("data-services"), "supabase")
  assert.deepEqual(await page.locator("textarea").evaluate((el: HTMLTextAreaElement) => [el.value, el.selectionStart, el.selectionEnd]), ["draft", 1, 4])
  assert.equal(await article.evaluate(el => el.isConnected), true)
  await page.evaluate(() => (window as any).probe.run(true))
  await settle()
  await close()
  await settle()
  assert.deepEqual(await wake(), [1, 1], "an active run stays live")
  const running = await reads()
  await page.clock.runFor(5100)
  assert.equal(await reads(), running + 1)
  await page.evaluate(() => (window as any).probe.run(false))
  await settle()
  assert.deepEqual(await wake(), [0, 0], "settling while still closed removes the subscription")
  await page.keyboard.press("Control+Shift+t")
  await project.waitFor()
  await page.getByTestId("project-tab-home").click()
  await settle()
  assert.deepEqual(await wake(), [1, 1], "the next board switch still keeps the subscription")
  await close()
  await settle()
  assert.deepEqual(await wake(), [0, 0], "the last tab can also be closed with Projects already in front")
  await page.keyboard.press("Control+Shift+t")
  await project.waitFor()
  await page.evaluate(() => (window as any).probe.add())
  const other = page.getByRole("tab", { name: "Beta", exact: true })
  await other.waitFor()
  await close()
  await settle()
  assert.equal(await page.locator("main").getAttribute("data-board"), "projects")
  assert.deepEqual(await wake(), [1, 1], "the leftmost tab returns to Projects but another tab remains")
  await page.keyboard.press("Control+Shift+t")
  await project.waitFor()
  await other.locator("..").getByTestId("project-tab-close").click()
  await close()
  await settle()
  assert.deepEqual(await wake(), [0, 0])
  const beforeReveal = await reads()
  await page.evaluate(() => (window as any).probe.bar(false))
  await settle()
  assert.equal(await reads(), beforeReveal + 1, "hiding the bar reveals the chat even if the board is still remembered")
  assert.deepEqual(await wake(), [1, 1])
  assert.deepEqual(errors, [])
})

test("reopening a closed project hides obsolete folder and service status until fresh availability", async t => {
  const { page, errors } = await mountProjectChat(t)
  const project = page.getByRole("tab", { name: "Alpha", exact: true })
  const panel = page.getByTestId("services")
  const settle = () => page.evaluate(() => (window as any).probe.settle())
  const reads = () => page.evaluate(() => (window as any).probe.reads)
  const update = async (value: string) => {
    await page.evaluate(id => {
      const probe = (window as any).probe
      probe.reply = () => new Response(JSON.stringify(id === "missing" ? { error: "workspace_folder_missing" }
        : { ok: true, actions: [], available: id ? [id] : [] }))
      window.dispatchEvent(new Event("codevalanche-connected-services-changed"))
    }, value)
    await settle()
  }
  const visible = async () => ({
    text: await panel.innerText(),
    missing: await panel.getByTestId("connected-services-folder-missing").isVisible(),
    commands: await panel.getAttribute("data-commands"),
  })
  const empty = { text: "", missing: false, commands: "" }
  const observations = []
  await project.waitFor()
  await settle()
  for (const prior of ["missing", "supabase"]) {
    await update(prior)
    const previous = await visible()
    if (prior === "missing") assert.equal(previous.missing, true)
    else assert.deepEqual(previous, { text: "Available here: Supabase", missing: false, commands: "/supabase" })
    await project.locator("..").getByTestId("project-tab-close").click()
    await settle()
    const closed = await reads()
    await update("")
    const before = await reads()
    await page.evaluate(() => {
      const probe = (window as any).probe
      probe.reply = () => new Promise(resolve => { probe.release = resolve })
    })
    await page.keyboard.press("Control+Shift+t")
    await project.waitFor()
    await settle()
    assert.equal(await page.locator("main").getAttribute("data-board"), null)
    const pending = await visible()
    const reopened = await reads()
    await page.evaluate(() => {
      const probe = (window as any).probe
      probe.release?.(new Response("{}", { status: 503 }))
      probe.release = null
    })
    await settle()
    const failed = await visible()
    await update("vercel")
    const recovered = await visible()
    observations.push({ prior, previous, whileClosed: before - closed, onReopen: reopened - before, pending, failed, recovered })
  }
  t.diagnostic(JSON.stringify(observations))
  assert.deepEqual(errors, [])
  for (const row of observations) {
    assert.deepEqual(row.pending, empty, row.prior)
    assert.deepEqual([row.whileClosed, row.onReopen], [0, 1])
    assert.deepEqual(row.failed, { ...empty, text: "Service activity could not be loaded." })
    assert.deepEqual(row.recovered, { text: "Available here: Vercel", missing: false, commands: "/vercel" })
  }
})
