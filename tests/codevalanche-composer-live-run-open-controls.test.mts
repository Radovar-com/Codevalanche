import "./_helpers/codevalancheTestSandboxIsolate.mts"
import "./_helpers/repair-r09/L2/_loader/register.mts"

import assert from "node:assert/strict"
import { setImmediate as afterMicrotasks } from "node:timers/promises"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

/**
 * Owner, 11 Oct 2026, with a screenshot: while an agent ran, the composer's
 * "+" menu offered "Add photos & files" but greyed out "Add folder" and "Slash
 * commands" with "Wait for the current run to finish". "NU este normal să fiu
 * blocat dacă rulează un agent." In Claude Code and the Claude desktop app a
 * live run blocks nothing in the composer.
 *
 * Driven here on the composer's own code: the Slash commands entry, the "/"
 * it types, a typed /compact and the harness-command preparation behind it,
 * all with a run live. What the SEND then does with a session command or a
 * folder (queued for after the turn; the live run never touched) is pinned
 * through the real submit entry in
 * tests/codevalanche-composer-live-run-next-turn.test.mts.
 */

const ROOT = path.resolve(import.meta.dirname, "..")
const { createElement } = await import("react")
const { renderToStaticMarkup } = await import("react-dom/server")
const { createCodevalancheStudioComposerReferenceActions } = await import("../app/studio/_components/codevalancheStudioComposerReferenceActions.ts")
const { normalizeCodevalancheStudioHarnessSlashCommands, resolveCodevalancheStudioSlashCommandAffordance } = await import("../app/studio/_components/codevalancheStudioSlashCommands.ts")
const { useCodevalancheStudioCompaction } = await import("../app/studio/_components/useCodevalancheStudioCompaction.ts")
const { planAgentChatFollowUpSubmit } = await import("../app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts")
const { prepareCodevalancheDesktopHarnessCommandInvocation, codevalancheHarnessCommandIdentity } = await import("../lib/desktop/codevalancheDesktopHarnessCommandsClient.ts")

const REQUEST = {
  workspaceRoot: "C:/proj", driverId: "codex", harnessId: "codex", connectionId: "conn-1",
  modelConnectionId: "conn-1", nativeAccountRef: null, harnessVersion: "0.156.1",
} as const

function compactCatalog() {
  return {
    schema: "codevalanche.harness-commands@2" as const,
    status: "ready" as const,
    harnessId: REQUEST.harnessId,
    connectionId: REQUEST.connectionId,
    identity: codevalancheHarnessCommandIdentity(REQUEST),
    commands: [{ name: "compact", description: null, delivery: { kind: "native" as const }, provenance: "codex-pinned" as const }],
    observedAt: new Date().toISOString(),
    limitations: [],
    provenance: { kind: "codex-pinned" as const, source: null },
  }
}

function createComposer(options: { value: string; running: boolean; submitting?: boolean; knownMenu?: boolean; slashCommandAffordance?: unknown }) {
  const validationErrors: string[] = []
  const prompts: string[] = []
  const sent: string[] = []
  const catalog = compactCatalog()
  const input = {
    agentPrompt: options.value,
    isRunningAgent: options.running,
    isSubmittingPrompt: options.submitting ?? false,
    chatInputRef: { current: { value: options.value, selectionStart: options.value.length, selectionEnd: options.value.length, focus() {}, setSelectionRange() {}, scrollIntoView() {} } },
    selectedWorkspace: { id: "ws_1", rootDir: REQUEST.workspaceRoot },
    selectedChatModel: { modelChoice: { harnessId: "codex" } },
    onComposerValidationError: (message: string) => { validationErrors.push(message) },
    onChangeAgentPrompt: (next: string) => { prompts.push(next) },
  }
  const noop = () => {}
  const actions = createCodevalancheStudioComposerReferenceActions({
    input: input as never, router: {} as never, isNewConversationDraft: false, tasksHomeWorkspace: null as never,
    isCreatingContextWorkspace: false, setIsCreatingContextWorkspace: noop as never, setContextWorkspaceError: noop as never,
    setProjectSwitch: noop as never, selectDraftConversationWorkspace: noop as never, rememberedTasksHomeWorkspaceId: null,
    setRememberedTasksHomeWorkspaceId: noop as never, setProjectPickerOpen: noop as never, setProjectPickerQuery: noop as never,
    composerTriggerMenu: null, setComposerTriggerMenu: noop as never, dismissedComposerTriggerTokenRef: { current: null },
    slashCommandTrigger: null, setSlashCommandTrigger: noop as never, setSlashCommandActiveIndex: noop as never,
    slashCommandAffordance: (options.slashCommandAffordance ?? { state: "enabled", disabledReason: null }) as never,
    composerReferencesDeliverable: true, setComposerReferences: noop as never,
    slashMenuCommands: options.knownMenu ? normalizeCodevalancheStudioHarnessSlashCommands(catalog.commands as never) : [],
    isHarnessCommandScopeCurrent: () => true,
    prepareHarnessCommandInvocation: (text: string) => prepareCodevalancheDesktopHarnessCommandInvocation(REQUEST, text, {
      fetchImpl: (async () => { throw new Error("no network in this test") }) as never, catalog: catalog as never,
    }),
  })
  return { actions, validationErrors, prompts, sent }
}

test("+ -> Slash commands stays live while the agent works, and types the / that opens the menu", () => {
  const affordance = resolveCodevalancheStudioSlashCommandAffordance(
    { commands: [{ id: "review" }], hasWorkspace: true, isRunningAgent: true } as Parameters<typeof resolveCodevalancheStudioSlashCommandAffordance>[0],
  )
  assert.deepEqual(affordance, { state: "enabled", disabledReason: null })
  const composer = createComposer({ value: "", running: true, slashCommandAffordance: affordance })
  const globals = globalThis as { window?: unknown }
  globals.window = { requestAnimationFrame: () => 0 }
  try {
    composer.actions.openSlashCommandMenuFromAddMenu()
  } finally {
    delete globals.window
  }
  assert.deepEqual(composer.prompts, ["/"], "the / is typed exactly as when idle")
  assert.deepEqual(composer.validationErrors, [])
})

test("a typed /compact while the agent works goes to the send door, never to a refusal", async () => {
  for (const knownMenu of [true, false]) {
    for (const state of [{ running: true }, { running: false, submitting: true }]) {
      const composer = createComposer({ value: "/compact", knownMenu, ...state })
      const sent = Promise.withResolvers<void>()
      const consumed = composer.actions.invokeTypedSlashCommand("/compact", () => {
        composer.sent.push("/compact")
        sent.resolve()
      })
      assert.equal(consumed, true)
      await sent.promise
      // Drain the catalog continuations before checking the exact send count.
      await afterMicrotasks()
      assert.deepEqual(composer.validationErrors, [], `menu=${knownMenu} ${JSON.stringify(state)}: no "wait for the run" refusal`)
      assert.deepEqual(composer.sent, ["/compact"], "handed to the one send door, which queues it after the live turn")
    }
  }
})

test("the bound harness-command preparation reads /compact the same with a run live", async () => {
  const bound = renderCompaction({ running: true }).compaction
  assert.deepEqual(await bound.prepareBoundHarnessInvocation("/compact"), { kind: "native", text: "/compact" })
})

/** The context ring's compaction, rendered with the composer's own hook. */
function renderCompaction(options: { running: boolean }) {
  const catalog = compactCatalog()
  const textarea = { value: "" }
  const sent: Array<{ text: string; executionContext: unknown }> = []
  const prompts: string[] = []
  const errors: string[] = []
  const submitted = Promise.withResolvers<void>()
  let compaction: ReturnType<typeof useCodevalancheStudioCompaction> | null = null
  function Probe() {
    compaction = useCodevalancheStudioCompaction({
      input: {
        isRunningAgent: options.running, isSubmittingPrompt: false, readOnlyReason: null, conversation: { entries: [{}] },
        agentPrompt: "", pendingAttachments: [], composerReferences: [], chatInputRef: { current: textarea },
        composerExecutionContext: { additionalFolderPaths: [], environment: null },
        onChangeAgentPrompt: (next: string) => { prompts.push(next) },
        onComposerValidationError: (message: string) => { errors.push(message) },
        onRunAgentLoop: async (_event: unknown, _fast: unknown, context: { executionContext: unknown }) => {
          sent.push({ text: textarea.value, executionContext: context.executionContext })
          submitted.resolve()
        },
      } as never,
      binding: "binding_1", currentBindingRef: { current: "binding_1" },
      catalog: { binding: "binding_1", status: "ready", catalog: catalog as never },
      ensureCatalog: async () => catalog as never, refreshCatalogAfterSourceChange: () => {}, request: REQUEST, requestCatalog: () => {},
    })
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  assert.ok(compaction)
  return { compaction: compaction as ReturnType<typeof useCodevalancheStudioCompaction>, textarea, sent, prompts, errors, submitted: submitted.promise }
}

test("Compact never substitutes a draft, including text entered while checking the command", async () => {
  for (const before of [true, false]) {
    const ring = renderCompaction({ running: true })
    const draft = "Păstrează decizia mea"
    if (before) ring.textarea.value = draft
    ring.compaction.compaction.onCompact()
    if (!before) ring.textarea.value = draft
    await afterMicrotasks()
    assert.equal(ring.textarea.value, draft)
    assert.deepEqual(ring.prompts, [])
    assert.deepEqual(ring.sent, [])
  }
})

test("the context ring's Compact stays live while the agent works and sends /compact through the send door, which queues it", async () => {
  const ring = renderCompaction({ running: true })
  assert.equal(ring.compaction.compaction.available, true, "a live run is no reason to grey Compact out (owner, 11 Oct 2026)")
  ring.compaction.compaction.onCompact()
  await ring.submitted
  await afterMicrotasks()
  assert.deepEqual(ring.errors, [])
  assert.deepEqual(ring.prompts, ["/compact"])
  assert.deepEqual(ring.sent.map((row) => row.text), ["/compact"], "the same door a typed /compact takes")
  // ... where the one plan queues it for after the live turn, exactly like a typed one.
  assert.deepEqual(planAgentChatFollowUpSubmit({
    isRunning: true, runId: "run_live", followUpBehavior: "steer", pendingQueuedPromptCount: 0,
    hasMessage: true, message: ring.sent[0]!.text,
  }), { kind: "queue", reason: "run_live" })
})

test("the composer's own controls carry no run gate: Add folder, its chip, the reference chips, Slash commands", () => {
  const view = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatComposerView.tsx"), "utf8")
  assert.doesNotMatch(view, /folderDisabledReason=\{input\.isRunningAgent/)
  assert.doesNotMatch(view, /WaitForRun/)
  const foldersStart = view.indexOf('data-testid="composer-additional-folders"')
  assert.ok(foldersStart > 0)
  assert.doesNotMatch(view.slice(foldersStart, view.indexOf("</div>", foldersStart)), /isRunningAgent/,
    "a folder added during a run can be taken off again during it")
  const chipsStart = view.indexOf("<CodevalancheStudioComposerReferenceChips")
  assert.ok(chipsStart > 0)
  assert.doesNotMatch(view.slice(chipsStart, view.indexOf("/>", chipsStart)), /isRunningAgent/)

  const panel = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatPanel.tsx"), "utf8")
  const affordanceStart = panel.indexOf("const declaredSlashCommandAffordance")
  const affordanceEnd = panel.indexOf("const slashCommandsDisabledReason", affordanceStart)
  assert.ok(affordanceStart > 0 && affordanceEnd > affordanceStart)
  assert.doesNotMatch(panel.slice(affordanceStart, affordanceEnd), /isRunningAgent/)

  const actions = readFileSync(path.join(ROOT, "app/studio/_components/codevalancheStudioComposerReferenceActions.ts"), "utf8")
  assert.doesNotMatch(actions, /WaitForRun/)
})

test("New task's shelf carries no run gate: where a new conversation lands is never locked by a run elsewhere", () => {
  // The shelf only shows on an unsent New task (`showProjectPicker =
  // isNewConversationDraft`, which needs no pending prompt), and its run state
  // is New task's own key: a run in another conversation is not its run.
  const picker = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatProjectContextPicker.tsx"), "utf8")
  assert.doesNotMatch(picker, /isRunningAgent/, "project trigger, New project and Add/Open folder")
  const environment = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioComposerEnvironmentPicker.tsx"), "utf8")
  assert.doesNotMatch(environment, /isRunningAgent/, "the checkout a new conversation starts in")
  const view = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioChatComposerView.tsx"), "utf8")
  const shelfStart = view.indexOf("<CodevalancheStudioNewTaskPlace>")
  const shelfEnd = view.indexOf("onSelectCheckout={handleSelectCheckout}", shelfStart)
  assert.ok(shelfStart > 0 && shelfEnd > shelfStart)
  assert.doesNotMatch(view.slice(shelfStart, shelfEnd), /isRunningAgent/)
  // /new (New task) never waited for a run either: only for a send still being handed over.
  const harness = readFileSync(path.join(ROOT, "app/studio/_components/useCodevalancheStudioHarnessUiCommands.ts"), "utf8")
  assert.match(harness, /if \(target === "new-task"\) return input\.isSubmittingPrompt \?/u)
})
