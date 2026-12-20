import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("adding a side chat withdraws the previous editor before the new copy is ready", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": "exports.translateCodevalancheStudio=key=>key;" },
    entry: `import React from 'react';import{createRoot}from'react-dom/client';
      import{useCodevalancheStudioSideChat}from'@/app/studio/_components/containers/useCodevalancheStudioSideChat';
      import{CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY,addCodevalancheStudioSideChatTab,writeCodevalancheStudioSideChatTabs}from'@/app/studio/_components/codevalancheStudioSideChatTabs';
      writeCodevalancheStudioSideChatTabs('workspace',addCodevalancheStudioSideChatTab(CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY,'parent','copy1'),localStorage);
      window.forkPending=false;window.drafts={};
      window.fetch=async route=>{
        if(route.endsWith('/parent/fork')){window.forkPending=true;return new Promise(resolve=>{window.releaseFork=()=>resolve({ok:true,status:200,json:async()=>({conversation:{id:'copy2',sideChat:true,forkedFromConversationId:'parent'}})})})}
        if(route.endsWith('/report'))return{ok:true,status:200,json:async()=>({ok:true,report:{entries:[]},agentLoopHistory:[]})};
        throw Error('unexpected route');
      };
      function App(){const[active,setActive]=React.useState('copy1');const[drafts,setDrafts]=React.useState({});
        const controller=useCodevalancheStudioSideChat({workspaceId:'workspace',conversationId:'parent',isActive:true,activeTabId:active,onActiveTabChange:setActive,conversations:[{id:'parent'}]});
        React.useEffect(()=>{window.__ready=true},[]);window.drafts=drafts;
        return <><button onClick={()=>controller.addTab()}>Add side chat</button><button onClick={()=>controller.selectTab('copy1')}>First</button>
          {controller.conversationId?<input data-testid="editor" data-owner={controller.conversationId} value={drafts[controller.conversationId]??''} onChange={e=>{const id=controller.conversationId,value=e.target.value;setDrafts(current=>({...current,[id]:value}))}/>:<span data-testid="loading"/>}</>}
      createRoot(document.getElementById('root')).render(<App/>);`,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const first = page.locator('[data-testid="editor"][data-owner="copy1"]')
  await first.fill("FIRST")
  await page.getByRole("button", { name: "Add side chat", exact: true }).click()
  await page.waitForFunction(() => (window as Window & { forkPending: boolean }).forkPending)
  assert.equal(await page.getByTestId("editor").count(), 0, "the old conversation must not remain editable during creation")
  await page.evaluate(() => (window as Window & { releaseFork(): void }).releaseFork())
  await page.locator('[data-testid="editor"][data-owner="copy2"]').fill("SECOND")
  await page.getByRole("button", { name: "First", exact: true }).click()
  assert.equal(await first.inputValue(), "FIRST")
  assert.deepEqual(await page.evaluate(() => (window as Window & { drafts: Record<string, string> }).drafts), { copy1: "FIRST", copy2: "SECOND" })
  assert.deepEqual(errors, [])
})
