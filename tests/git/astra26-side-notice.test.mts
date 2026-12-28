import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("empty side chat advice expires when an answer or main update arrives and stays with its tab", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation = () => {};",
      "app/studio/_components/containers/AgentChatContainer": "exports.AgentChatContainer = props => props.children({onAddTerminalSelectionToChat: text => window.calls.push(text)});",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSideChatPanel } from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
      const root=createRoot(document.getElementById("root"))
      window.calls=[]
      const old={kind:"agent",body:"Previous notes",origin:{taskId:"main"},createdAt:"2026-12-01T10:00:00Z"}
      window.show=(step,id="side")=>{
        const entries=step>=2?[old,{kind:"agent",body:"Use a shorter title.",origin:{taskId:id}}]:[old]
        const mainEntries=step>=3?[old,{kind:"user",body:"Review the footer.",createdAt:"2026-12-02T10:00:00Z"}]:[old]
        const title=id==="side"?"Order history":"Refunds"
        root.render(<main data-step={step}>
          <div className="p-3">{title}</div>
          <CodevalancheStudioSideChatPanel controller={{conversationId:id,records:{},report:{entries},agentLoopHistory:[]}}
            selectedWorkspace={{id:"w"}} mainEntries={mainEntries} onAddToMainComposer={text=>window.calls.push(text)}
            conversations={[{id:"main",title},{id,title:"Side chat",sideChat:true,forkedFromConversationId:"main",forkedAt:old.createdAt}]}/>
          {step>=2 && <p className="p-3">{entries.at(-1).body}</p>}
        </main>)
      }
      window.show(0)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(), language:"en", theme:"light",viewport:{width:432,height:300},
  })
  const action=page.getByTestId("codevalanche-studio-side-chat-send-main")
  const read=page.getByTestId("codevalanche-studio-side-chat-read-main")
  const advice=page.getByTestId("codevalanche-studio-side-chat-copy").getByRole("status")
  const show=async(step:number,id="side")=>{
    await page.evaluate(([n,key])=>Reflect.get(window,"show")(n,key),[step,id])
    await page.locator("main[data-step='"+step+"']").waitFor()
  }
  const shot=async(n:number)=>{
    if (shotsFolder) await page.screenshot({path:shotsFolder+"/side-notice-"+n+".png"})
  }
  await action.press("Enter")
  await advice.waitFor()
  await shot(1)
  await show(1,"other")
  await shot(2)
  const other=await advice.count()
  await show(0)
  await action.press("Enter")
  await advice.waitFor()
  await show(1)
  assert.equal(await advice.innerText(),"No answer to add yet.")
  await show(2)
  await shot(3)
  const answered=await advice.count()
  await read.press("Enter")
  await advice.waitFor()
  assert.equal(await advice.innerText(),"Nothing new in the main conversation since the copy.")
  await show(3)
  await shot(4)
  const updated=await advice.count()
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,"calls")),[])
  await read.press("Enter")
  await action.press("Enter")
  const calls:string[]=await page.evaluate(()=>Reflect.get(window,"calls"))
  assert.equal(calls.length,2)
  assert.match(calls[0]!,/Review the footer\.$/)
  assert.match(calls[1]!,/Use a shorter title\.$/)
  assert.deepEqual(errors,[])
  assert.deepEqual({other,answered,updated},{other:0,answered:0,updated:0})
})
