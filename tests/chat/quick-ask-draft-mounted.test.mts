import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function openBoxes(t: TestContext) {
  const bundle = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { flushSync } from "react-dom"
    import { createRoot } from "react-dom/client"
    import { dispatchCodevalancheStudioQuickAskComposer, useAgentChatQuickAskEvent } from "@/app/studio/_components/containers/useAgentChatQuickAskEvent"

    window.sent = []
    window.ask = (workspaceId, prompt) => dispatchCodevalancheStudioQuickAskComposer({ workspaceId, conversationId: "draft-new", prompt })
    function Box({ id }) {
      const input = { selectedWorkspace: { id }, conversationId: "draft-new" }
      const [agentPrompt, setPrompt] = React.useState(id === "words" ? "draft" : "")
      const chatInputRef = React.useRef(null)
      const [context, setContext] = React.useState(id)
      const chat = { agentPrompt, composerReferences: context === "ref" ? ["file://other.md"] : [],
        pendingChatAttachments: context === "file" ? [{ id: "a", localId: "a", status: "ready", fileName: "other.md" }] : [] }
      if (id === "empty") window.askThenAttach = kind => {
        flushSync(() => window.ask(id, "question"))
        flushSync(() => setContext(kind))
      }
      useAgentChatQuickAskEvent({ input, chat, chatInputRef, patchActiveComposerDraft() {},
        dispatch: action => { if (action.type === "chat/setPrompt") setPrompt(action.prompt) } })
      React.useEffect(() => { window.__ready = true }, [])
      return <form onSubmit={event => {
        event.preventDefault()
        window.sent.push([id, chatInputRef.current.value])
      }}><textarea id={id} ref={chatInputRef} value={agentPrompt} onChange={event => setPrompt(event.target.value)} /></form>
    }
    createRoot(document.getElementById("root")).render(["empty", "words", "file", "ref"].map(id => <Box key={id} id={id}/>))
  ` })
  return openCodevalancheChromiumBundle(t, bundle)
}

test("Quick Ask only submits automatically into an empty composer", async t => {
  const { page, errors } = await openBoxes(t)
  const result = await page.evaluate(async () => {
    const app = window as typeof window & { ask(id: string, prompt: string): string; sent: string[][] }
    const outcomes = ["empty", "words", "file", "ref"].map(id => app.ask(id, "question"))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return { outcomes, sent: app.sent, boxes: Array.from(document.querySelectorAll("textarea"), field => field.value) }
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(result.sent, [["empty", "question"]])
  assert.deepEqual(result.outcomes, ["sent", "added_to_draft", "added_to_draft", "added_to_draft"])
  assert.deepEqual(result.boxes, ["question", "draft\n\nquestion", "question", "question"])
})

test("two questions arriving in one inbox drain leave both texts for review", async t => {
  const { page, errors } = await openBoxes(t)
  const result = await page.evaluate(async () => {
    const app = window as typeof window & { ask(id: string, prompt: string): string; sent: string[][] }
    for (const id of ["words", "empty"]) {
      app.ask(id, "first")
      app.ask(id, "second")
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return { sent: app.sent, boxes: Array.from(document.querySelectorAll("textarea"), field => field.value) }
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(result.boxes.slice(0, 2), ["first\n\nsecond", "draft\n\nfirst\n\nsecond"])
  assert.deepEqual(result.sent, [])
})

test("typing before Quick Ask focuses the box cancels its pending submission", async t => {
  const { page, errors } = await openBoxes(t)
  const result = await page.evaluate(async () => {
    const app = window as typeof window & { ask(id: string, prompt: string): string; sent: string[][] }
    const box = document.querySelector<HTMLTextAreaElement>("#empty")!
    app.ask("empty", "question")
    const write = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
    write.call(box, "question with correction")
    box.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return { sent: app.sent, body: box.value }
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(result, { sent: [], body: "question with correction" })
})

for (const kind of ["file", "ref"]) {
  test(`Quick Ask waits for review if a ${kind} arrives before its first frame`, async t => {
    const { page, errors } = await openBoxes(t)
    const result = await page.evaluate(async kind => {
      const app = window as typeof window & { askThenAttach(kind: string): void; sent: string[][] }
      app.askThenAttach(kind)
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return { sent: app.sent, body: document.querySelector<HTMLTextAreaElement>("#empty")!.value }
    }, kind)
    assert.deepEqual(errors, [])
    assert.deepEqual(result, { sent: [], body: "question" })
  })
}
