import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Side chat explains an empty handoff on focus and keeps the button focused when the answer arrives", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation = () => {};",
      "app/studio/_components/containers/AgentChatContainer": "exports.AgentChatContainer = () => null;",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSideChatPanel } from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
      import { Textarea } from "@/components/ui/textarea"
      const conversations = [{id:"main",title:"Layout"}, {id:"side",title:"Side chat", sideChat:true, forkedFromConversationId:"main"}]
      const copied = {kind:"agent", body:"Shared context", origin:{taskId:"main"}}
      const own = {kind:"agent", body:"Use 12px for the sidebar.", origin:{taskId:"side"}}
      window.calls = []
      window.fetch = () => { throw Error("Adding to a draft must not issue a request") }
      function App(){
        const [draft, setDraft] = React.useState("Review the spacing.")
        const [entries, setEntries] = React.useState([copied])
        window.answer = () => setEntries([copied, own])
        const controller = {conversationId:"side", records:{}, report:{entries}, agentLoopHistory:[]}
        return <>
          <CodevalancheStudioSideChatPanel controller={controller} selectedWorkspace={{id:"w"}} conversations={conversations}
            onAddToMainComposer={text => {
              window.calls.push(text)
              setDraft(previous => previous + "\\n\\n" + text)
            }} />
          <div className="p-3">
            <label htmlFor="draft">Main draft</label>
            <Textarea id="draft" rows={6} value={draft} onChange={event => setDraft(event.target.value)} />
          </div>
        </>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 490, height: 360 },
  })
  type Fixture = typeof window & { calls: string[]; answer(): void }
  const action = page.getByTestId("codevalanche-studio-side-chat-send-main")
  const draft = page.getByLabel("Main draft")
  const status = page.getByTestId("codevalanche-studio-side-chat-copy").getByRole("status")
  const hint = page.getByRole("tooltip")
  await draft.focus()
  await page.keyboard.press("Shift+Tab")
  assert.equal(await action.evaluate(el=>document.activeElement===el),true)
  await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
  const initial = await hint.allTextContents()
  const origin = await action.boundingBox()
  const label = await action.innerText()
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/next-side-preview-1.png"})
  await page.evaluate(()=> (window as Fixture).answer())
  await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
  const later=await hint.count()
  assert.equal(await action.evaluate(el=>document.activeElement===el),true)
  assert.deepEqual(await action.boundingBox(),origin)
  assert.equal(await draft.inputValue(), "Review the spacing.")
  assert.deepEqual(await page.evaluate(() => (window as Fixture).calls), [])
  assert.equal(await status.count(),0)
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/next-side-preview-2.png"})
  await action.press("Enter")
  await status.waitFor({ state: "detached" })
  const calls = await page.evaluate(() => (window as Fixture).calls)
  assert.equal(calls.length, 1)
  assert.match(calls[0]!, /Use 12px for the sidebar\.$/)
  assert.doesNotMatch(calls[0]!, /Shared context/)
  assert.equal(await draft.inputValue(), "Review the spacing.\n\n" + calls[0])
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/next-side-preview-3.png"})
  assert.deepEqual(errors, [])
  assert.deepEqual({label,initial,later},{label:"Add to main draft",initial:["No answer to add yet."],later:0})
})
