// P14 (28 Nov 2026): one gesture of Send has ONE id, born once for the words in the box.
// TODAY: every press builds a draft with an id of its own, so two presses of one gesture are told
// apart from two messages only by the clock (`SEND_GESTURE_WINDOW_MS`, 1.5 s). On a machine where
// the first start takes longer than that, the second press starts the message a second time.
// WANTED: the id is born at the first press and kept with the box until its words change; the
// second press carries the same id, and the same id never starts twice, whatever the clock says.
import assert from "node:assert/strict"
import test from "node:test"
import { DRAFT_WORKSPACE_CONVERSATION_ID } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
const { createAgentChatSubmitAdmissionActions } = await import("../../app/studio/_components/containers/agentChatSubmitAdmissionActions.ts")
const { materializeAgentChatDraftConversationForSubmit } = await import("../../app/studio/_components/containers/agentChatDraftConversationMaterialization.ts")
const { buildStudioChatComposerDraft } = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")

type Fixture = ReturnType<typeof createAgentChatSubmitFixture>
type BoxDraft = NonNullable<Fixture["entryPorts"]["composerDraftRef"]["current"]>

/** A box with words in it, whose stored draft takes patches at once, as the composer's does. */
function boxWith(words: string) {
  const sent: Array<{ id: string; body: string }> = []
  const base = createAgentChatSubmitFixture()
  const composerDraftRef = { current: { body: words } as unknown as BoxDraft | null }
  const fixture = createAgentChatSubmitFixture({ entry: {
    chat: { ...base.entryPorts.chat, agentPrompt: words, composerReferences: [] },
    composerDraftRef,
    patchActiveComposerDraft: (patch: object) => { composerDraftRef.current = { ...(composerDraftRef.current ?? {}), ...patch } as BoxDraft },
    // The door a send goes through; a start that has not finished yet, as while a run is starting.
    submitDraftAfterPermission: (async (input: { draft: { id: string; body: string } }) => {
      sent.push({ id: input.draft.id, body: input.draft.body })
      return await new Promise<boolean>(() => undefined)
    }) as never,
  } })
  const press = () => { void fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null) }
  return { fixture, composerDraftRef, sent, press }
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve)) }

test("two presses on the same words carry the same id", async () => {
  const { sent, press } = boxWith("ship it")
  press()
  await settle()
  press()
  await settle()
  assert.equal(sent.length, 2, "both presses reached the door (the door decides, by id)")
  assert.equal(sent[1]!.id, sent[0]!.id, "the second press of one gesture is the same send, by id")
})

test("words changed after a press are a new message with a new id", async () => {
  const { sent, press, composerDraftRef, fixture } = boxWith("ship it")
  press()
  await settle()
  // The person edits the box: every edit of the words drops the id kept with them.
  composerDraftRef.current = { ...(composerDraftRef.current ?? {}), body: "ship it now", pendingAdmissionKey: undefined } as BoxDraft
  ;(fixture.entryPorts.chat as { agentPrompt: string }).agentPrompt = "ship it now"
  press()
  await settle()
  assert.equal(sent.length, 2)
  assert.notEqual(sent[1]!.id, sent[0]!.id, "other words, another id")
})

test("an admitted retry bypasses waiting rows only while no other run owns the conversation", async () => {
  for (const owner of ["same native run", "foreign native run", "unknown native run", "unpublished queued run"] as const) {
    const base = createAgentChatSubmitFixture()
    const ownRunId = "reserved-first-send"
    const draft = { ...base.draft, body: "Try this again." }
    const isRunning = owner !== "unpublished queued run"
    const destinations: string[] = []
    const { entryActions, entryPorts } = createAgentChatSubmitFixture({ entry: {
      chat: { ...base.entryPorts.chat, agentPrompt: draft.body },
      composerDraftRef: { current: { ...draft, pendingAdmissionKey: draft.id,
        pendingAdmissionCreatedAt: draft.createdAt, retryAdmittedRunId: ownRunId } as BoxDraft },
      agentChatRunActivity: { isRunning },
      activeStudioRunRegistry: { isActive: () => false, getServerRunId: () => null },
      desktopAgentProjection: isRunning && owner !== "unknown native run" ? { runId: owner === "same native run" ? ownRunId : "unrelated-run" } as never : null,
      followUpCapability: { effectiveBehavior: "steer", steerSupported: true, unsupportedReason: null },
      readQueuedPrompts: () => owner === "foreign native run" ? [] : [{ ...base.draft, id: "second-message",
        queueDelivery: { state: owner === "unpublished queued run" ? "sending" : "queued" } }],
      queueFollowUpPrompt: async () => { destinations.push("queue"); return "accepted" },
      steerRunningAgent: async () => { assert.fail("the admitted prompt must not be steered") },
      submitDraftAfterPermission: async ({ draft: submitted }) => { destinations.push(submitted.id); return true },
    } })
    const result = await entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null)
    assert.deepEqual([result, destinations], owner === "same native run" ? ["accepted", [draft.id]] : ["busy", []], owner)
    assert.equal(entryPorts.composerDraftRef.current?.pendingAdmissionKey, draft.id, owner)
  }
})

test("two deliberate sends of identical words reach admission within one second", t => {
  const desktop = globalThis as { codevalancheDesktop?: unknown }
  const previousDesktop = desktop.codevalancheDesktop
  desktop.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  t.after(() => { desktop.codevalancheDesktop = previousDesktop })
  let now = Date.parse("2026-11-29T12:00:00Z")
  t.mock.method(Date, "now", () => now)
  const received: string[] = []
  const { ports, draft, actions } = createAgentChatSubmitFixture({ ports: {
    runCodevalancheDesktopAgentProtocolDraft: current => {
      received.push(current.id)
      return new Promise<void>(() => undefined)
    },
  } })
  const send = (draftToSend: typeof draft) => actions.runMaterializedChatDraft({
    draft: draftToSend,
    runContext: ports.getActiveRunContext(),
    submittedModelId: draftToSend.modelId,
    submittedModel: null,
    modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
  })
  const first = { ...draft, createdAt: new Date(now).toISOString() }
  assert.equal(send(first), true)
  now += 100
  assert.equal(send({ ...first }), false)
  const second = { ...draft, id: "separate_intention", createdAt: new Date(now).toISOString() }
  assert.equal(send(second), true, "another admission key must reach the motor")
  assert.deepEqual(received, [first.id, second.id])
})

test("the same id never starts twice, however late the second press arrives", async () => {
  const previousDesktop = (globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop
  ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  const started: string[] = [], errors: unknown[] = [], restored: string[] = []
  const fixture = createAgentChatSubmitFixture({ ports: {
    createRunPresentationScope: () => ({ setError: error => { if (error) errors.push(error) }, setToast: () => undefined }),
    restoreSubmittedDraftToComposer: draft => { restored.push(draft.id) },
    // A slow start: the run has not registered yet and has not settled.
    runCodevalancheDesktopAgentProtocolDraft: (draft) => { started.push(draft.id); return new Promise<void>(() => undefined) },
  } })
  try {
    const { ports, draft } = fixture
    const send = (d: typeof draft) => createAgentChatSubmitAdmissionActions(ports).runMaterializedChatDraft({
      draft: d, runContext: ports.getActiveRunContext(), submittedModelId: d.modelId, submittedModel: null,
      modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
    })
    assert.equal(send(draft), true)
    now += 4_000 // longer than any gesture window: the clock must not be what decides
    assert.equal(send({ ...draft }), false, "the same id is the same send")
    assert.deepEqual([started, errors, restored], [[draft.id], [], []], "one start, no refusal, no words back")
  } finally {
    Date.now = realNow
    ;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = previousDesktop
  }
})

test("another pending Send does not forget the first key, even after the second settles", async t => {
  const desktop = globalThis as { codevalancheDesktop?: unknown }
  const previousDesktop = desktop.codevalancheDesktop
  desktop.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
  t.after(() => { desktop.codevalancheDesktop = previousDesktop })
  const started: string[] = []
  const firstRun = Promise.withResolvers<void>()
  const secondRun = Promise.withResolvers<void>()
  const { ports, draft } = createAgentChatSubmitFixture({ ports: {
    runCodevalancheDesktopAgentProtocolDraft: current => {
      started.push(current.id)
      return current.id === "second_intention" ? secondRun.promise : firstRun.promise
    },
  } })
  const send = (current: typeof draft) => createAgentChatSubmitAdmissionActions(ports).runMaterializedChatDraft({
    draft: current,
    runContext: ports.getActiveRunContext(),
    submittedModelId: current.modelId,
    submittedModel: null,
    modelAuthorityTicket: ports.captureCurrentModelAuthorityTicket()!,
  })
  const second = { ...draft, id: "second_intention", body: "A different message" }
  assert.equal(send(draft), true)
  assert.equal(send(second), true)
  secondRun.resolve()
  await secondRun.promise
  assert.equal(send({ ...draft }), false)
  assert.deepEqual(started, [draft.id, second.id])
  firstRun.resolve()
  await firstRun.promise
  assert.equal(send(draft), true, "an admitted retry can consult the native receipt after the earlier attempt settles")
})

for (const provisional of [false, true]) {
  const door = provisional ? "New task" : "an existing conversation"
  test(`P03: ${door} admits the first message exactly once under its original key`, async t => {
    const desktop = globalThis as { codevalancheDesktop?: unknown }
    const previousDesktop = desktop.codevalancheDesktop
    desktop.codevalancheDesktop = { enabled: true, source: "local-sidecar" }
    t.after(() => { desktop.codevalancheDesktop = previousDesktop })

    const conversationId = provisional ? DRAFT_WORKSPACE_CONVERSATION_ID : "existing"
    const context = { workspaceId: "ws", conversationId, conversationKey: `ws:${conversationId}`, selectedPath: "README.md", projectContext: null }
    const admission = Promise.withResolvers<void>()
    t.after(() => admission.resolve())
    const permission = { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } } as const
    const permissionRequested = Promise.withResolvers<void>()
    const permissionReply = Promise.withResolvers<typeof permission>()
    t.after(() => permissionReply.resolve(permission))
    const permissions: Array<{ target: string; provisional: boolean }> = []
    const stopped: Array<{ runId: string; conversationKey: string }> = []
    const materializations: string[] = []
    const creates: Array<{ path: string; method: string | undefined; prompt: string; key: string }> = []
    const runs: Array<{ key: string; draftConversationId: string | undefined; scopeKey: string; authorityKey: string; path: string | null; permission: unknown }> = []
    const { actions, draft, ports } = createAgentChatSubmitFixture({ context, ports: {
      materializeDraftConversationForSubmit: (submitted) => {
        materializations.push(submitted.id)
        return materializeAgentChatDraftConversationForSubmit({
          draft: submitted, workspaceId: context.workspaceId, currentAttachmentBatchId: "fixture-batch",
          fetchImpl: async (target, init) => {
            const body = JSON.parse(String(init?.body))
            creates.push({ path: String(target), method: init?.method, prompt: body.initialPrompt, key: body.idempotencyKey })
            return Response.json({ conversation: { id: "created", workspaceId: "ws" } })
          },
          getActiveRunContext: () => context,
          buildComposerDraftFromCurrentChat: patch => buildStudioChatComposerDraft({
            body: patch.body ?? "", attachments: patch.attachments ?? [], attachmentBatchId: "fixture-batch",
            workspaceRevision: "rev", modelId: submitted.modelId!, reasoningEffort: submitted.reasoningEffort, mode: submitted.mode,
          }),
          writeStoredComposerDraftState: () => undefined, dispatchDraftConversationPromptCleared: () => undefined,
          patchActiveComposerDraft: () => undefined, clearDraftConversationComposerState: () => undefined,
          setError: message => assert.fail(String(message)),
        })
      },
      finalizeNativePermissionForSubmit: (target, isProvisional) => {
        permissions.push({ target, provisional: isProvisional })
        permissionRequested.resolve()
        return permissionReply.promise
      },
      runCodevalancheDesktopAgentProtocolDraft: async (current, scope, options) => {
        runs.push({ key: current.id, draftConversationId: current.conversationId, scopeKey: scope.conversationKey,
          authorityKey: options.modelAuthorityTicket.conversationKey, path: scope.selectedPath, permission: current.nativePermission })
        assert.ok(options.initialStartAttempt)
        const latch = ports.admissionCancelLatchRef.current
        assert.equal(await latch.consumeAttempt(options.initialStartAttempt, "first-run", scope), true)
        await admission.promise
        latch.clearAttempt(options.initialStartAttempt)
      },
    } })
    const send = () => actions.submitDraftAfterPermission({
      draft: { ...draft }, submittedModelId: draft.modelId, submittedModel: null, isPermissionPolicyCurrent: () => true,
    })
    const first = send()
    const duplicate = send()
    const target = provisional ? "created" : "existing"
    await permissionRequested.promise
    assert.deepEqual(permissions, [{ target, provisional }])
    assert.deepEqual(runs, [], "no run may start before permission is confirmed")
    const latch = ports.admissionCancelLatchRef.current
    const attempt = latch.attemptFor(context.conversationKey)
    assert.ok(attempt)
    latch.requestAttempt(attempt, async (runId, scope) => {
      stopped.push({ runId, conversationKey: scope.conversationKey })
      return true
    })
    const duplicateDuringPermission = provisional ? null : send()
    permissionReply.resolve(permission)
    assert.deepEqual(await Promise.all([first, duplicate]), [true, false])
    assert.equal(await duplicateDuringPermission, provisional ? null : false)
    assert.deepEqual(permissions, [{ target, provisional }])
    assert.deepEqual(runs, [{
      key: draft.id, draftConversationId: target, scopeKey: `ws:${target}`, authorityKey: `ws:${target}`, path: context.selectedPath, permission,
    }])
    assert.deepEqual(stopped, [{ runId: "first-run", conversationKey: `ws:${target}` }])
    assert.deepEqual(creates, provisional ? [{
      path: "/api/codevalanche/workspaces/ws/conversations", method: "POST", key: `studio-send:${draft.id}`, prompt: draft.body,
    }] : [])
    assert.deepEqual(materializations, provisional ? [draft.id] : [])
  })
}
