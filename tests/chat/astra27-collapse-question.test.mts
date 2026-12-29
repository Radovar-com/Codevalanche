import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN, CODEVALANCHE_STUDIO_MESSAGES_AR } from "../helpers/localizedTexts.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"

for (const language of ["en", "ar"]) {
  test(`an unanswered question can fold above the composer without losing or sending the draft (${language})`, async t => {
    const rtl = language === "ar"
    const messages = rtl ? CODEVALANCHE_STUDIO_MESSAGES_AR : CODEVALANCHE_STUDIO_MESSAGES_EN
    const script = await buildCodevalancheChromiumBundle({
      stubsBySpec: {
        "next/link": "module.exports='a'",
        "next/navigation": "exports.useSearchParams=()=>new URLSearchParams()",
      },
      stubsByModule: {
        "lib/localization/codevalancheStudioLocalization": createCodevalancheStudioTranslatorStub(messages, language),
      },
      entry: `
        import {createRoot} from "react-dom/client"
        import {createPortal} from "react-dom"
        import {useState} from "react"
        import {AgentChatBlockingSlotProvider, useAgentChatBlockingSlot} from "@/app/studio/_components/containers/agentChatBlockingSlot"
        import {studioRequestDraftKeys,studioRequestDraftScope} from "@/app/studio/_components/codevalancheStudioRequestDrafts"
        import {CollapsibleProviderQuestion as Question} from "@/app/studio/_components/CollapsibleProviderQuestion"
        import {CodevalancheStudioTranscriptSurface as Transcript,CodevalancheStudioAssistantMessageSurface as Body,
          CodevalancheStudioUserMessageText as Message} from "@/app/studio/_components/CodevalancheStudioChatMessageView"
        import {CodevalancheStudioComposerForm as Form,CodevalancheStudioComposerSurface as Surface} from "@/app/studio/_components/CodevalancheStudioComposerSurface"
        import {CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS as column} from "@/app/studio/_components/codevalancheStudioChatPanelShared"
        const ar=${rtl}
        const scope=studioRequestDraftScope({tenantId:"team",userId:"user"},"project","maps")
        window.sent=[]
        function Chat() {
          const {slot,registerSlot}=useAgentChatBlockingSlot()
          const [occurrence,change]=useState(1)
          window.change=change
          const question={requestId:"map",status:"waiting",requestedAt:"2026-01-02T10:00:0"+occurrence+"Z",questions:[{
            id:"region",prompt:ar?"أي المناطق تريد حفظها؟":"Which areas should be saved?",
            multiSelect:true,allowOther:true,options:occurrence===3
              ? Array.from({length:25},(_,i)=>({id:String(i),label:"Trail "+i}))
              : [{id:"north",label:ar?"الشمال":"North"}, {id:"south",label:ar?"الجنوب":"South"}],
          }]}
          const draftKey=studioRequestDraftKeys(scope,{runId:"run",pendingUserQuestion:question}).question
          return <section className="cv-visual-chat flex h-screen flex-col bg-[var(--cv-bg)] text-[var(--cv-fg)]" dir={ar?"rtl":"ltr"}>
            <Transcript>
              <Message body={ar?"اجعل الخريطة متاحة بدون إنترنت.":"Make the map work offline."}/>
              <Body><p>{ar?"تُحفظ الخريطة على هاتفك وتفتح بدون إشارة.":"The map is saved on your phone and opens without a signal."}</p></Body>
              {slot && createPortal(<div data-run-decision-ref="run-decision:question:map" data-timeline-part-blocking="true">
                <Question key={draftKey} draftKey={draftKey} question={question} isSubmitting={false}
                  onSubmit={answers=>window.sent.push(answers)} onCancel={()=>window.sent.push("cancel")}/>
              </div>,slot)}
            </Transcript>
            <div ref={registerSlot} data-codevalanche-composer-blocking-slot="true" className={column+" relative z-20 shrink-0 space-y-2 pb-2 empty:hidden"}/>
            <Form isNewConversationDraft={false}>
              <Surface isNewConversationDraft={false}><textarea aria-label="Draft" className="block h-8 w-full resize-none bg-transparent text-platform-body"
                placeholder={ar?"اكتب ما تريد تغييره":"Describe a change"}/></Surface>
            </Form>
          </section>
        }
        createRoot(document.getElementById("root")).render(<AgentChatBlockingSlotProvider><Chat/></AgentChatBlockingSlotProvider>)
        window.__ready=true
      `,
    })
    const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
      viewport:{width:920,height:620},language,direction:rtl?"rtl":"ltr",initialCss:await onboardingBrowserCss(),
    })
    page.setDefaultTimeout(3500)
    const request=page.locator("[data-codevalanche-composer-blocking-slot] [data-run-decision-ref]")
    const answer=request.getByTestId("provider-question-other")
    const north=request.getByRole("checkbox").first()
    const collapse=request.getByRole("button",{name:String(messages["studio.core.showLess"])})
    const open=request.getByRole("button",{name:String(messages["studio.remaining.open"]),exact:true})
    const draft=rtl?"والممر الغربي":"And the west trail"
    const sent=()=>page.evaluate(()=>Reflect.get(window,"sent"))
    await north.click()
    await answer.fill(draft)
    const shots=async (state:string)=>{
      for(const width of [920,340]) for(const theme of ["light","dark"] as const){
        await page.setViewportSize({width,height:620})
        await page.emulateMedia({colorScheme:theme})
        await page.evaluate(({rtl,theme})=>{
          document.documentElement.dir=rtl?"rtl":"ltr"
          document.documentElement.classList.toggle("dark",theme==="dark")
        },{rtl,theme})
        await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
        const geometry=await request.evaluate(node=>{
          const row=node.getBoundingClientRect()
          return {height:row.height,aboveEditor:row.bottom<=document.querySelector("textarea")!.getBoundingClientRect().top,
            fits:node.scrollWidth<=node.clientWidth && document.documentElement.scrollWidth<=innerWidth}
        })
        if(getEnvironment().ASTRA_SHOTS) await page.screenshot({path:`${getEnvironment().ASTRA_SHOTS}/${state}-${language}-${theme}-${width}.png`,animations:"disabled"})
        assert.ok(geometry.aboveEditor && geometry.fits,JSON.stringify(geometry))
        if(state==="folded") assert.ok(geometry.height<80)
      }
    }
    await shots("expanded")
    assert.equal(await collapse.count(),1,"a waiting question must be collapsible")
    await collapse.press("Enter")
    assert.equal(await open.getAttribute("aria-expanded"),"false")
    assert.ok(await open.evaluate(button=>document.activeElement===button))
    assert.ok((await request.innerText()).includes(String(messages["studio.phoneNotification.question.title"])))
    assert.equal(await request.getByRole("button").count(),1)
    assert.equal(await answer.isVisible(),false)
    await shots("folded")
    await open.press("Space")
    assert.equal(await collapse.getAttribute("aria-expanded"),"true")
    assert.equal(await answer.inputValue(),draft)
    assert.equal(await north.getAttribute("aria-checked"),"true")
    await collapse.click()
    // Activity and the away summary focus the real request anchor.
    await request.evaluate(node=>{node.tabIndex=-1; node.focus()})
    await answer.waitFor()
    assert.equal(await answer.inputValue(),draft)
    await collapse.click()
    await page.evaluate(()=>Reflect.get(window,"change")(2))
    await answer.waitFor()
    assert.equal(await answer.inputValue(),"")
    assert.equal(await north.getAttribute("aria-checked"),"false")
    await page.evaluate(()=>Reflect.get(window,"change")(1))
    await page.waitForFunction(text=>document.querySelector<HTMLInputElement>('[data-testid="provider-question-other"]')?.value===text,draft)
    assert.deepEqual(await sent(),[])
    await request.getByTestId("provider-question-continue").click()
    assert.deepEqual(await sent(),[{region:{selectedOptionIds:["north"],freeText:draft}}])
    await page.evaluate(()=>Reflect.get(window,"change")(3))
    await request.getByRole("checkbox",{name:"Trail 24"}).waitFor()
    await answer.fill(draft)
    await answer.scrollIntoViewIfNeeded()
    assert.ok(await collapse.evaluate(button=>button.getBoundingClientRect().top>=0))
    await collapse.click()
    assert.equal(await answer.isVisible(),false)
    await open.click()
    assert.equal(await answer.inputValue(),draft)
    assert.equal((await sent()).length,1)
    assert.deepEqual(errors,[])
  })
}
