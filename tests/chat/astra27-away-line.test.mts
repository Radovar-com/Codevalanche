import test from "node:test"
import assert from "node:assert/strict"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("returning to a chat summarizes unread results and pending questions only, with independent destinations",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    entry:`
      import {createRoot} from "react-dom/client"
      import {useRef} from "react"
      import {CodevalancheStudioChatAwayLine as Away} from "@/app/studio/_components/CodevalancheStudioChatAwayLine"
      const root=createRoot(document.getElementById("root"))
      function Chat({id,result,ask,near,owner,live,long,failed,stamp}){
        const chatScrollRef=useRef(null),chatInputRef=useRef(null)
        const turns=result?[{role:"assistant",id:result,serverEntry:{id:result,changedPaths:["a","b","a"]},body:"Fixed search",runId:result,
          terminalVerdict:live?null:failed?"error":"success",createdAt:new Date(stamp??Date.now()).toISOString(),liveStatus:live?"responding":null}]:[]
        const desktopAgentProjection=ask?{runId:"question",status:"waiting_user_input",
          pendingUserQuestion:{status:"waiting",requestId:ask}}:null
        const input={conversationId:id,selectedWorkspace:{id:"w"},composerDraftStorageSubject:{tenantId:"t",userId:owner||"p"},
          chatScrollRef,chatInputRef,desktopAgentProjection,desktopAgentRunHistory:[],agentLoopHistory:[]}
        return <section data-codevalanche-chat-workspace="w" data-codevalanche-chat-conversation={id}>
          <Away input={input} turns={turns}/>
          <div key={id} ref={chatScrollRef} style={{height:160,overflow:"auto"}}>
            {!near&&<div style={{height:280}}/>}
            {result&&<article style={{height:long?520:30}} data-message-id={result}><p className="cv-response-body">Fixed search</p></article>}
            {ask&&<><div style={{height:240}}/><div data-run-decision-ref={"run-decision:question:"+ask}>Continue?</div></>}
          </div>
          <textarea ref={chatInputRef}/>
        </section>
      }
      window.chat=props=>root.render(<Chat {...props}/>)
      window.chat({id:"a",result:"old"})
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  page.setDefaultTimeout(2500)
  const line=page.locator('[data-testid="chat-away-line"]:has(button)')
  const settle=()=>page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))))
  let now = await page.evaluate(()=>Date.now())
  const advance=async(ms:number)=>{ now+=ms; await page.clock.setFixedTime(new Date(now)) }
  const chat=async(id:string,props:Record<string,unknown>={},absence=60_000)=>{
    await advance(absence)
    await page.evaluate(props=>Reflect.get(window,"chat")(props),{...props,id})
    await settle()
  }
  const fire=async(event:string)=>{await page.evaluate(event=>window.dispatchEvent(new Event(event)),event);await settle()}
  await page.locator("article").waitFor()
  assert.equal(await line.count(),0)
  await chat("b")
  await chat("a",{result:"old"})
  assert.equal(await line.count(),0,"nothing changed")
  await chat("b")
  await chat("a",{result:"new",ask:"q"})
  assert.equal(await line.getByRole("button").count(),3)
  assert.match(await line.innerText(),/2 files changed/)
  await line.getByRole("button",{name:/Fixed search/}).click()
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute("data-message-id")),"new")
  await line.getByRole("button",{name:"Answer",exact:true}).click()
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute("data-run-decision-ref")),"run-decision:question:q")
  assert.equal(await line.count(),0)
  await chat("c")
  await fire("blur")
  await chat("c",{result:"fresh"})
  assert.equal(await line.count(),0)
  await fire("focus")
  assert.equal(await line.count(),1,"the app window returned")
  await page.locator("textarea").fill("Thanks")
  await settle()
  assert.equal(await line.count(),0)
  await chat("d")
  await chat("c",{result:"fresh"})
  assert.equal(await line.count(),0)
  await chat("d",{result:"already-visible",near:true})
  assert.equal(await line.count(),0)
  await chat("c",{result:"other",owner:"another"})
  assert.equal(await line.count(),0,"a different account has no visit")
  await chat("e")
  await chat("f")
  await chat("e",{result:"stream",live:true})
  assert.equal(await line.count(),0,"still writing")
  await chat("f",{result:"hidden"})
  assert.equal(await line.count(),1)
  await page.locator("article").scrollIntoViewIfNeeded()
  await settle()
  assert.equal(await line.count(),0)
  await chat("g")
  await chat("h")
  const started=await page.evaluate(()=>Date.now())
  await chat("g",{result:"later",live:true,stamp:started})
  await chat("g",{result:"later",stamp:started})
  assert.equal(await line.count(),0,"a reply still streaming on return finishes in the foreground")
  await chat("j")
  await chat("k")
  await chat("j",{result:"long",long:true})
  assert.match(await line.innerText(),/Fixed search/)
  await page.locator("article").evaluate(el=>el.scrollIntoView({block:"end"}))
  await settle()
  assert.equal(await line.count(),0,"an answer taller than the viewport has been read to the end")
  await chat("k",{result:"broken",failed:true})
  assert.match(await line.innerText(),/Failed/)
  await chat("m")
  await chat("n")
  await chat("m",{ask:"q2"})
  assert.equal(await line.getByRole("button").count(),2)
  await chat("m")
  assert.equal(await line.count(),0,"a resolved question disappears")
  await page.locator("section").evaluate(el=>el.setAttribute("aria-hidden","true"))
  await settle()
  await chat("m",{result:"behind-pane"})
  await page.locator("section").evaluate(el=>el.removeAttribute("aria-hidden"))
  await settle()
  assert.equal(await line.count(),1,"a hidden, mounted pane becomes visible")

  await chat("quick")
  await chat("neighbor")
  await chat("quick",{result:"short",ask:"q3"},59_999)
  assert.equal(await line.count(),0,"a quick switch must not interrupt typing with a catch-up line")
  assert.equal(await page.locator('[data-run-decision-ref="run-decision:question:q3"]').count(),1)
  await chat("neighbor")
  await chat("quick",{result:"minute"},60_000)
  assert.match(await line.innerText(),/While you were away · 1 minute/)
  await fire("blur")
  await chat("quick",{result:"short-blur"},4_000)
  await fire("focus")
  assert.equal(await line.count(),0,"a brief loss of window focus should not keep the previous summary")
  assert.deepEqual(errors,[])
})
