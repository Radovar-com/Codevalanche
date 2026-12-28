import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("side chat labels the handoff to the main draft and adds only its own last answer on Enter", async t => {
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
  await action.focus()
  const label = await action.innerText()
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-draft-1.png"})
  await action.press("Enter")
  await status.waitFor()
  const empty = await status.innerText()
  assert.equal(await draft.inputValue(), "Review the spacing.")
  assert.deepEqual(await page.evaluate(() => (window as Fixture).calls), [])
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-draft-2.png"})
  await page.evaluate(() => (window as Fixture).answer())
  // The answer on screen takes the "nothing to add" notice away; only then is there something to add.
  await status.waitFor({ state: "detached" })
  await action.press("Enter")
  await page.waitForFunction(() => (window as Fixture).calls.length > 0)
  const calls = await page.evaluate(() => (window as Fixture).calls)
  assert.equal(calls.length, 1)
  assert.match(calls[0]!, /Use 12px for the sidebar\.$/)
  assert.doesNotMatch(calls[0]!, /Shared context/)
  assert.equal(await draft.inputValue(), "Review the spacing.\n\n" + calls[0])
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-draft-3.png"})
  assert.deepEqual(errors, [])
  assert.deepEqual({label, empty}, {label: "Add to main draft", empty: "No answer to add yet."})
})
