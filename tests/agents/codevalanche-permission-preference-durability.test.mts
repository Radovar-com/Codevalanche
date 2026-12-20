import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L14/_loader/register.mts"

import assert from "node:assert/strict"
import test from "node:test"

/**
 * H-L14-11 — a doua instanță a familiei H-L14-04 („preferință de UI care nu supraviețuiește”, tipar 8 din DEDUPE-INDEX §3 / audit UI-04):
 * preferința de PERMISIUNE implicită (modul ales pentru proiect și pentru aplicație, per harness).
 *
 * Lanțul de rezolvare al unui task nou într-un proiect (`codevalancheStudioPermissionModes.ts:223-261`): conversație (server, durabil) → proiect (localStorage) →
 * aplicație (localStorage) → implicitul harness-ului (Claude Code = „auto”, Codex = „:workspace”). `useAgentChatNativePermissionState.ts:166-201`
 * (`handleSelectNativePermission`) scrie alegerea în `localStorage` (`writeStoredWorkspaceNativePermissionPreference` + `writeStoredAppNativePermissionPreference`) și, DOAR pentru
 * o conversație deja materializată, pe conversație. Shell-ul Tauri leagă o origine loopback NOUĂ la fiecare pornire ⇒ `localStorage` e gol după repornire; documentul durabil de stare UI
 * (`studioUiStateDocument.ts:130-153`) oglindește modelul (`lastModelPreference`), colapsările, organizatorul, 9 chei de preferințe și drafturile — dar NU permisiunea.
 * Rezultat: după repornire, orice task NOU cade pe implicitul harness-ului, nu pe modul ales de utilizator (de ex. „plan” ⇒ „auto” la Claude Code): o alegere
 * mai restrictivă se pierde în tăcere (selectorul arată modul activ, dar nimic nu spune că s-a schimbat).
 *
 * Teste (cod real, funcții pure): (control) în aceeași pornire alegerea proiectului câștigă; (fapt) cu `localStorage` gol rezultatul e implicitul harness-ului;
 * (roșu) cheile de stocare ale preferinței de permisiune ar trebui să aibă oglindă durabilă, ca modelul — nu au.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/agents/codevalanche-permission-preference-durability.test.mts
 */

const modes = await import("../../app/studio/_components/codevalancheStudioPermissionModes.ts")
const { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID } = await import("../../lib/ai/codevalancheNativePermission.ts")
const storage = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")
const document = await import("../../lib/codevalanche/studio/studioUiStateDocument.ts")
const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")

const ADVERTISED = ["default", "acceptEdits", "plan", "auto"]
const SUBJECT = { tenantId: "tenant-1", userId: "user-1" }

test("control (aceeași pornire): alegerea proiectului câștigă asupra implicitului harness-ului", () => {
  const picked = modes.resolveCodevalancheStudioPermissionModeSelection({
    harnessId: "claude-code",
    advertisedModeIds: ADVERTISED,
    entryPoint: "project",
    workspaceModeId: "plan",
    appModeId: "plan",
  })
  assert.deepEqual(picked, { modeId: "plan", source: "workspace" })
})

test("fapt: după repornire (localStorage gol) un task nou în proiect cade pe implicitul harness-ului", () => {
  const afterRestart = modes.resolveCodevalancheStudioPermissionModeSelection({
    harnessId: "claude-code",
    advertisedModeIds: ADVERTISED,
    entryPoint: "project",
    workspaceModeId: null,
    appModeId: null,
  })
  // #54 (owner, 11 Oct 2026): implicitul nu mai e „auto” impus de noi, ci „Implicit din harness”,
  // care nu trimite niciun mod: se aplică setarea proprie a lui Claude Code.
  assert.deepEqual(afterRestart, { modeId: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, source: "harness-default" })
})

test("control: mecanismul de oglindă durabilă există și acoperă modelul ales (lastModelPreference)", () => {
  assert.ok(Object.keys(document.StudioAppUiStateDocumentSchema.shape).includes("lastModelPreference"))
})

test("selected permission survives a new origin through the real durable mirror and document schema", async (t) => {
  const memory = new Map<string, string>()
  const target = new EventTarget()
  const originalWindow = globalThis.window
  const originalDispatch = globalThis.dispatchEvent
  const originalFetch = globalThis.fetch
  const patches: Array<{ rendererPreferences?: Record<string, string> }> = []
  Object.assign(target, { localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  } })
  globalThis.window = target as never
  globalThis.dispatchEvent = target.dispatchEvent.bind(target)
  globalThis.fetch = (async (_url, init) => {
    patches.push(JSON.parse(String(init?.body)))
    return new Response("{}")
  }) as typeof fetch
  const uninstall = client.installStudioDurableRendererPreferencesMirror()
  t.after(() => { uninstall(); globalThis.window = originalWindow; globalThis.dispatchEvent = originalDispatch; globalThis.fetch = originalFetch })
  const permission = { contractId: "claude-code", value: "plan", native: { permissionMode: "plan" } } as const
  const workspace = { subject: SUBJECT, workspaceId: "workspace-1", workspaceRoot: "C:/proj", harnessId: "claude-code" }
  storage.writeStoredWorkspaceNativePermissionPreference({ ...workspace, permission })
  storage.writeStoredAppNativePermissionPreference({ subject: SUBJECT, permission })
  const lastWorkspace = { ...workspace, workspaceId: "workspace-119", workspaceRoot: "C:/projects/" + "x".repeat(200) }
  for (let index = 0; index < 120; index++) storage.writeStoredWorkspaceNativePermissionPreference({
    ...lastWorkspace, workspaceId: `workspace-${index}`, permission,
  })
  await client.flushStudioDurableWritesBeforeQuit()
  const persisted = document.StudioAppUiStateDocumentSchema.parse({
    ...document.createEmptyStudioAppUiStateDocument(SUBJECT),
    rendererPreferences: Object.assign({}, ...patches.map(patch => patch.rendererPreferences ?? {})),
  })
  memory.clear()
  for (const [key, value] of Object.entries(persisted.rendererPreferences)) memory.set(key, value)
  assert.deepEqual(storage.readStoredWorkspaceNativePermissionPreference(workspace), permission)
  assert.deepEqual(storage.readStoredAppNativePermissionPreference({ subject: SUBJECT, harnessId: "claude-code" }), permission)
  assert.deepEqual(storage.readStoredWorkspaceNativePermissionPreference(lastWorkspace), permission,
    "many project choices must not turn one aggregate value into an over-cap preference")
  assert.equal(storage.readStoredAppNativePermissionPreference({ subject: SUBJECT, harnessId: "codex" }), null)
})
