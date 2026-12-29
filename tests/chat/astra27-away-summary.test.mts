import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"

const entry = `
  import { createRoot } from "react-dom/client"
  import { useRef, useState } from "react"
  import { flushSync } from "react-dom"
  import { CodevalancheStudioChatAwayLine as Away } from "@/app/studio/_components/CodevalancheStudioChatAwayLine"
  import { CodevalancheStudioTranscriptSurface as Transcript, CodevalancheStudioAssistantMessageSurface as Body,
    CodevalancheStudioUserMessageText as Message } from "@/app/studio/_components/CodevalancheStudioChatMessageView"
  import { ProviderQuestionRow } from "@/app/studio/_components/CodevalancheResponseTimelineProviderQuestionRow"
  function Chat() {
    const chatScrollRef = useRef(null), chatInputRef = useRef(null)
    const [state, set] = useState({})
    window.update = value => flushSync(() => set(value))
    window.tail = () => { const el = chatScrollRef.current; el.scrollTop = el.scrollHeight }
    const { result, ask, long } = state
    const title = "Offline maps are ready" + (long ? " for every region".repeat(12) : "")
    const prompt = "Choose a button color" + (long ? " for the map".repeat(12) : "")
    const question = { requestId:"ask", status:"waiting", questions:[{ id:"color", prompt,
      options:[{id:"blue", label:"Blue"}, {id:"green", label:"Green"}] }] }
    const turns = result ? [{ id:result, role:"assistant", runId:result, terminalVerdict:"success",
      createdAt:new Date(Date.now()).toISOString(), serverEntry:{ id:result, changedPaths:["map.ts","tiles.ts"] } }] : []
    if (ask) turns.push({ id:"next", role:"assistant", runId:"next", liveStatus:"responding" })
    const input = { chatScrollRef, chatInputRef, selectedWorkspace:{id:"work"}, conversationId:"maps",
      isRunningAgent:ask, desktopAgentProjection:ask ? {runId:"next",status:"waiting_user_input",pendingUserQuestion:question} : null }
    return <section data-codevalanche-chat-workspace="work" className="cv-visual-chat flex h-screen flex-col bg-[var(--cv-bg)] text-[var(--cv-fg)]">
      <Transcript scrollRef={chatScrollRef}>
        <Message>Make the map work offline.</Message>
        {result && <article data-message-id={result}>
          <Body><p>{title}</p>
            {Array.from({ length: 28 }, (_, index) => <p key={index}>Checked map tile {index + 1}.</p>)}
            <p>The map is saved on your phone and opens without a signal.</p>
          </Body>
        </article>}
        <Away input={input} turns={turns}/>
      </Transcript>
      {ask && <div data-run-decision-ref="run-decision:question:ask">
        <ProviderQuestionRow question={question} isSubmitting={false} onSubmit={() => { throw Error("must not submit") }}/>
      </div>}
    </section>
  }
  createRoot(document.getElementById("root")).render(<Chat/>)
  window.__ready = true
`

async function openChat(t: TestContext) {
  const { page, errors } = await mountMotionRegression(t, {
    entry,
    stubsBySpec: {
      "next/link": "module.exports = 'a'",
      "next/navigation": "exports.useSearchParams=()=>new URLSearchParams()",
    },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  }, { viewport: { width: 340, height: 640 } })
  page.setDefaultTimeout(3500)
  const settle = () => page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
  const summary = page.getByTestId("chat-away-line")
  await page.locator("section").waitFor()
  await page.clock.setFixedTime(new Date("2026-03-20T10:00:00Z"))
  await page.evaluate(() => window.dispatchEvent(new Event("blur")))
  await page.clock.setFixedTime(new Date("2026-03-20T11:00:00Z"))
  return { page, errors, settle, summary }
}

test("at the tail, a partial answer and the next run's question share a dismissible summary", async t => {
  const { page, errors, settle, summary } = await openChat(t)
  await page.evaluate(() => {
    Reflect.get(window, "update")({ result:"done", ask:true, long:true })
    Reflect.get(window, "tail")()
    window.dispatchEvent(new Event("focus"))
  })
  await settle()
  await page.evaluate(() => Reflect.get(window, "tail")())
  await settle()
  assert.equal(await summary.count(), 1, "the end of a long answer alone is not the whole answer")
  assert.match(await summary.innerText(), /While you were away · 1 hour/)
  assert.match(await summary.innerText(), /Offline maps are ready.*\n.*2 files changed/s)
  assert.match(await summary.innerText(), /Choose a button color.*\n.*Waiting for your answer/s)
  assert.equal(await summary.getByRole("button").count(), 3)
  assert.equal(await summary.locator("svg").count(), 3)
  for (const text of ["Offline maps are ready", "Choose a button color"]) {
    assert.ok(await summary.getByText(text).evaluate(el => {
      const css = getComputedStyle(el)
      return css.textOverflow === "ellipsis" && css.whiteSpace === "nowrap" && el.scrollWidth > el.clientWidth
    }), text)
  }
  assert.ok(await summary.evaluate(el => el.scrollWidth <= el.clientWidth))
  await summary.getByRole("button", { name:"Answer", exact:true }).click()
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-run-decision-ref")), "run-decision:question:ask")
  assert.equal(await summary.getByRole("button", { name:"Answer" }).count(), 0)
  await summary.getByRole("button", { name:"Dismiss" }).click()
  await settle()
  assert.equal(await summary.count(), 0)
  assert.equal(await page.getByRole("radio").count(), 2, "dismissal does not resolve a question")
  assert.deepEqual(errors, [])
})

test("following the tail after the summary mounts does not mark a tall reply as read", async t => {
  const { page, errors, settle, summary } = await openChat(t)
  await page.evaluate(() => {
    Reflect.get(window, "update")({ result:"done" })
    window.dispatchEvent(new Event("focus"))
  })
  await settle()
  await page.evaluate(() => Reflect.get(window, "tail")())
  await settle()
  assert.equal(await summary.count(), 1)
  assert.equal(await summary.getByRole("button").count(), 2)
  assert.equal(await summary.getByRole("button", { name:"Answer" }).count(), 0)
  await summary.getByRole("button", { name:/Offline maps are ready/ }).click()
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-message-id")), "done")
  assert.equal(await summary.count(), 0)
  assert.deepEqual(errors, [])
})
