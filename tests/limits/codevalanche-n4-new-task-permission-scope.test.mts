/**
 * N4 / B19 / V4-01, review round 2: AN UNRESTRICTED MODE PICKED ON A NEW TASK
 * NEVER COMES BACK ON THE NEXT NEW TASK.
 *
 * The composer container lives per project and every New task of the project
 * is the same id (`draft-new`). A pick of Full access / bypassPermissions made
 * on a New task is bound to `draft-new`. Two leaks were left:
 *
 *  - P1: a QUEUED New task becomes conversation X on the server tick; the
 *    container's `onConversationMaterialized` only navigated, so the pick
 *    stayed bound to `draft-new` and the next New task ran with it.
 *  - The same for a New task left without Send.
 *
 * These tests go through the real code: the queue hook's `ingest`, the
 * container's `onConversationMaterialized`, the permission hook's adoption and
 * its "left the New task" effect, all extracted from the source files.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import test from "node:test"
import ts from "typescript"
import {
  CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,
  createCodevalancheNativePermissionFromCatalog,
  resolveCodevalancheNativePermissionForLaunch,
  type CodevalancheNativePermission,
  type CodevalancheNativePermissionCatalog,
} from "../../lib/ai/codevalancheNativePermission.ts"
import {
  resolveWorkspaceNativePermissionPreference,
  selectConversationScopedNativePermissionSelection,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import {
  isAgentChatQueueAuthorityScopeCurrent,
  resolveAgentChatQueueDraftTransfer,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { buildStudioChatConversationKey } from "../../app/studio/_components/containers/studioConversationChatState.ts"
import {
  adoptAgentChatNativePermissionSessionSelections,
  releaseAgentChatNativePermissionDraftSelections,
  type AgentChatNativePermissionSessionSelections,
} from "../../app/studio/_components/containers/agentChatNativePermissionSessionSelections.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const HARNESSES = [
  { id: "codex", profiles: [":read-only", ":workspace", ":danger-full-access"], unrestricted: ":danger-full-access", safe: ":workspace" },
  { id: "claude-code", profiles: ["auto", "manual", "acceptEdits", "plan", "bypassPermissions", "dontAsk"], unrestricted: "bypassPermissions", safe: "acceptEdits" },
] as const

const DRAFT = "draft-new"
const WORKSPACE = "ws_n4_fixture"
const MATERIALIZED = `cwc_idem_${"b".repeat(48)}`

function catalogOf(harness: (typeof HARNESSES)[number]): CodevalancheNativePermissionCatalog {
  return { harnessId: harness.id, providerSupported: true, profiles: harness.profiles.map(id => ({ id, description: null, allowed: true })) }
}

async function readTree(file: string) {
  const source = await fs.readFile(file, "utf8")
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

function find(tree: ts.SourceFile, match: (node: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (node: ts.Node) => { if (match(node)) found.push(node); ts.forEachChild(node, visit) }
  visit(tree)
  return found
}

function run<T>(code: string, bindings: Record<string, unknown>): T {
  const compiled = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  return new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as T
}

/** The session state of `useAgentChatNativePermissionDiscovery`, driven through its own code. */
async function permissionHookState(initial: AgentChatNativePermissionSessionSelections, initialConversationId: string) {
  const file = "app/studio/_components/containers/useAgentChatNativePermissionState.ts"
  const tree = await readTree(file)
  let state = initial
  const setNativePermissionSelections = (update: unknown) => {
    state = typeof update === "function" ? (update as (current: typeof state) => typeof state)(state) : update as typeof state
  }
  // The hook's adoption, as the container calls it.
  const adopt = find(tree, node => ts.isFunctionDeclaration(node) && node.name?.text === "adoptNativePermissionSelectionsForConversation")
  assert.equal(adopt.length, 1, "the permission hook owns the adoption")
  const adoptNativePermissionSelectionsForConversation = run<(from: string, to: string) => void>(
    `${adopt[0].getText(tree)}; return adoptNativePermissionSelectionsForConversation`,
    { setNativePermissionSelections, adoptAgentChatNativePermissionSessionSelections,
      modelAuthorityIdentity: initial.modelAuthorityIdentity, selectedHarnessId: "codex",
      input: { selectedWorkspace: { id: WORKSPACE, rootDir: "C:/fixture" } },
      adoptedPermissionScopesRef: { current: new Map() } },
  )
  // The hook's effect on a conversation change (the view leaving a New task).
  const effects = find(tree, node => ts.isCallExpression(node) && node.expression.getText(tree) === "useEffect"
    && node.arguments[1]?.getText(tree) === "[input.conversationId]") as ts.CallExpression[]
  // (Pinned on its own below; absent, a route change only changes the prop.)
  const input = { conversationId: initialConversationId }
  const previousConversationIdRef = { current: initialConversationId }
  const effect = effects.length === 1
    ? run<() => void>(`return ${effects[0].arguments[0].getText(tree)}`, {
      input, previousConversationIdRef, setNativePermissionSelections, releaseAgentChatNativePermissionDraftSelections,
    })
    : () => {}
  return {
    adoptNativePermissionSelectionsForConversation,
    /** What the route change does: a new `conversationId` prop, then the effect. */
    navigate(conversationId: string) { input.conversationId = conversationId; effect() },
    /** What the hook hands to the resolver as "picked in this session" for the view. */
    explicitlySelected(harnessId: string, conversationId = input.conversationId): CodevalancheNativePermission | null {
      return selectConversationScopedNativePermissionSelection({
        harnessId, permission: state.permissions[harnessId], conversationId,
        selectedInConversationId: state.conversationIds[harnessId],
      })
    },
    get state() { return state },
  }
}

/** The container's `onConversationMaterialized`, fed by the queue hook's real `ingest`. */
async function queuedNewTaskIngress(ports: {
  activeConversationKey: string
  adoptNativePermissionSelectionsForConversation: (from: string, to: string) => void
  calls: string[]
  /** BUG-P07 B-BROW-03: the queue authority's transfer, as the Browser scope owner receives it. */
  browserReceipts?: unknown[]
}) {
  const containerTree = await readTree("app/studio/_components/containers/useAgentChatComposerQueue.ts")
  const callbacks = find(containerTree, node => ts.isPropertyAssignment(node) && node.name.getText(containerTree) === "onConversationMaterialized"
    && ts.isCallExpression(node.parent.parent) && node.parent.parent.expression.getText(containerTree) === "useAgentChatQueueAuthority")
  assert.equal(callbacks.length, 1, "the container answers the queued New task's materialization")
  const onConversationMaterialized = run<(transfer: { workspaceId: string; fromConversationId: string; toConversationId: string }) => void>(
    `return ${(callbacks[0] as ts.PropertyAssignment).initializer.getText(containerTree)}`,
    {
      activeConversationKeyRef: { current: ports.activeConversationKey },
      buildStudioChatConversationKey,
      buildStudioConversationHref: (workspaceId: string, conversationId: string) => `/studio/${workspaceId}/${conversationId}`,
      router: { push: (href: string) => ports.calls.push(`push ${href}`) },
      // The words in the box go along too (codevalanche-composer-fresh-durable-draft); no box here.
      carryAgentChatNewTaskBox: () => {}, composerDraftRef: { current: null }, chatInputRef: { current: null },
      dispatchChatActionForConversation: () => {}, patchActiveComposerDraft: () => {}, writeMaterializedComposerDraft: () => {},
      acceptCodevalancheBrowserDraftMaterialization: (transfer: unknown) => { ports.browserReceipts?.push(transfer) },
      adoptNativePermissionSelectionsForConversation: (from: string, to: string) => {
        ports.calls.push(`adopt ${from} -> ${to}`)
        ports.adoptNativePermissionSelectionsForConversation(from, to)
      },
    },
  )
  const hookTree = await readTree("app/studio/_components/containers/agentChatQueueAuthorityHook.ts")
  const ingest = find(hookTree, node => ts.isVariableDeclaration(node) && node.name.getText(hookTree) === "ingest")
  assert.equal(ingest.length, 1)
  const scope = { workspaceId: WORKSPACE, conversationId: DRAFT, authorityKey: "account-A" }
  const bindings = {
    useCallback: (callback: unknown) => callback, scopeRef: { current: scope },
    publisherRef: { current: { expectation: () => ({ queueGeneration: "pqg_a", sequence: 1 }), publish: () => ({ published: true }) } },
    reportedTransferRef: { current: null }, onMaterializedRef: { current: onConversationMaterialized },
    applySnapshotRef: { current: () => ports.calls.push("projected") }, pollingControllerRef: { current: null },
    reconcileUnknownSteerRows: () => {}, resolveAgentChatQueueDraftTransfer, isAgentChatQueueAuthorityScopeCurrent,
  }
  const ingestFn = run<(snapshot: unknown, scope: unknown) => string>(`const ${ingest[0].getText(hookTree)}; return ingest`, bindings)
  // The server tick turned the draft queue into conversation MATERIALIZED.
  const snapshot = { workspaceId: WORKSPACE, conversationId: DRAFT, queueGeneration: "pqg_b", sequence: 0, rows: [], claims: [],
    draftTransfer: { sourceGeneration: "pqg_a", destinationConversationId: MATERIALIZED } }
  return () => ingestFn(snapshot, scope)
}

for (const harness of HARNESSES) {
  const catalog = catalogOf(harness)
  const unrestricted = createCodevalancheNativePermissionFromCatalog({ catalog, harnessId: harness.id, profileId: harness.unrestricted })
  const safe = createCodevalancheNativePermissionFromCatalog({ catalog, harnessId: harness.id, profileId: harness.safe })
  assert.ok(unrestricted && safe)
  // What a pick also wrote to the workspace and the app (read, never inherited).
  const remembered = { stored: { kind: "native" as const, permission: unrestricted }, appStored: { kind: "native" as const, permission: unrestricted } }
  const resolveFor = (explicitlySelected: CodevalancheNativePermission | null, conversationModeId: string | null = null) =>
    resolveWorkspaceNativePermissionPreference({ harnessId: harness.id, catalog, explicitlySelected, conversationModeId, entryPoint: "project", ...remembered })

  test(`N4 ${harness.id} ${harness.unrestricted}: a QUEUED New task takes its pick to the conversation it became; the next New task starts on the harness default`, async () => {
    const hook = await permissionHookState({ modelAuthorityIdentity: "account-A", permissions: { [harness.id]: unrestricted },
      conversationIds: { [harness.id]: DRAFT } }, DRAFT)
    assert.deepEqual(hook.explicitlySelected(harness.id), unrestricted, "picked on the New task, it applies there")
    const calls: string[] = []
    const browserReceipts: unknown[] = []
    const tick = await queuedNewTaskIngress({ activeConversationKey: buildStudioChatConversationKey(WORKSPACE, DRAFT),
      adoptNativePermissionSelectionsForConversation: hook.adoptNativePermissionSelectionsForConversation, calls, browserReceipts })
    assert.equal(tick(), "superseded")
    assert.deepEqual(browserReceipts, [{ workspaceId: WORKSPACE, fromConversationId: DRAFT, toConversationId: MATERIALIZED }],
      "BUG-P07 B-BROW-03: the same callback hands the Browser scope owner the queue authority's accepted creation")
    hook.navigate(MATERIALIZED)
    // The next New task of the same project (same container, same `draft-new`).
    hook.navigate(DRAFT)
    assert.equal(hook.explicitlySelected(harness.id), null, "the next New task gets no explicit unrestricted pick")
    const next = resolveFor(hook.explicitlySelected(harness.id))
    assert.equal(next?.value, CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
    assert.equal(resolveCodevalancheNativePermissionForLaunch(next), null, "the next New task runs with no unrestricted permission of ours")
    // The conversation it became keeps the explicit pick.
    hook.navigate(MATERIALIZED)
    assert.deepEqual(hook.explicitlySelected(harness.id), unrestricted, "kept by the conversation the queued New task became")
    assert.equal(resolveFor(hook.explicitlySelected(harness.id))?.value, harness.unrestricted)
    assert.deepEqual(calls, [`adopt ${DRAFT} -> ${MATERIALIZED}`, `push /studio/${WORKSPACE}/${MATERIALIZED}`],
      "the pick moves to the new conversation before the view navigates there")
  })

  test(`N4 ${harness.id} ${harness.unrestricted}: a materialization the view no longer shows does not move or navigate anything`, async () => {
    const hook = await permissionHookState({ modelAuthorityIdentity: "account-A", permissions: { [harness.id]: unrestricted },
      conversationIds: { [harness.id]: DRAFT } }, DRAFT)
    const calls: string[] = []
    const tick = await queuedNewTaskIngress({ activeConversationKey: buildStudioChatConversationKey(WORKSPACE, "cwc_other"),
      adoptNativePermissionSelectionsForConversation: hook.adoptNativePermissionSelectionsForConversation, calls })
    assert.equal(tick(), "superseded")
    assert.deepEqual(calls, [])
  })

  test(`N4 ${harness.id} ${harness.unrestricted}: a New task left without Send does not hand its pick to the next New task`, async () => {
    const hook = await permissionHookState({ modelAuthorityIdentity: "account-A", permissions: { [harness.id]: unrestricted },
      conversationIds: { [harness.id]: DRAFT } }, DRAFT)
    hook.navigate("cwc_existing")
    assert.equal(hook.explicitlySelected(harness.id), null)
    hook.navigate(DRAFT)
    assert.equal(hook.explicitlySelected(harness.id), null)
    assert.equal(resolveFor(hook.explicitlySelected(harness.id))?.value, CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
    // A conversation that recorded the mode as its own still opens on it.
    assert.equal(resolveFor(null, harness.unrestricted)?.value, harness.unrestricted)
  })

  test(`N4 ${harness.id}: a SAFE pick made on a New task keeps following the person (N3)`, async () => {
    const hook = await permissionHookState({ modelAuthorityIdentity: "account-A", permissions: { [harness.id]: safe },
      conversationIds: { [harness.id]: DRAFT } }, DRAFT)
    hook.navigate("cwc_existing")
    assert.deepEqual(hook.explicitlySelected(harness.id), safe)
    hook.navigate(DRAFT)
    assert.deepEqual(hook.explicitlySelected(harness.id), safe)
    assert.equal(resolveWorkspaceNativePermissionPreference({ harnessId: harness.id, catalog, explicitlySelected: hook.explicitlySelected(harness.id),
      conversationModeId: null, entryPoint: "project", stored: { kind: "native", permission: safe }, appStored: null })?.value, harness.safe)
  })

  test(`N4 ${harness.id} ${harness.unrestricted}: leaving a saved conversation keeps its pick for when it is reopened`, async () => {
    const hook = await permissionHookState({ modelAuthorityIdentity: "account-A", permissions: { [harness.id]: unrestricted },
      conversationIds: { [harness.id]: "cwc_a" } }, "cwc_a")
    hook.navigate(DRAFT)
    assert.equal(hook.explicitlySelected(harness.id), null, "never on the New task")
    hook.navigate("cwc_a")
    assert.deepEqual(hook.explicitlySelected(harness.id), unrestricted, "back in the conversation that picked it")
  })
}

test("N4 the permission hook drops a New task pick when the view leaves the New task", async () => {
  const tree = await readTree("app/studio/_components/containers/useAgentChatNativePermissionState.ts")
  const effects = find(tree, node => ts.isCallExpression(node) && node.expression.getText(tree) === "useEffect"
    && node.arguments[1]?.getText(tree) === "[input.conversationId]") as ts.CallExpression[]
  assert.equal(effects.length, 1)
  assert.match(effects[0].arguments[0].getText(tree), /releaseAgentChatNativePermissionDraftSelections\(current, left, input\.conversationId\)/)
})

test("N4 the session-selection rules leave unrelated state untouched", () => {
  const catalog = catalogOf(HARNESSES[0])
  const full = createCodevalancheNativePermissionFromCatalog({ catalog, harnessId: "codex", profileId: ":danger-full-access" })
  assert.ok(full)
  const state = { modelAuthorityIdentity: "a", permissions: { codex: full }, conversationIds: { codex: "cwc_a" } }
  assert.equal(adoptAgentChatNativePermissionSessionSelections(state, DRAFT, MATERIALIZED), state)
  assert.equal(adoptAgentChatNativePermissionSessionSelections(state, "cwc_a", "cwc_a"), state)
  assert.equal(releaseAgentChatNativePermissionDraftSelections(state, "cwc_a", DRAFT), state, "only the New task id is reused")
  assert.equal(releaseAgentChatNativePermissionDraftSelections(state, DRAFT, "cwc_b"), state, "nothing bound to the New task")
  const onDraft = { ...state, conversationIds: { codex: DRAFT } }
  assert.equal(releaseAgentChatNativePermissionDraftSelections(onDraft, DRAFT, DRAFT), onDraft)
  assert.deepEqual(releaseAgentChatNativePermissionDraftSelections(onDraft, DRAFT, "cwc_b"), { modelAuthorityIdentity: "a", permissions: {}, conversationIds: {} })
})
