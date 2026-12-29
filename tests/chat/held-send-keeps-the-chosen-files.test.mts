import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a held Send waits for its own files and never takes a file added after the press", async t => {
  const bundle = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { useCodevalancheStudioComposerHeldSend } from "@/app/studio/_components/useCodevalancheStudioComposerBootMilestones"

    function Box({ before, after }) {
      const form = React.useRef(null)
      const [waiting, setWaiting] = React.useState(true)
      const files = (waiting ? before : after).map(localId => ({ localId, status: waiting ? "uploading" : "ready" }))
      const hold = useCodevalancheStudioComposerHeldSend({
        workspaceId: "project", conversationId: "draft-new", agentPrompt: "Question", composerFormRef: form,
        pendingAttachments: files, canSubmitPrompt: !waiting, isRunningAgent: false, isSubmittingPrompt: false,
        shownChoice: { modelId: "same" }, readComposerSubmitBlock: () => waiting ? { wait: true } : null,
        explainComposerSubmitBlock: () => null, onComposerValidationError: message => { throw Error(message) },
      })
      return <form ref={form} onSubmit={event => {
        event.preventDefault()
        if (waiting) hold("Question")
        else form.current.dataset.sent += "!"
      }}>
        <textarea readOnly value="Question" /><output>{files.map(file => file.localId).join(",")}</output>
        <button type="button" onClick={() => setWaiting(false)}>Ready</button>
      </form>
    }
    function Cases() {
      React.useEffect(() => { window.__ready = true }, [])
      return <><Box before={[]} after={["B"]} /><Box before={["A"]} after={["A", "B"]} />
        <Box before={["A"]} after={["B"]} /><Box before={["A"]} after={["A"]} /><Box before={[]} after={[]} /></>
    }
    createRoot(document.getElementById("root")).render(<Cases/>)
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  const result = await page.evaluate(async () => {
    const forms = Array.from(document.forms)
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    for (const form of forms) { form.dataset.sent = ""; form.requestSubmit() }
    await settle()
    for (const form of forms) form.querySelector("button")!.click()
    await settle()
    return forms.map(form => [form.dataset.sent, form.querySelector("textarea")!.value, form.querySelector("output")!.textContent])
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(result, [
    ["", "Question", "B"], ["", "Question", "A,B"], ["", "Question", "B"],
    ["!", "Question", "A"], ["!", "Question", ""],
  ])
})
