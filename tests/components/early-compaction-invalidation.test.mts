import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("one-shot compact: pending catalog never owns the editor, a later history or another task", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React, { useRef, useState } from "react"
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { TooltipProvider } from "@/components/ui/tooltip"
      import { ContextWindowMeter } from "@/app/studio/_components/ContextWindowMeter"
      import { useCodevalancheStudioCompaction } from "@/app/studio/_components/useCodevalancheStudioCompaction"
      import { useCodevalancheStudioComposerSubmitActions } from "@/app/studio/_components/useCodevalancheStudioComposerSubmitActions"
      import { CodevalancheStudioComposerEditorRow as Editor } from "@/app/studio/_components/CodevalancheStudioComposerEditorRowView"
      import { WaitingMessageActions } from "@/app/studio/_components/WaitingMessageActions"
      import { codevalancheHarnessCommandIdentity } from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
      window.fetch = async url => {
        if (new URL(String(url), location.href).pathname === "/api/codevalanche-desktop/settings")
          return Response.json({ ok: true, settings: {} })
        throw Error("Unexpected request")
      }
      const request = { workspaceRoot: "/fixture", driverId: "codex", harnessId: "codex", connectionId: "a".repeat(32) }
      const catalog = { status: "ready", harnessId: "codex", identity: codevalancheHarnessCommandIdentity(request),
        provenance: { kind: "codex-pinned" }, limitations: [], commands: [{ name: "compact", delivery: { kind: "native" } }] }
      const noop = () => {}
      const rows = id => Array.from({ length: 160 }, (_, i) => ({
        id: id + i, kind: i % 2 ? "agent" : "user", body: "Version " + i,
      }))
      function Screen() {
        const [state, set] = useState(() => ({ id: "A", model: "M", context: "project", entries: rows("A") }))
        const { id, model, context, entries, running, queued, approval } = state
        const [draft, change] = useState("")
        const form = useRef(null), editor = useRef(null), binding = JSON.stringify([id, context])
        const currentBindingRef = useRef(binding)
        currentBindingRef.current = binding
        window.patch = patch => flushSync(() => set({ ...state, ...patch,
          entries: patch.id ? rows(patch.id) : patch.edit ? entries.with(158, { ...entries[158], body: patch.edit }) : entries }))
        const input = {
          selectedWorkspace: { id: "workspace" }, selectedChatModelId: model, selectedChatModel: { id: model, modelChoice: request },
          conversationId: id, conversation: { entries }, composerExecutionContext: { kind: context }, chatModelsStatus: "live",
          isRunningAgent: !!running, isPendingInitialStartNow: () => !!window.pending,
          desktopAgentProjection: { pendingApproval: approval }, queuedPrompts: queued ? [queued] : [],
          pendingAttachments: [], composerReferences: [], agentPrompt: draft, onChangeAgentPrompt: change, chatInputRef: editor,
          onStopAgentRun: () => { window.events.push("stop"); set({ ...state, running: false }) },
          onComposerValidationError: message => window.events.push(message),
          onRunAgentLoop: async event => {
            event.preventDefault()
            window.events.push(id + ":" + editor.current.value)
            if (state.lateRefusal) await new Promise(resolve => { window.release = resolve })
            if (state.refuse || state.lateRefusal) return "refused"
            change("")
            editor.current.value = ""
            return "accepted"
          },
        }
        const { compaction } = useCodevalancheStudioCompaction({
          input, binding, currentBindingRef, request, requestCatalog: noop, catalog: { binding, catalog },
          ensureCatalog: async () => {
            window.checks++
            if (state.delay) await new Promise(resolve => { window.release = resolve })
            return catalog
          },
        })
        const canSubmitPrompt = !!draft.trim()
        const actions = useCodevalancheStudioComposerSubmitActions({
          input, composerFormRef: form, composerKeymap: {}, composerExecutionContext: input.composerExecutionContext,
          canSubmitPrompt, canQueuePrompt: false, canSubmitComposerPrompt: value => !!value.trim(),
          slashCommandOptions: [], slashCommandMenuOpen: false, setSlashCommandTrigger: noop,
          composerAttachmentAffordance: {}, fastModeAvailability: { available: false },
        })
        return <>
          <ContextWindowMeter selectedModelId={model} selectedModelChoice={request} contextOccupancy={{
            kind: "retained_context", precision: "exact", source: "provider_reported", selectedModelId: model,
            connectionId: request.connectionId, activeContextTokens: 88000, effectiveWindowTokens: 150000,
            autoCompactThresholdTokens: 100000 }} compaction={compaction}/>
          <form ref={form} onSubmit={actions.handleComposerFormSubmit}>
            <Editor input={input} {...actions} canSubmitPrompt={canSubmitPrompt} canQueuePrompt={false}
              composerReadOnlyReason={null} composerTextareaDisabled={false} setSlashCommandTriggerFromTextarea={noop}
              slashMenuCommands={[]} slashCommandMenuOpen={false} isNewConversationDraft={false}/>
          </form>
          {queued && <WaitingMessageActions row={queued} warn={() => window.events.push("warning")} change={async command => {
            window.events.push(command.payload ?? command.kind)
            set({ ...state, queued: command.kind === "begin_edit" ? { ...queued, queueEditing: true, queueRowRevision: 2 } : null })
            return true
          }}/>}
        </>
      }
      const root = createRoot(document.getElementById("root"))
      let n = 0
      window.reset = () => {
        window.events = []; window.checks = 0; window.pending = false; window.release = null
        flushSync(() => root.render(<TooltipProvider><Screen key={++n}/></TooltipProvider>))
      }
      window.reset()
      window.__ready = true
    `
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  page.setDefaultTimeout(5000)
  const editor = page.locator("form textarea")
  const patch = (update: object) => page.evaluate(value => (window as any).patch(value), update)
  const arm = async () => {
    await page.getByTestId("codevalanche-context-window-meter").click()
    await page.getByTestId("compact-once").click()
    await page.keyboard.press("Escape")
    await page.getByTestId("codevalanche-context-usage-popover").waitFor({ state: "hidden" })
  }
  const start = async (update = {}) => {
    await page.evaluate("window.reset()")
    await patch(update)
    await arm()
  }
  const wait = () => page.clock.fastForward(9000)
  const hold = async () => {
    await start({ delay: true })
    await wait()
    await page.waitForFunction("!!window.release")
  }
  const results: Record<string, unknown> = {}
  const record = async (name: string) => {
    await wait()
    results[name] = await page.evaluate("window.events")
  }

  await hold()
  await editor.pressSequentially("new text")
  await page.locator("form button[type=submit]").click()
  await page.waitForFunction("window.events.length === 1")
  await patch({ running: true })
  await page.getByTestId("playlist-composer-stop").click()
  await patch({ queued: { queueRowId: "last", queueRowRevision: 1, body: "last message" } })
  await page.getByRole("button", { name: "Edit", exact: true }).click()
  await page.getByRole("textbox", { name: "Edit", exact: true }).fill("corrected message")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.evaluate("window.release()")
  await record("actions")

  await start()
  await patch({ edit: "same id, changed request" })
  await record("edit")
  await hold()
  await patch({ edit: "edited while checking" })
  await page.evaluate("window.release()")
  await record("lateEdit")
  await start()
  await patch({ approval: { id: "pending" } })
  await patch({ approval: null })
  await record("approval")
  await start()
  await page.evaluate("window.pending = true")
  await record("pendingSend")
  await hold()
  await page.evaluate("window.pending = true; window.release()")
  await record("latePending")
  await hold()
  await patch({ id: "B" })
  await patch({ id: "A" })
  await page.evaluate("window.release()")
  await record("returning")
  await hold()
  await patch({ model: "N", delay: false })
  await arm()
  await page.evaluate("window.release()")
  await record("fresh")
  await start({ lateRefusal: true })
  await wait()
  await page.waitForFunction("!!window.release")
  await editor.fill("user draft")
  await editor.fill("/compact")
  await page.evaluate("window.release()")
  await record("retyped")
  results.retained = await editor.inputValue()
  await start({ refuse: true })
  await record("refused")
  results.remaining = await editor.inputValue()

  for (const [name, update] of Object.entries({ model: { model: "N" }, context: { context: "other" }, task: { id: "B" } })) {
    await hold()
    await patch({ ...update, delay: false })
    await arm()
    await wait()
    await page.evaluate("window.release()")
    await record(name)
  }
  t.diagnostic(JSON.stringify(results))
  assert.deepEqual(errors, [])
  assert.deepEqual(results, {
    actions: ["A:new text", "stop", "begin_edit", "corrected message"],
    edit: [], lateEdit: [], approval: [], pendingSend: [], latePending: [], returning: [], fresh: ["A:/compact"],
    refused: ["A:/compact"], remaining: "", retyped: ["A:/compact"], retained: "/compact",
    model: ["A:/compact"], context: ["A:/compact"], task: ["B:/compact"],
  })
})
