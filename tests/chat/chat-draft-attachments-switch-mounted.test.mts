import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("the mounted draft reads live run files on demand and a late paste stays in its original project", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/containers/useStudioComposerDraft": `
        const React = require("react")
        exports.useStudioComposerDraft = ({ workspaceId }) => ({
          composerDraftRef: React.useRef(null),
          patchStoredComposerDraft: (id, patch) => window.writes.push([workspaceId, id, patch.body]),
        })
      `,
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { useAgentChatDraftAttachments } from "@/app/studio/_components/containers/useAgentChatDraftAttachments"
      const root = createRoot(document.querySelector("#root"))
      const messages = new Map()
      window.writes = []
      window.reads = 0
      function Composer({ project }) {
        const sent = { localId: project + "-sent", kind: "image" }
        const next = { localId: project + "-next", kind: "image" }
        if (!messages.has(project)) messages.set(project, {
          agentPrompt: "draft " + project, attachmentBatchId: project,
          pendingChatAttachments: [sent, next], pendingPrompt: { attachments: [sent] },
        })
        const chat = messages.get(project)
        const state = useAgentChatDraftAttachments({
          selectedWorkspace: { id: project }, conversationId: "conversation-" + project,
        }, {
          activeConversationKey: project, chat, annotationChips: { chips: [] },
          getConversationChatState: key => messages.get(key),
          dispatchChatActionForConversation: (key, action) => { messages.get(key).agentPrompt = action.prompt },
        }, { selectedChatModel: null }, () => {
          window.reads++
          return { isRunning: running }
        })
        // A read from a default parameter during render would hit the temporal dead zone here.
        let running = true
        React.useLayoutEffect(() => {
          window.box = {
            files: () => state.readComposerFollowUpAttachments().map(file => file.localId),
            finish: () => { running = false },
            recover: state.handleRecoverRejectedComposerText,
            prompt: () => chat.agentPrompt,
          }
          window.__ready = true
        })
        return <textarea defaultValue={chat.agentPrompt} />
      }
      window.openProject = project => root.render(<Composer project={project} />)
      window.openProject("A")
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const result = await page.evaluate(async () => {
    type Box = { files(): string[]; finish(): void; recover(text: string): string; prompt(): string }
    const app = window as unknown as { reads: number; writes: string[][]; box: Box; openProject(project: string): void }
    const renderReads = app.reads
    const a = app.box
    const pending = a.files()
    a.finish()
    const idle = a.files()
    app.openProject("B")
    for (let i = 0; i < 120 && app.box === a; i++) await new Promise(resolve => requestAnimationFrame(resolve))
    const recovered = a.recover("late paste")
    a.recover("late paste")
    return { renderReads, pending, idle, recovered, writes: app.writes, current: app.box.prompt(), files: app.box.files() }
  })
  assert.equal(result.renderReads, 0)
  assert.deepEqual(result.pending, ["A-next"])
  assert.deepEqual(result.idle, ["A-sent", "A-next"])
  assert.match(result.recovered, /late paste/)
  assert.deepEqual(result.writes, [["A", "conversation-A", result.recovered]])
  assert.equal(result.current, "draft B")
  assert.deepEqual(result.files, ["B-next"])
  assert.deepEqual(errors, [])
})
