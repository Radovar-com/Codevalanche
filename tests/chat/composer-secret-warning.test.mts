import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("protect a live draft before Enter or click, approve once, and keep large sensitive pastes local", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `import React from "react"
import {createRoot} from "react-dom/client"
import {CodevalancheStudioComposerTextarea as Editor} from "@/app/studio/_components/CodevalancheStudioComposerTextarea"
import {CodevalancheStudioComposerSurface as Surface, CodevalancheStudioComposerForm as Form} from "@/app/studio/_components/CodevalancheStudioComposerSurface"
import {useCodevalancheStudioComposerSubmitActions as actions} from "@/app/studio/_components/useCodevalancheStudioComposerSubmitActions"
import {useComposerSecretWarning} from "@/app/studio/_components/useComposerSecretWarning"
import {Button} from "@/components/ui/button"
window.sends=0
window.attachments=0
window.sample="sk-"+"proj-"+"Ab34".repeat(12)
function Harness(){
 const chatInputRef=React.useRef(null),composerFormRef=React.useRef(null),handlersRef=React.useRef({})
 const [agentPrompt,onChangeAgentPrompt]=React.useState("")
 const input={agentPrompt,onChangeAgentPrompt,chatInputRef,conversationId:"c",selectedWorkspace:{id:"w"},pendingAttachments:[],pendingPromptAttachments:[],onAddAttachmentFiles:()=>window.attachments++}
 const send=actions({input,composerFormRef,composerOwnerRef:{current:{id:"c"}},canSubmitPrompt:true,canSubmitComposerPrompt:()=>true,slashCommandOptions:[],composerReadOnlyReason:null})
 handlersRef.current={...send,onChangeAgentPrompt,setSlashCommandTriggerFromTextarea:()=>{}}
 window.large=(text)=>send.ingestComposerLargeText(text,()=>{})
 window.fill=onChangeAgentPrompt
 const secrets=useComposerSecretWarning(input,composerFormRef)
 return <main className="p-6 bg-[var(--cv-surface)] text-[var(--cv-fg)]">
  <Form isNewConversationDraft={false} ref={composerFormRef} onSubmitCapture={secrets.guard} onSubmit={event=>{event.preventDefault();window.sends++}}>
   <Surface isNewConversationDraft={false}>
    {secrets.notice}
    <Editor inputRef={chatInputRef} handlersRef={handlersRef} value={agentPrompt} disabled={false} readOnlyReason={null} label="Message" placeholder="" slashCommandMenuOpen={false}/>
    <div className="flex justify-end"><Button type="submit" size="sm">Send</Button></div>
   </Surface>
  </Form>
 </main>
}
createRoot(document.getElementById("root")).render(<Harness/>)
window.__ready=true`
  }))
  page.setDefaultTimeout(2500)
  const field = page.getByRole("textbox")
  const sends = () => page.evaluate(() => (window as any).sends)
  const fill = () => page.evaluate(() => (window as any).fill("before " + (window as any).sample + " / ghp_" + "C4d".repeat(12) + " after"))
  await field.waitFor()
  await fill()
  await field.press("Enter")
  assert.equal(await sends(),0)
  await page.getByRole("button",{name:"Send",exact:true}).click()
  assert.equal(await sends(),0)
  const notice = page.getByTestId("secret-warning")
  await page.evaluate(() => { document.documentElement.dir = "rtl" })
  const direction = await notice.locator("span").first().evaluate(el => getComputedStyle(el).direction)
  assert.equal(direction, "ltr")
  assert.ok(await notice.evaluate(el => !el.textContent?.includes((window as any).sample)))
  await page.getByTestId("secret-remove").click()
  assert.equal(await field.inputValue(),"before  /  after")
  assert.equal(await sends(),0)
  await fill()
  await page.getByTestId("secret-send").click()
  assert.equal(await sends(),1)
  await field.press("Enter")
  assert.equal(await sends(),1)
  await field.fill("password, sk-short and ghp_example are ordinary text")
  await field.press("Enter")
  assert.equal(await sends(),2)
  assert.equal(await notice.count(),0)
  assert.equal(await page.evaluate(() => (window as any).large("line ".repeat(1200)+(window as any).sample)),false)
  assert.equal(await page.evaluate(() => (window as any).attachments),0)
  assert.equal(await page.evaluate(() => (window as any).large("line ".repeat(1200))),true)
  assert.equal(await page.evaluate(() => (window as any).attachments),1)
  // A stale render must neither authorize the newly changed text nor lose the editor.
  await fill()
  await notice.waitFor()
  await field.evaluate(el => { (el as HTMLTextAreaElement).value += " changed" })
  await page.getByTestId("secret-send").click()
  assert.equal(await sends(),2)
  assert.deepEqual(errors,[])
})
