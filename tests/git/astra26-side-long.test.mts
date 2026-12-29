import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Side chat keeps a long copy note readable without hiding the latest reply or editor at 150%", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation = () => {};",
      "app/studio/_components/containers/AgentChatContainer": "exports.AgentChatContainer = props => window.Thread(props)",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioSideChatPanel} from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
      import {CodevalancheStudioPaneHeader, CodevalancheStudioPaneControls, CodevalancheStudioPaneTabs} from "@/app/studio/_components/CodevalancheStudioPaneChrome"
      import {Textarea} from "@/components/ui/textarea"
      const title="Review checkout, the saved address, payment confirmations and invoice delivery on the international storefront — " +
        "compare the latest monthly export with the previous version before approving the release for all outlets in Manchester"
      const entries=Array.from({length:60},(_,i)=>({kind:i%2?"agent":"user",origin:{taskId:"side"},
        body:i===59?"Use the June report.":"Review invoice "+(i+1),createdAt:"2026-12-27T06:00:00Z"}))
      window.actions=[]
      // A scrolling transcript and the real textarea stand in for the reserved chat container.
      window.Thread=({children,conversation})=>{
        const log=React.useRef(null)
        const [draft,setDraft]=React.useState("")
        React.useLayoutEffect(()=>{
          const list=log.current
          const pin=()=>{list.scrollTop=list.scrollHeight}
          pin()
          const observer=new ResizeObserver(pin)
          observer.observe(list)
          return ()=>observer.disconnect()
        },[])
        return <>
          {children({onAddTerminalSelectionToChat:text=>{window.actions.push("read");setDraft(text)}})}
          <div ref={log} role="log" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto px-3 text-sm">
            {conversation.entries.map((entry,i)=><p key={i}>{entry.body}</p>)}
          </div>
          <div className="shrink-0 p-3"><Textarea style={{maxHeight:64}} aria-label="Side draft" rows={2} value={draft} onChange={e=>setDraft(e.target.value)}/></div>
        </>
      }
      const controls=<CodevalancheStudioPaneControls kind="chat" name="Side chat" maximized={false} onClose={()=>{}} onToggleMaximized={()=>{}}/>
      createRoot(document.getElementById("root")).render(
        <main className="flex flex-col overflow-hidden" style={{height:314}}>
          <CodevalancheStudioPaneHeader controls={controls}>
            <CodevalancheStudioPaneTabs testId="side-tabs" ariaLabel="Chats" tabs={[{id:"side",label:"Chat 1"}]} activeId="side"
              onSelect={()=>{}} onClose={()=>{}} closeLabel={()=>"Close chat"} onAdd={()=>{}} addLabel="New chat" />
          </CodevalancheStudioPaneHeader>
          <CodevalancheStudioSideChatPanel controller={{conversationId:"side",records:{},report:{entries},agentLoopHistory:[]}}
            selectedWorkspace={{id:"w"}} mainEntries={[{kind:"user",body:"Check the totals.",createdAt:"2026-12-27T06:00:00Z"}]}
            onAddToMainComposer={text=>window.actions.push(text)}
            conversations={[{id:"main",title},{id:"side",title:"Chat 1",sideChat:true,forkedFromConversationId:"main",forkedAt:"2026-12-27T05:50:00Z"}]}/>
        </main>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"dark",viewport:{width:552,height:471},
  })
  await page.evaluate(()=>{document.documentElement.style.zoom="150%"})
  const note=page.getByTestId("codevalanche-studio-side-chat-copy").locator("p").first()
  const read=page.getByTestId("codevalanche-studio-side-chat-read-main")
  const add=page.getByTestId("codevalanche-studio-side-chat-send-main")
  const reply=page.getByText("Use the June report.",{exact:true})
  const editor=page.getByRole("textbox",{name:"Side draft"})
  await editor.waitFor({state:"attached"})
  await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
  const issues:string[]=[]
  async function inspect(step:number) {
    assert.equal(await editor.evaluate(el=>el instanceof HTMLTextAreaElement && el.offsetHeight),64,"the control textarea stays two lines tall")
    if(shotsFolder) await page.screenshot({path:shotsFolder+"/side-long-"+step+".png",animations:"disabled"})
    for(const [name,target] of [["read",read],["add",add],["reply",reply],["editor",editor]] as const) {
      const shown=await target.evaluate(el=>{
        const r=el.getBoundingClientRect()
        return r.height>0 && r.top>=0 && r.bottom<=innerHeight+1 && r.left>=0 && r.right<=innerWidth+1
          && [r.top+2,r.bottom-2].every(y=>el.contains(document.elementFromPoint(r.left+r.width/2,y)))
      })
      if(!shown) issues.push(step+" "+name)
    }
  }
  await inspect(1)
  assert.match(await note.innerText(),/Manchester[\s\S]*same project files\./)
  const scrollable=await note.evaluate(el=>el.scrollHeight>el.clientHeight+1 && /auto|scroll/.test(getComputedStyle(el).overflowY))
  if(scrollable) {
    await note.press("End")
    await page.waitForFunction(()=>{const p=document.querySelector('[data-testid="codevalanche-studio-side-chat-copy"] p')!;return p.scrollTop+p.clientHeight>=p.scrollHeight-1})
  }
  if(!await note.evaluate(el=>{
    const range=document.createRange()
    range.selectNodeContents(el)
    const bottom=range.getBoundingClientRect().bottom
    return bottom<=innerHeight+1 && bottom<=el.getBoundingClientRect().bottom+1
  })) issues.push("end of explanation")
  await inspect(2)
  await read.press("Enter")
  assert.match(await editor.inputValue(),/Check the totals\./)
  await page.keyboard.press("Tab")
  assert.ok(await add.evaluate(el=>el===document.activeElement))
  await page.keyboard.press("Enter")
  await page.keyboard.press("Tab")
  assert.ok(await editor.evaluate(el=>el===document.activeElement))
  await page.keyboard.press("Control+End")
  await page.keyboard.type(" Confirm July.")
  assert.match(await editor.inputValue(),/Check the totals\. Confirm July\.$/)
  await inspect(3)
  await page.setViewportSize({width:480,height:471})
  await inspect(4)
  const actions:string[]=await page.evaluate(()=>Reflect.get(window,"actions"))
  assert.equal(actions.length,2)
  assert.equal(actions[0],"read")
  assert.match(actions[1]!,/Use the June report\./)
  assert.deepEqual(errors,[])
  assert.deepEqual(issues,[])
})
