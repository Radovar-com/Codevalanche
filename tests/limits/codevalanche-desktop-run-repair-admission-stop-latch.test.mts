import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

import { AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE, createAgentChatAdmissionCancelLatch } from "../../app/studio/_components/containers/agentChatRunReceipts.ts"

/**
 * H-L1-09 — „latch-ul de Stop la admitere” (`createAgentChatAdmissionCancelLatch`,
 * app/studio/_components/containers/agentChatStopRunActions.ts) pastreaza INTENTIA de Stop a unei
 * conversatii (`pending.set(conversationKey, cancel)`, :498-500) fara termen: singurul cod care o sterge este
 * `consume(...)` (la `onServerRunStarted`, agentChatDesktopProtocolDraftActions.ts:207-216) sau `cancel(...)`;
 * `clear(conversationKey)` (:527-529) nu are NICIUN apelant in produs.
 *
 * Lantul din UI: `handleStopAgentRun` (agentChatStopRunActions.ts:111-117) fara `pendingAttempt` si fara run id
 * cunoscut face `latch.request(conversationKey, cancelDesktopRun)`. Daca admiterea esueaza (nu apare niciodata un
 * run id), intentia ramane; urmatoarea rulare pornita in aceeasi conversatie FARA `initialStartAttempt` (trimiterea de
 * adnotari/dovezi din panoul Browser: agentChatPreviewAnnotationActions.ts:157-168 cheama `runMaterializedChatDraft` fara
 * attempt; drenarea cozii din client, care ar fi fost al doilea caz, e cod mort) apeleaza `consume(conversationKey, runId)`,
 * care o OPRESTE imediat.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/limits/codevalanche-desktop-run-repair-admission-stop-latch.test.mts
 */

test("control: un Stop cerut inainte de run id este executat pe EXACT rularea careia ii apartine", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  const cancelled: string[] = []
  latch.request("ws:conv", async (runId) => { cancelled.push(runId); return true })
  assert.equal(await latch.consume("ws:conv", "run_A"), true)
  assert.deepEqual(cancelled, ["run_A"])
  // folosita o data, intentia dispare
  assert.equal(await latch.consume("ws:conv", "run_B"), false)
  assert.deepEqual(cancelled, ["run_A"])
})

test("P5: Stop without an attempt or run ID reports unconfirmed and cannot cancel a future run", async () => {
  registerRepositoryImportResolution()
  const otherRequests: string[] = []
  const networkBoundary = mock.method(globalThis, "fetch", async (input: string) => {
    const path = new URL(input, "https://codevalanche.test").pathname
    if (path.endsWith("/prompt-queue")) {
      return Response.json({ ok: true, snapshot: {
        workspaceId: "ws", conversationId: "restored", queueGeneration: "queue-fixture", sequence: 1,
        rows: [], claims: [], steering: [], migration: null, capabilities: { liveInterjection: false },
        dispatchPaused: true, dispatchPauseReason: "stopped",
      } })
    }
    otherRequests.push(path)
    return Response.json({ ok: true, state: { status: "cancelled" } })
  })
  try {
    const { createAgentChatStopRunActions } = await import("../../app/studio/_components/containers/agentChatStopRunActions.ts")
    const context = { workspaceId: "ws", conversationId: "restored", conversationKey: "ws:restored", selectedPath: null, projectContext: null }
    const errors: unknown[] = [], aborted: string[] = []
    const latch = createAgentChatAdmissionCancelLatch()
    const scope = { workspaceId: context.workspaceId, conversationId: context.conversationId, visitGeneration: 1 }
    const ports: Parameters<typeof createAgentChatStopRunActions>[0] = {
      captureGoalScope: () => scope,
      isGoalScopeCurrent: captured => { assert.equal(captured, scope); return true },
      getActiveRunContext: () => context,
      input: { setError: (message: unknown) => errors.push(message) },
      activeStudioRunRegistry: { getServerRunId: () => null, getController: () => null, abort: (key: string) => { aborted.push(key); return false } },
      activeConversationKey: context.conversationKey, desktopAgentProjection: null, readDesktopAgentProjection: () => null,
      setDesktopAgentProjection() {}, dispatchChatActionForConversation() {}, router: { refresh() {} },
      admissionCancelLatchRef: { current: latch },
    }
    const actions = createAgentChatStopRunActions(ports)
    await actions.handleStopAgentRun()
    assert.deepEqual(errors, [AGENT_CHAT_STOP_UNCONFIRMED_MESSAGE])
    assert.deepEqual(aborted, [], "unknown Stop cannot claim the stream was stopped")
    assert.equal(await latch.consume(context.conversationKey, "future-run"), false, "no conversation-wide intent remains")
    assert.deepEqual(otherRequests, [], "unknown Stop must never send a cancellation for a later run")
  } finally { networkBoundary.mock.restore() }
})

test("H-L1-09: un Stop al unei admiteri care a esuat nu trebuie sa opreasca o rulare ulterioara a conversatiei", async () => {
  const latch = createAgentChatAdmissionCancelLatch()
  const cancelled: string[] = []
  registerRepositoryImportResolution()
  // Only the lifecycle boundary is simulated. The real draft owner must retire
  // a Stop written during an admission which returns without a server run id.
  const mocked = mock.module("../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts", {
    namedExports: { runAgentChatDesktopProtocolLifecycle: async () => {
      latch.request("ws:conv", async (runId) => { cancelled.push(runId); return true })
    } },
  })
  try {
    const { createAgentChatDesktopProtocolDraftActions } = await import("../../app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts")
    const context = { workspaceId: "ws", conversationId: "conv", conversationKey: "ws:conv", selectedPath: null, projectContext: null }
    const actions = createAgentChatDesktopProtocolDraftActions({
      input: { selectedWorkspace: { id: "ws", rootDir: "C:/fixture", name: "Fixture" } },
      directRunServerRunIdsRef: { current: new Map() }, getActiveRunContext: () => context,
      createRunPresentationScope: () => ({ setError() {}, setToast() {} }),
      captureComposerDraftHydrationState: () => ({ isContentCurrent: () => true }),
      clearDesktopAgentProjectionForNewRun() {}, isRunModelAuthorityCurrent: () => true,
      beginModelAuthorityContinuation: () => ({ controller: new AbortController(), finish() {} }),
      resolveRunnableActiveGoalForRun: () => null, admissionCancelLatchRef: { current: latch },
    } as never)
    await actions.runCodevalancheDesktopAgentProtocolDraft({ id: "annotation", body: "notes", modelId: "codex/test" } as never, context, {
      modelAuthorityTicket: { conversationKey: "ws:conv", modelAuthorityIdentity: "account" } as never,
    })
  } finally { mocked.restore() }
  // 3. mai tarziu, o adnotare din panoul Browser porneste o rulare noua in aceeasi conversatie, fara attempt:
  await latch.consume("ws:conv", "run_B_annotation")
  assert.deepEqual(
    cancelled,
    [],
    `Stop-ul apasat pentru o admitere esuata a oprit ulterior rularea ${cancelled.join(",")} pe care persoana nu a oprit-o`,
  )
})
