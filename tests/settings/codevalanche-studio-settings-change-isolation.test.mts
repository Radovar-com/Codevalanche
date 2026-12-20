import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import ts from "typescript"
import { createCodevalancheDesktopSettingsReader } from "../../lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"
import { createDefaultCodevalancheDesktopSettings, normalizeCodevalancheDesktopComposerSettings } from "../../lib/desktop/codevalancheDesktopSettings.ts"
import type { CodevalancheDesktopSettingsClientResult } from "../../lib/desktop/settings/codevalancheDesktopSettingsClient.ts"

async function loadHandler(file: string, name: string, bindings: Record<string, unknown>) {
  const source = await fs.readFile(file, "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let declaration = ""
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node.getText(tree)
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name && node.initializer) {
      declaration = `const ${name} = ${node.initializer.getText(tree)}`
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(declaration, `actual ${name} must be present`)
  const code = ts.transpileModule(declaration.replace(/^export\s+/, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  return new Function(...Object.keys(bindings), `${code};return ${name}`)(...Object.values(bindings))
}

async function followUpPreferenceFixture() {
  const events = new EventTarget()
  const pending: Array<(result: CodevalancheDesktopSettingsClientResult) => void> = []
  const values: string[] = []
  let cleanup: (() => void) | undefined
  const hook = await loadHandler("app/studio/_components/useCodevalancheComposerFollowUpBehavior.ts", "useCodevalancheComposerFollowUpBehavior", {
    useEffect: (effect: () => () => void) => { cleanup = effect() },
    useState: (initial: string) => [initial, (next: string) => values.push(next)],
    window: events,
    CODEVALANCHE_COMPOSER_DEFAULT_FOLLOW_UP_BEHAVIOR: "steer",
    CODEVALANCHE_DESKTOP_SETTINGS_CHANGED_EVENT: "codevalanche-desktop-settings-changed",
    fetchCodevalancheDesktopSettings: () => new Promise<CodevalancheDesktopSettingsClientResult>((resolve) => pending.push(resolve)),
    normalizeCodevalancheDesktopComposerSettings,
    createCodevalancheDesktopSettingsReader,
    resolveCodevalancheComposerFollowUpCapabilityForHarness: () => ({}),
  })
  hook("claude-code")
  return { events, pending, values, cleanup: () => cleanup?.() }
}

function followUpSettings(behavior: "steer" | "queue", ok = true): CodevalancheDesktopSettingsClientResult {
  const settings = createDefaultCodevalancheDesktopSettings()
  return { ok, settings: { ...settings, composer: { ...settings.composer, followUpBehavior: behavior } },
    providerReadiness: [], source: ok ? "file" : "default", settingsPath: null,
    writable: ok, error: ok ? null : "synthetic_failed_read", revision: ok ? `revision-${behavior}` : null }
}

const flushPreferenceRead = () => new Promise<void>((resolve) => setImmediate(resolve))

test("composer adopts confirmed Queue preference without another read, and the old response cannot undo it", async () => {
  const fixture = await followUpPreferenceFixture()
  try {
    fixture.events.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed", {
      detail: { settingsResult: followUpSettings("queue") },
    }))
    assert.equal(fixture.pending.length, 1, "the save already supplied the authoritative document")
    fixture.pending[0]!(followUpSettings("steer"))
    await flushPreferenceRead()
    assert.deepEqual(fixture.values, ["queue"])
  } finally { fixture.cleanup() }
})

test("composer ignores older refresh responses and does not adopt defaults from a failed Settings read", async () => {
  const fixture = await followUpPreferenceFixture()
  try {
    fixture.events.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
    fixture.pending[1]!(followUpSettings("queue"))
    await flushPreferenceRead()
    fixture.pending[0]!(followUpSettings("steer"))
    await flushPreferenceRead()
    fixture.events.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
    fixture.pending[2]!(followUpSettings("steer", false))
    await flushPreferenceRead()
    assert.deepEqual(fixture.values, ["queue"])
  } finally { fixture.cleanup() }
})

test("a composer Settings read cannot publish after unmount", async () => {
  const fixture = await followUpPreferenceFixture()
  fixture.cleanup()
  fixture.pending[0]!(followUpSettings("queue"))
  await flushPreferenceRead()
  assert.deepEqual(fixture.values, [])
})

test("ordinary preference saves preserve active model authority; provider changes still invalidate it", async () => {
  let invalidations = 0
  let loads = 0
  const reload = await loadHandler("app/studio/_components/containers/useAgentChatModelCatalog.ts", "reloadDesktopModels", {
    readCodevalancheDesktopModeFromGlobal: () => ({ enabled: true }),
    modelAuthoritySettingsRevisionRef: { current: 0 },
    latestModelAuthoritySurfaceRef: { current: {} },
    input: { selectedWorkspace: { id: "workspace" } },
    activeConversationKey: "workspace:A",
    modelAuthorityIdentity: "user:workspace",
    replaceStudioConversationChatAuthoritySurface: () => { invalidations++ },
    abortStaleModelAuthorityContinuations: () => {},
    modelDiscovery: { invalidateModelAuthority: () => {} },
    setModelAuthoritySettingsRevision: () => {},
    loadCodevalancheChatModels: async () => { loads++ },
  })
  reload(new CustomEvent("codevalanche-desktop-settings-changed", { detail: { modelAuthorityChanged: false } }))
  assert.equal(invalidations, 0, "changing a terminal or composer preference must not retract a running conversation")
  assert.equal(loads, 0)
  reload(new CustomEvent("codevalanche-desktop-settings-changed", { detail: { modelAuthorityChanged: true } }))
  assert.equal(invalidations, 1)
  reload(new Event("codevalanche-desktop-settings-changed"))
  assert.equal(invalidations, 2, "unclassified external changes remain conservative")
})

test("the settings dialog accepts its saved result without emptying or refetching its controls", async () => {
  const savedResult = { ok: true, settings: { terminal: { defaultLocation: "bottom" } } }
  let result: unknown = savedResult
  let loading = false
  let reads = 0
  const reload = await loadHandler("app/studio/_components/CodevalancheStudioSettingsDialog.tsx", "reloadDesktopSettings", {
    cancelled: false,
    desktopSettingsLoadGenerationRef: { current: 1 },
    // QA lot 2026-09-13: the dialog now owns one AbortController per read so a

    // superseded read is cancelled; the sliced handler dereferences the ref.

    desktopSettingsReadControllerRef: { current: null },
    setDesktopSettingsResult: (next: unknown) => { result = next },
    setIsDesktopSettingsLoading: (next: boolean) => { loading = next },
    setDesktopSettingsError: () => {},
    fetchCodevalancheDesktopSettings: async () => { reads++; return savedResult },
    technicalSettingsError: (message: string) => message,
    settingsMessage: (message: string) => message,
  })
  reload(new CustomEvent("codevalanche-desktop-settings-changed", { detail: { settingsResult: savedResult, modelAuthorityChanged: false } }))
  assert.equal(result, savedResult)
  assert.equal(loading, false)
  assert.equal(reads, 0)
})

test("a provider runtime refresh keeps the existing settings mounted until the replacement arrives", async () => {
  const existing = { ok: true, settings: { providers: [] } }
  const updated = { ok: true, settings: { providers: [{ providerId: "codex" }] } }
  let result: unknown = existing
  let finish!: (value: unknown) => void
  const reload = await loadHandler("app/studio/_components/CodevalancheStudioSettingsDialog.tsx", "reloadDesktopSettings", {
    cancelled: false,
    desktopSettingsLoadGenerationRef: { current: 1 },
    // QA lot 2026-09-13: the dialog now owns one AbortController per read so a

    // superseded read is cancelled; the sliced handler dereferences the ref.

    desktopSettingsReadControllerRef: { current: null },
    setDesktopSettingsResult: (next: unknown) => { result = next },
    setIsDesktopSettingsLoading: () => {},
    setDesktopSettingsError: () => {},
    fetchCodevalancheDesktopSettings: () => new Promise(resolve => { finish = resolve }),
    technicalSettingsError: (message: string) => message,
    settingsMessage: (message: string) => message,
  })
  reload(new Event("codevalanche-desktop-settings-changed"))
  assert.equal(result, existing, "background refresh must not remove the provider accordions")
  finish(updated)
  await Promise.resolve()
  assert.equal(result, updated)
})

test("visibility saves retain connection evidence without preserving it across a credential change", async () => {
  const settings = { providers: [{ providerId: "codex", enabled: true, hiddenModelIds: [] }] }
  const inventory = { providers: [{ providerId: "codex", runtime: { authenticated: true } }] }
  const base = { ok: true, settings, revision: "one", runtimeInventory: inventory }
  const save = await loadHandler("app/studio/_components/CodevalancheStudioSettingsDialog.tsx", "saveDesktopSettingsSnapshot", {
    desktopSettingsResult: base,
    saveCodevalancheDesktopSettings: async (next: unknown) => ({ ok: true, settings: next, revision: "two", runtimeInventory: null }),
  })
  const next = { providers: [{ ...settings.providers[0], hiddenModelIds: ["codex:gpt-5.5"] }] }
  assert.equal((await save(next)).runtimeInventory, inventory, "a successful PUT has no runtime evidence; it must not remove the connected account's checkboxes")
  const changedConnection = { providers: [{ ...next.providers[0], secretRef: { secretName: "another-key" } }] }
  assert.equal((await save(changedConnection)).runtimeInventory, null)
})

test("the dialog publishes whether the actual saved provider settings changed", async () => {
  const base = { providers: [{ providerId:"codex", enabled:true }], defaultProviderId:"codex", defaultModelId:"model", terminal:{defaultLocation:"right"} }
  const saved = { ok:true, settings:{ ...base, terminal:{defaultLocation:"bottom"} } }
  let event: CustomEvent | null = null
  // The dialog no longer spells the seven model-authority fields itself: it
  // reads the same definition the models route keys its cache on.
  const { buildCodevalancheDesktopModelAuthoritySignature } = await import(
    "../../lib/desktop/codevalancheDesktopModelAuthoritySignature.ts"
  )
  const publish = await loadHandler("app/studio/_components/CodevalancheStudioSettingsDialog.tsx", "publishCodevalancheDesktopSettingsChanged", {
    desktopSettingsResult: { ok:true, settings:base },
    latestDesktopSettingsResultRef: { current:saved },
    buildCodevalancheDesktopModelAuthoritySignature,
    // The published payload is scoped to the identity whose write produced it,
    // so a reader can refuse a document that belongs to another profile.
    settingsWriteScopeRef: { current: { profileKey: "acct-7f3", generation: 4 } },
    window: { dispatchEvent: (next: CustomEvent) => { event = next } },
  })
  publish()
  assert.equal(event?.detail?.modelAuthorityChanged, false)
  assert.equal(event?.detail?.settingsResult, saved)
  assert.equal(event?.detail?.settingsProfileKey, "acct-7f3")
  saved.settings = { ...saved.settings, defaultModelId:"another-model" }
  publish()
  assert.equal(event?.detail?.modelAuthorityChanged, true)
})

test("real preference PUTs pass through the source dialog publisher and trigger no fresh model discovery", async () => {
  const { executeCodevalancheDesktopSettingsPut } = await import("../../compat/motor-node/workspace-activity-git/codevalancheDesktopSettingsApiContract.mts")
  const { buildCodevalancheDesktopModelAuthoritySignature } = await import("../../lib/desktop/codevalancheDesktopModelAuthoritySignature.ts")
  const baseSettings = createDefaultCodevalancheDesktopSettings()
  const preferences = [
    { terminal: { ...baseSettings.terminal, fontSize: 19 } },
    { composer: { ...baseSettings.composer, followUpBehavior: "queue" } },
    { localization: { ...baseSettings.localization, language: "ro" } },
  ]
  for (const preference of preferences) {
    let document = JSON.stringify(baseSettings)
    let freshLoads = 0
    const reload = await loadHandler("app/studio/_components/containers/useAgentChatModelCatalog.ts", "reloadDesktopModels", {
      readCodevalancheDesktopModeFromGlobal: () => ({ enabled: true }),
      modelAuthoritySettingsRevisionRef: { current: 0 }, latestModelAuthoritySurfaceRef: { current: {} },
      input: { selectedWorkspace: { id: "workspace" } }, activeConversationKey: "workspace:A", modelAuthorityIdentity: "user:workspace",
      replaceStudioConversationChatAuthoritySurface: () => {}, abortStaleModelAuthorityContinuations: () => {},
      modelDiscovery: { invalidateModelAuthority: () => {} }, setModelAuthoritySettingsRevision: () => {},
      loadCodevalancheChatModels: async (options?: { fresh?: boolean }) => { if (options?.fresh) freshLoads++ },
    })
    const saved = await executeCodevalancheDesktopSettingsPut({
      env: { CODEVALANCHE_DESKTOP_SETTINGS_PATH: "C:/fixture/settings.json" },
      readText: async () => document, writeText: async (_path, next) => { document = next },
      body: { ...baseSettings, ...preference }, withWriteLock: async run => run(),
    })
    assert.equal(saved.ok, true)
    const publish = await loadHandler("app/studio/_components/CodevalancheStudioSettingsDialog.tsx", "publishCodevalancheDesktopSettingsChanged", {
      desktopSettingsResult: { ok: true, settings: baseSettings }, latestDesktopSettingsResultRef: { current: saved },
      buildCodevalancheDesktopModelAuthoritySignature, settingsWriteScopeRef: { current: { profileKey: "fixture", generation: 1 } },
      window: { dispatchEvent: reload },
    })
    publish()
    assert.equal(freshLoads, 0, `saving ${Object.keys(preference)[0]} must not spawn model discovery`)
    publish(true)
    assert.equal(freshLoads, 1, "explicit Refresh still bypasses the probe caches")
  }
})
