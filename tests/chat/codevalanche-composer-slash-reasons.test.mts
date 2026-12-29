import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"

import assert from "node:assert/strict"
import test from "node:test"

/**
 * H-L2-02 — comenzile slash arata utilizatorului COD DE MASINA („native-tui-only”, „command-arguments-require-native-adapter”) in loc de o propozitie,
 * si doar in engleza (mesaj critic netradus + inselator).
 *
 * (a) Meniul slash. `normalizeCodevalancheStudioHarnessSlashCommands` (codevalancheStudioSlashCommands.ts:44-45) pune `disabledReason = command.delivery.reason`
 *     pentru orice comanda `unsupported`; pentru catalogul Codex fixat (`tests/fixtures/codex-pinned-commands.json`, aceeasi lista pe care o serveste gazda, tinuta de `desktop_metadata.rs`)
 *     motivul e `"native-tui-only"` sau `"native-control-adapter-unavailable"`. `CodevalancheStudioSlashCommandMenu.tsx:97-101` il afiseaza AS-IS sub comanda.
 *     Cele mai multe din cele ~60 de comenzi Codex apar in meniu cu un cod, nu cu un motiv (fara traducere, fara explicatie).
 * (b) Comanda tastata. Cand catalogul nu e in meniu (lipit + Enter, sau spatiul dupa nume a inchis meniul), `invokeTypedSlashCommand`
 *     (codevalancheStudioComposerReferenceActions.ts:343-368) cere clientului `prepareCodevalancheDesktopHarnessCommandInvocation`, iar pentru `unsupported`
 *     da `onComposerValidationError(invocation.reason)` (linia 359): textul e codul brut al clientului („command-arguments-require-native-adapter”,
 *     „command-catalog-unavailable”, „command-binding-changed”, „prompt-argument-required”…) — `onComposerValidationError` = `setError` al containerului
 *     (AgentChatContainer.tsx:2341), deci acela e textul din banda de eroare.
 *
 * Cod real: normalizatorul, catalogul Codex, clientul de comenzi si fabrica `createCodevalancheStudioComposerReferenceActions` (granitele simulate: setteri React, retea).
 * Control: o comanda `native` e livrata fara eroare (aparatul de masura functioneaza); si verificatorul „propozitie” respinge un cod si accepta o propozitie.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/chat/codevalanche-composer-slash-reasons.test.mts
 */

const { createCodevalancheStudioComposerReferenceActions } = await import("../../app/studio/_components/codevalancheStudioComposerReferenceActions.ts")
const { normalizeCodevalancheStudioHarnessSlashCommands } = await import("../../app/studio/_components/codevalancheStudioSlashCommands.ts")
const { default: codexPinnedCommands } = await import("../fixtures/codex-pinned-commands.json", { with: { type: "json" } }) as {
  default: Parameters<typeof normalizeCodevalancheStudioHarnessSlashCommands>[0] }
const { prepareCodevalancheDesktopHarnessCommandInvocation, codevalancheHarnessCommandIdentity } = await import("../../lib/desktop/codevalancheDesktopHarnessCommandsClient.ts")
const { formatCodevalancheStudioCommandUnavailableReason } = await import("../../app/studio/_components/codevalancheStudioSlashCommands.ts")
const { loadCodevalancheLocaleBundle } = await import("../../lib/localization/codevalancheLocaleBundleRegistry.ts")
const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")

const REQUEST = {
  workspaceRoot: "C:/proj",
  driverId: "codex",
  harnessId: "codex",
  connectionId: "conn-1",
  modelConnectionId: "conn-1",
  nativeAccountRef: null,
  harnessVersion: "0.156.1",
} as const

/** O propozitie pentru om: cel putin doua cuvinte separate prin spatiu. Un cod de masina e un singur token kebab-case. */
function readsAsSentence(text: string): boolean {
  return /\S+\s+\S+/u.test(text.trim())
}

test("owned slash refusal codes use the real Romanian and Arabic bundles; external text stays intact", async () => {
  for (const locale of ["ro", "ar"] as const) {
    await loadCodevalancheLocaleBundle(locale)
    const translator = createCodevalancheTranslator(locale)
    const commands = normalizeCodevalancheStudioHarnessSlashCommands(codexPinnedCommands, { translate: (key, values) => translator.t(key, values) })
    const status = commands.find(command => command.id === "status")
    assert.equal(status?.disabledReason, locale === "ro"
      ? "Această comandă merge doar în terminal."
      : "يعمل هذا الأمر في الطرفية فقط.")
  }
  assert.equal(formatCodevalancheStudioCommandUnavailableReason("The server needs its configuration file."), "The server needs its configuration file.")
})

test("owned prompt and workspace authorization codes are translated, and controls explain how to omit arguments", async () => {
  await loadCodevalancheLocaleBundle("ro")
  const translator = createCodevalancheTranslator("ro")
  const translate: NonNullable<Parameters<typeof formatCodevalancheStudioCommandUnavailableReason>[1]> = (key, values) => translator.t(key, values)
  for (const reason of ["prompt-binding-unavailable", "workspace_root_not_authorized", "workspace_root_not_registered", "workspace_root_unresolved", "workspace_root_required"]) {
    assert.equal(formatCodevalancheStudioCommandUnavailableReason(reason, translate), translator.t("studio.composer.commandUnavailable"))
  }
  assert.equal(formatCodevalancheStudioCommandUnavailableReason("command-arguments-require-native-adapter", translate),
    "Folosește această comandă fără argumente pentru a-i deschide controlul.")
})

test("control: verificatorul separa o propozitie de un cod de masina", () => {
  assert.equal(readsAsSentence("There are no changes to review."), true)
  assert.equal(readsAsSentence("This command is unavailable for the selected harness."), true)
  assert.equal(readsAsSentence("native-tui-only"), false)
  assert.equal(readsAsSentence("command-arguments-require-native-adapter"), false)
})

test("meniul slash: motivul pentru care o comanda Codex e dezactivata trebuie sa fie o propozitie, nu un cod (ce citeste omul sub comanda)", () => {
  const commands = normalizeCodevalancheStudioHarnessSlashCommands(codexPinnedCommands)
  const disabled = commands.filter((command) => command.disabledReason)
  assert.ok(disabled.length > 0 && disabled.length < commands.length, "catalogul real are si comenzi active, si comenzi dezactivate")
  const codes = disabled.filter((command) => !readsAsSentence(command.disabledReason ?? ""))
  assert.deepEqual(
    codes.map((command) => `${command.label}: ${command.disabledReason}`).slice(0, 6),
    [],
    `${codes.length} din ${disabled.length} comenzi dezactivate se afiseaza cu un cod de masina in loc de motiv (primele: ${codes.slice(0, 3).map((command) => `${command.label} -> ${command.disabledReason}`).join(" | ")})`,
  )
})

function readyCatalog(commands: Array<{ name: string; delivery: unknown }>) {
  return {
    schema: "codevalanche.harness-commands@2" as const,
    status: "ready" as const,
    harnessId: REQUEST.harnessId,
    connectionId: REQUEST.connectionId,
    identity: codevalancheHarnessCommandIdentity(REQUEST),
    commands: commands.map((command) => ({ name: command.name, description: null, delivery: command.delivery, provenance: "codex-pinned" as const })),
    observedAt: new Date().toISOString(),
    limitations: [],
    provenance: { kind: "codex-pinned" as const, source: null },
  }
}

async function typeAndSubmit(t: import("node:test").TestContext, value: string, catalog: ReturnType<typeof readyCatalog>, options: { knownMenu?: boolean; running?: boolean } = {}) {
  const validationErrors: string[] = []
  const sent: string[] = []
  const outcome = Promise.withResolvers<void>()
  const preparations: Promise<unknown>[] = []
  const send = () => { sent.push(value); outcome.resolve() }
  const input = {
    agentPrompt: value,
    isRunningAgent: options.running ?? false,
    chatInputRef: { current: { value, selectionStart: value.length, selectionEnd: value.length, focus() {}, setSelectionRange() {} } },
    selectedWorkspace: { id: "ws_1", rootDir: REQUEST.workspaceRoot },
    onComposerValidationError: (message: string) => { validationErrors.push(message); outcome.resolve() },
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
    // Catalogul NU e in meniu (lipit + Enter / meniul inchis de spatiul de dupa nume): comanda ajunge la client.
    slashMenuCommands: options.knownMenu ? normalizeCodevalancheStudioHarnessSlashCommands(catalog.commands as never) : [],
    isHarnessCommandScopeCurrent: () => true,
    prepareHarnessCommandInvocation: (text: string) => {
      const result = prepareCodevalancheDesktopHarnessCommandInvocation(REQUEST, text, { fetchImpl: (async () => { throw new Error("no network in this test") }) as never, catalog: catalog as never })
      preparations.push(result)
      return result
    },
  })
  const consumed = actions.invokeTypedSlashCommand(value, send)
  if (!consumed) send() // same ordinary submission fallback as the mounted composer
  await outcome.promise
  await Promise.all(preparations)
  t.mock.timers.runAll()
  return { consumed, validationErrors, sent }
}

// Codex 0.156.1 has one native entry in production, /compact; /review is pinned unsupported (D5).
test("control: o comanda declarata NATIVA de harness e livrata fara eroare", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const result = await typeAndSubmit(t, "/compact", readyCatalog([{ name: "compact", delivery: { kind: "native" } }]))
  assert.equal(result.consumed, true)
  assert.deepEqual(result.validationErrors, [])
  assert.deepEqual(result.sent, ["/compact"])
})

test("known Codex compact refuses arguments before the composer text fallback; a live run does not refuse it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const catalog = readyCatalog([{ name: "compact", delivery: { kind: "native" } }])
  for (const options of [{ knownMenu: true }, { knownMenu: false }]) {
    const refused = await typeAndSubmit(t, "/compact focus on the API", catalog, options)
    assert.deepEqual(refused.sent, [], "compact arguments must never become model text")
    assert.equal(refused.validationErrors.length, 1)
    // UPDATED 11 Oct 2026 (owner: a live run blocks nothing in the composer).
    // A live writer still never receives compact through turn/steer, but the
    // composer no longer refuses it: it goes to the one send door, whose plan
    // queues a session command for after the live turn
    // (tests/codevalanche-composer-live-run-next-turn.test.mts).
    const busy = await typeAndSubmit(t, "/compact", catalog, { ...options, running: true })
    assert.deepEqual(busy.sent, ["/compact"])
    assert.deepEqual(busy.validationErrors, [])
    const accepted = await typeAndSubmit(t, "/compact", catalog, options)
    assert.deepEqual(accepted.sent, ["/compact"])
  }
})

const REFUSALS: Array<[string, string, Array<{ name: string; delivery: unknown }>]> = [
  ["comanda UI cu argumente (/rename <titlu>)", "/rename Quarterly plan", [{ name: "rename", delivery: { kind: "ui", target: "rename" } }]],
  ["comanda doar-TUI (/status)", "/status", [{ name: "status", delivery: { kind: "unsupported", reason: "native-tui-only" } }]],
  ["comanda cu adaptor lipsa (/compact)", "/compact", [{ name: "compact", delivery: { kind: "unsupported", reason: "native-control-adapter-unavailable" } }]],
]

for (const [label, typed, catalogCommands] of REFUSALS) {
  test(`comanda tastata, refuzata: mesajul din banda de eroare e o propozitie, nu un cod — ${label}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const result = await typeAndSubmit(t, typed, readyCatalog(catalogCommands))
    assert.equal(result.sent.length, 0, "comanda nu trebuie trimisa modelului")
    assert.equal(result.validationErrors.length, 1, `exact o eroare afisata, am primit: ${JSON.stringify(result.validationErrors)}`)
    assert.ok(
      readsAsSentence(result.validationErrors[0]!),
      `utilizatorul vede codul brut ${JSON.stringify(result.validationErrors[0])} in loc de o explicatie`,
    )
  })
}
