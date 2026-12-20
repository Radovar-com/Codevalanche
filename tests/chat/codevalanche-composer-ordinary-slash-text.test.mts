import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L14/_loader/register.mts"

import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

/**
 * H-L14-03 — doi cititori ai aceleiași stări care nu coincid (tipar 4 din DEDUPE-INDEX §3): contractul clientului de comenzi slash
 * (`prepareCodevalancheDesktopHarnessCommandInvocation`) spune că o comandă ce NU e în catalogul (gata) al harness-ului e „text obișnuit”
 * (`{ kind: "text" }`; testul `tests/agents/codevalanche-harness-command-contract.test.mts:21` o fixează: „/unknown ordinary words” → text), iar
 * comentariul din `useCodevalancheStudioComposerSubmitActions.ts:200-201` promite: „Other slash messages remain native harness input; the
 * suggestion menu never constrains commands that the selected harness can execute.” Dar `invokeTypedSlashCommand`
 * (`codevalancheStudioComposerReferenceActions.ts:343-368`) tratează doar `native`, `prompt` și `ui`; orice altceva — inclusiv `text` — cade în
 * `else onComposerValidationError(... "This command is unavailable for the selected harness.")` și întoarce `true`, deci
 * `handleComposerFormSubmit` face `return` și mesajul NU se trimite niciodată. Un mesaj obișnuit care începe cu `/cuvânt` (fără alt `/`
 * în primul token): „/health returns 500 on staging, why?”, „/tmp is full”, „/api returns 404”… e refuzat cu un mesaj fals.
 *
 * Cod real: fabrica `createCodevalancheStudioComposerReferenceActions` + clientul real `prepareCodevalancheDesktopHarnessCommandInvocation`
 * cu un catalog „ready” (aceeași formă ca în testul de contract); simulate doar granițele (setteri React, rețea).
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/chat/codevalanche-composer-ordinary-slash-text.test.mts
 */

const { createCodevalancheStudioComposerReferenceActions } = await import("../../app/studio/_components/codevalancheStudioComposerReferenceActions.ts")
const { prepareCodevalancheDesktopHarnessCommandInvocation, codevalancheHarnessCommandIdentity } = await import("../../lib/desktop/codevalancheDesktopHarnessCommandsClient.ts")

// Claude Code reads typed slash text itself (an unknown name is its own answer to give);
// Codex does not, and its TUI refuses an unknown name (decision D1, 10 Oct 2026).
const CLAUDE = {
  workspaceRoot: "C:/proj",
  driverId: "anthropic-cli",
  harnessId: "claude-code",
  connectionId: "conn-1",
  modelConnectionId: "conn-1",
  nativeAccountRef: null,
  harnessVersion: "2.9.0",
} as const
const CODEX = { ...CLAUDE, driverId: "codex", harnessId: "codex", harnessVersion: "0.156.1" } as const
type Request = typeof CLAUDE | typeof CODEX
const REQUEST: Request = CLAUDE

function readyCatalog(commands: Array<{ name: string; delivery: unknown }> = [], request: Request = REQUEST) {
  const provenance = request.harnessId === "codex" ? "codex-pinned" as const : "claude-native" as const
  return {
    schema: "codevalanche.harness-commands@2" as const,
    status: "ready" as const,
    harnessId: request.harnessId,
    connectionId: request.connectionId,
    identity: codevalancheHarnessCommandIdentity(request),
    commands: commands.map((command) => ({ name: command.name, description: null, delivery: command.delivery, provenance })),
    observedAt: new Date().toISOString(),
    limitations: [] as string[],
    provenance: { kind: provenance, source: null },
  }
}

test.beforeEach(t => t.mock.timers.enable({ apis: ["setTimeout"] }))

async function typeAndSubmit(t: TestContext, value: string, catalog: ReturnType<typeof readyCatalog>, request: Request = REQUEST, menu: readonly unknown[] = []) {
  const validationErrors: string[] = []
  const sent: string[] = []
  const outcome = Promise.withResolvers<void>()
  const preparations: ReturnType<typeof prepareCodevalancheDesktopHarnessCommandInvocation>[] = []
  const send = () => {
    sent.push(value)
    outcome.resolve()
  }
  const input = {
    agentPrompt: value,
    chatInputRef: { current: { value, selectionStart: value.length, selectionEnd: value.length, focus() {}, setSelectionRange() {} } },
    selectedWorkspace: { id: "ws_1", rootDir: REQUEST.workspaceRoot },
    onComposerValidationError: (message: string) => {
      validationErrors.push(message)
      outcome.resolve()
    },
    onChangeAgentPrompt: () => {},
  }
  const noop = () => {}
  const actions = createCodevalancheStudioComposerReferenceActions({
    input: input as never,
    router: {} as never,
    isNewConversationDraft: false,
    tasksHomeWorkspace: null as never,
    isCreatingContextWorkspace: false,
    setIsCreatingContextWorkspace: noop as never,
    setContextWorkspaceError: noop as never,
    setProjectSwitch: noop as never,
    selectDraftConversationWorkspace: noop as never,
    rememberedTasksHomeWorkspaceId: null,
    setRememberedTasksHomeWorkspaceId: noop as never,
    setProjectPickerOpen: noop as never,
    setProjectPickerQuery: noop as never,
    composerTriggerMenu: null,
    setComposerTriggerMenu: noop as never,
    dismissedComposerTriggerTokenRef: { current: null },
    slashCommandTrigger: null,
    setSlashCommandTrigger: noop as never,
    setSlashCommandActiveIndex: noop as never,
    slashCommandAffordance: { state: "enabled" } as never,
    composerReferencesDeliverable: true,
    setComposerReferences: noop as never,
    slashMenuCommands: menu as never,
    isHarnessCommandScopeCurrent: () => true,
    prepareHarnessCommandInvocation: (text: string) => {
      const result = prepareCodevalancheDesktopHarnessCommandInvocation(request, text, { fetchImpl: (async () => { throw new Error("no network in this test") }) as never, catalog: catalog as never })
      preparations.push(result)
      return result
    },
  })
  const consumed = actions.invokeTypedSlashCommand(value, send)
  if (!consumed) send() // the composer's ordinary submission when no command claims the text
  await outcome.promise
  await Promise.all(preparations)
  // A second dispatch or refusal can arrive after the first outcome, even on the fallback path.
  t.mock.timers.runAll()
  return { consumed, validationErrors, sent }
}

test("control: a command the harness catalog knows as NATIVE is delivered to the harness (the observer works)", async (t) => {
  const result = await typeAndSubmit(t, "/status", readyCatalog([{ name: "status", delivery: { kind: "native" } }]))
  assert.equal(result.consumed, true)
  assert.deepEqual(result.validationErrors, [])
  assert.deepEqual(result.sent, ["/status"], "a native command goes to the harness as typed")
})

test("control: the client contract says an unknown /word with a ready catalog is ordinary text", async () => {
  const invocation = await prepareCodevalancheDesktopHarnessCommandInvocation(REQUEST, "/health returns 500 on staging, why?", {
    fetchImpl: (async () => { throw new Error("no network") }) as never,
    catalog: readyCatalog() as never,
  })
  assert.deepEqual(invocation, { kind: "text", text: "/health returns 500 on staging, why?" })
})

for (const text of [
  "/health returns 500 on staging, why?",
  "/tmp is full, what can I delete?",
  "/api returns 404 only in production",
]) {
  test(`an ordinary message that starts with /word is sent, not refused: ${text}`, async (t) => {
    const result = await typeAndSubmit(t, text, readyCatalog())
    assert.deepEqual(result.validationErrors, [], `the composer refused an ordinary message: ${result.validationErrors.join(" | ")}`)
    assert.deepEqual(result.sent, [text], "the message must reach the harness as typed (kind: text = ordinary words)")
  })
}

test("on Codex an unknown typed /word is refused like Codex's own TUI, and a leading space sends the words", async (t) => {
  const catalog = readyCatalog([{ name: "compact", delivery: { kind: "native" } }], CODEX)
  const refused = await typeAndSubmit(t, "/health returns 500 on staging, why?", catalog, CODEX)
  assert.equal(refused.consumed, true)
  assert.deepEqual(refused.sent, [], "Codex never receives slash text it cannot run")
  assert.deepEqual(refused.validationErrors, ["Unrecognized command /health. Start with a space to send it as text."])
  const escaped = await typeAndSubmit(t, " /health returns 500 on staging, why?", catalog, CODEX)
  assert.deepEqual(escaped, { consumed: false, validationErrors: [], sent: [" /health returns 500 on staging, why?"] })
  const path = await typeAndSubmit(t, "/usr/bin/tool is missing", catalog, CODEX)
  assert.deepEqual(path, { consumed: false, validationErrors: [], sent: ["/usr/bin/tool is missing"] }, "a path is not a command name")
  const unavailable = await typeAndSubmit(t, "/tmp is full", { ...catalog, status: "unavailable", commands: [], limitations: ["command-catalog-invalid"] } as never, CODEX)
  assert.deepEqual(unavailable.sent, [], "a missing catalog never turns a typed command into model text")
  assert.equal(unavailable.validationErrors.length, 1)
  // Codex's /goal is not offered (its goal methods are not wired), so /goal is
  // Codevalanche's where its goal control is on, and an unknown name where not.
  const appGoal = { id: "goal", label: "/goal", title: "goal", kind: "insert", source: "app", description: "Goal", insertText: "/goal " }
  const owned = await typeAndSubmit(t, "/goal ship the release", catalog, CODEX, [appGoal])
  assert.deepEqual(owned, { consumed: false, validationErrors: [], sent: ["/goal ship the release"] }, "Codevalanche's goal control takes it on submit")
  const unowned = await typeAndSubmit(t, "/goal ship the release", catalog, CODEX)
  assert.deepEqual(unowned.sent, [], "without Codevalanche's goal control, Codex never receives /goal as text")
  assert.deepEqual(unowned.validationErrors, ["Unrecognized command /goal. Start with a space to send it as text."])
})
