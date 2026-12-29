import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Side chat: a late refusal in Chat 2 cannot block Chat 1, but a new refusal in Chat 2 still has Retry", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/dynamic": "module.exports = () => () => null;" },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr';",
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError = () => {};",
      "app/studio/_components/CodevalancheStudioGitChangesPanel": "exports.CodevalancheStudioGitChangesPanel = () => null;",
      "app/studio/_components/CodevalancheStudioArtifactsPane": "exports.CodevalancheStudioArtifactsPane = () => null;",
      "app/studio/_components/containers/FileEditorContainer": "exports.FileEditorContainer = () => null;",
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation = () => {};",
      "app/studio/_components/containers/AgentChatContainer": "exports.AgentChatContainer = () => null;",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSideChatPanel } from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
      import { useCodevalancheStudioSideChat } from "@/app/studio/_components/containers/useCodevalancheStudioSideChat"
      import { CodevalancheStudioPaneContent } from "@/app/studio/_components/CodevalancheStudioPaneContent"
      import { writeCodevalancheStudioSideChatTabs, addCodevalancheStudioSideChatTab as add, CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as EMPTY } from "@/app/studio/_components/codevalancheStudioSideChatTabs"
      writeCodevalancheStudioSideChatTabs("w", add(add(EMPTY, "main", "side-a"), "main", "side-b"), localStorage)
      const conversations = [{id:"main",title:"Layout"},
        ...["side-a","side-b"].map(id=>({id,title:"Spacing",sideChat:true,forkedFromConversationId:"main"}))]
      window.reads = []
      const gate = new Promise(resolve=>{window.release=resolve})
      window.fetch = async (input,init) => {
        const path = new URL(String(input),location.href).pathname
        const method = init?.method ?? "GET"
        const id = path.split("/").at(-2)
        if(method!=="GET" || !path.endsWith("/report") || !["side-a","side-b"].includes(id)) {
          window.reads.push("Unexpected "+method+" "+path)
          throw Error("Unexpected request")
        }
        window.reads.push(id)
        if(id==="side-b"){
          const round=window.reads.filter(value=>value===id).length
          if(round===1) await gate
          if(round<=2) return Response.json({ok:false,error:"disk_busy"},{status:503})
        }
        return Response.json({ok:true,report:{conversationId:id,entries:[],entryTotal:0},agentLoopHistory:[]})
      }
      function App(){
        const [active, select] = React.useState("side-b")
        const controller = useCodevalancheStudioSideChat({workspaceId:"w",conversationId:"main",conversations,
          isActive:true,activeTabId:active,onActiveTabChange:select})
        return <section className="flex h-screen min-h-0 flex-col overflow-hidden" data-codevalanche-pane="chat" data-editor={controller.conversationId}>
          <CodevalancheStudioPaneContent kind="chat" selectedWorkspaceId="w" sideChat={controller} controls={null}
            sideChatActiveId={active} sideChatUnread={new Set()} onLastSideChatClosed={() => {}}
            renderSideChat={() => <CodevalancheStudioSideChatPanel controller={controller}
              selectedWorkspace={{id:"w"}} conversations={conversations} />} />
        </section>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 320, height: 320 },
  })
  type SideFixture={reads:string[],release():void}
  page.setDefaultTimeout(7500)
  const shot=async(n:number)=>{
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/deep-side-"+n+".png",animations:"disabled"})
  }
  const pane=page.locator('[data-codevalanche-pane="chat"]')
  const a=page.getByRole("tab",{name:"Chat 1",exact:true})
  const b=page.getByRole("tab",{name:"Chat 2",exact:true})
  const retry=page.getByRole("button",{name:"Retry",exact:true})
  const reads=()=>page.evaluate(()=>(window as unknown as SideFixture).reads)
  await page.waitForFunction(()=>(window as unknown as SideFixture).reads.includes("side-b"))
  await b.focus()
  await shot(1)
  await a.press("Enter")
  await page.getByRole("tab",{name:"Chat 1",selected:true}).waitFor()
  await shot(2)
  await page.evaluate(async ()=>{
    const fixture=window as unknown as SideFixture
    fixture.release()
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
  })
  await page.locator('[data-editor="side-a"],[data-testid="codevalanche-studio-side-chat-error"]').first().waitFor()
  await shot(3)
  const afterOld={editor:await pane.getAttribute("data-editor"),wrongRetry:await retry.isVisible(),
    selected:await a.getAttribute("aria-selected"),reads:await reads()}
  // Recover on the broken version too, so both versions exercise a real second refusal.
  if(afterOld.wrongRetry) await retry.press("Enter")
  await page.locator('[data-editor="side-a"]').waitFor()
  await b.press("Enter")
  await retry.waitFor()
  await retry.focus()
  await shot(4)
  const reachable=await retry.evaluate(node=>{
    const rect=node.getBoundingClientRect()
    return rect.left>=0 && rect.right<=innerWidth && rect.top>=0 && rect.bottom<=innerHeight &&
      node.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))
  })
  await page.keyboard.press("Enter")
  await page.locator('[data-editor="side-b"]').waitFor()
  await shot(5)
  const focus=await b.evaluate(el=>el===document.activeElement)
  t.diagnostic(JSON.stringify({afterOld,reachable,focus,reads:await reads()}))
  assert.deepEqual(errors,[])
  assert.deepEqual(await reads(),["side-b","side-a","side-b","side-b"])
  assert.deepEqual({afterOld,reachable,focus},{
    afterOld:{editor:"side-a",wrongRetry:false,selected:"true",reads:["side-b","side-a"]},
    reachable:true,focus:true,
  })
})
