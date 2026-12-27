import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS } from "../../lib/agent/codevalancheAgentSendReceiptDeadline.ts"

import { runAgentChatDesktopProtocolLifecycle } from "../../app/studio/_components/containers/agentChatDesktopProtocolRunLifecycle.ts"
import { createInitialStudioChatState, reduceStudioChat } from "../../app/studio/_state/studioChatSlice.ts"
import type { StudioAction, StudioChatRunLocalEntry, StudioState } from "../../app/studio/_state/studioReducer.ts"
import {
  appendStoredStudioChatLocalEntries,
  getStudioChatLocalEntriesStorageKey,
  migrateStoredStudioChatLocalEntries,
  persistStudioChatLocalEntries,
  readStoredStudioChatLocalEntries,
  removeStoredStudioChatLocalEntriesByIds,
} from "../../app/studio/_components/containers/studioChatLocalEntriesStorage.ts"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import {
  readStoredComposerRunDraftState,
  writeStoredComposerRunDraftState,
  type StudioChatComposerRunDraft,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import { buildStudioChatComposerRunDraft } from "../../app/studio/_components/containers/studioComposerRunDraftModel.ts"

registerRepositoryImportResolution()
const { createAgentChatSubmittedDraftLifecycleHandlers } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")

const WORKSPACE_ID = "workspace_1"
const CONVERSATION_ID = "conversation_1"
const CONVERSATION_KEY = `${WORKSPACE_ID}:${CONVERSATION_ID}`
const SUBJECT = { tenantId: "test", userId: "test" }
const RUN_ID = "run_1"
const ADMISSION_KEY = "cq_1"
const PROMPT = "Do the thing"
const ATTACHMENT = {
  id: "accepted-notes", localId: "local-notes", batchId: "test-batch",
  fileName: "notes.txt", mimeType: "text/plain", sizeBytes: 32, kind: "document",
  status: "ready", previewUrl: null, error: null,
} as const
const CANONICAL_PROMPT = { id: "desktop-run-user:run_1", role: "user", runId: RUN_ID, body: PROMPT }

type MessageWrite = { id: string; role: string; runId: string | null; body: string }

type VerifyAdmission = (key: string, signal?: AbortSignal) => Promise<Response>

function useTranscriptFixture(t: TestContext) {
  const storage = new Map<string, string>()
  const key = getStudioChatLocalEntriesStorageKey(WORKSPACE_ID, CONVERSATION_ID)
  const admissionRequests: string[] = []
  let verify: VerifyAdmission | undefined
  t.mock.method(globalThis, "fetch", async (url: string, init: { body: string; signal?: AbortSignal }) => {
    if (url.endsWith("/admissions/receipt")) {
      const { admissionKey } = JSON.parse(init.body) as { admissionKey: string }
      admissionRequests.push(admissionKey)
      return verify?.(admissionKey, init.signal) ?? new Response(null, { status: 404 })
    }
    const { messages } = JSON.parse(init.body) as { messages: MessageWrite[] }
    rows.push(...messages)
    // The route echoes each newly kept row with the conversation it belongs to.
    return Response.json({ ok: true, messages: messages.map(row => ({ ...row, conversationId: CONVERSATION_ID })) }, { status: 201 })
  })
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: Object.assign(new EventTarget(), { localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, value: string) => storage.set(k, value),
    removeItem: (k: string) => storage.delete(k),
  } }) })
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
    else Reflect.deleteProperty(globalThis, "window")
  })
  const rows: MessageWrite[] = []
  return {
    rows,
    admissionRequests,
    verifyAdmission: (read: VerifyAdmission) => { verify = read },
    seedOutbox: (entries: StudioChatRunLocalEntry[]) => storage.set(key, JSON.stringify(entries)),
    readOutbox: () => readStoredStudioChatLocalEntries(WORKSPACE_ID, CONVERSATION_ID),
    migrateOutbox: (entries: StudioChatRunLocalEntry[]) =>
      migrateStoredStudioChatLocalEntries(WORKSPACE_ID, CONVERSATION_ID, entries),
  }
}

type LifecycleInput = Parameters<typeof runAgentChatDesktopProtocolLifecycle>[0]

function directSendFixture(options: {
  modelId: string
  startExternalRun: LifecycleInput["startExternalRun"]
  ownsComposer?: boolean
}) {
  let state = { chat: createInitialStudioChatState() } as unknown as StudioState
  let contentCurrent = true
  const editor = { value: PROMPT }
  const readDraft = () => {
    const stored = readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, CONVERSATION_ID, "")
    return stored?.kind === "resolved" ? stored.draft : null
  }
  const saveDraft = (value: StudioChatComposerRunDraft) =>
    writeStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, CONVERSATION_ID, value)
  const composerDraftRef = { current: options.ownsComposer ? buildStudioChatComposerRunDraft({
    body: PROMPT, modelId: options.modelId, reasoningEffort: null, mode: "chat", workspaceRevision: "rev-1",
    attachments: [ATTACHMENT], attachmentBatchId: "test-batch",
  }) : null }
  if (composerDraftRef.current) saveDraft(composerDraftRef.current)
  const dispatch = (_key: string, action: StudioAction) => { state = reduceStudioChat(state, action) }
  const owner = createAgentChatSubmittedDraftLifecycleHandlers({
    input: { conversationId: CONVERSATION_ID, selectedWorkspace: { id: WORKSPACE_ID, rootDir: "C:/projects/demo" }, composerDraftStorageSubject: SUBJECT } as never,
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    activeConversationKeyRef: { current: CONVERSATION_KEY },
    patchActiveComposerDraft: (patch) => {
      const current = composerDraftRef.current
      if (!current) return
      composerDraftRef.current = { ...current, ...patch } as StudioChatComposerRunDraft
      saveDraft(composerDraftRef.current)
    },
    patchStoredComposerDraft: () => undefined,
    chatInputRef: { current: editor as HTMLTextAreaElement },
    isComposerDraftScopeCurrent: () => true,
    composerDraftRef,
    clearComposerReferencesForConversation: () => undefined,
    failedSendRetryMarkersRef: { current: { attach: () => undefined } },
    setSelectedChatModelReasoning: () => undefined,
    dispatch: (action) => dispatch(CONVERSATION_KEY, action),
  })
  const input = {
    draft: {
      id: ADMISSION_KEY, conversationId: CONVERSATION_ID, body: PROMPT, createdAt: "2026-08-07T09:00:00.000Z",
      workspaceRevision: "rev-1", attachments: options.ownsComposer ? [ATTACHMENT] : [], modelId: options.modelId, reasoningEffort: null, mode: "chat" as const,
    },
    runContext: { workspaceId: WORKSPACE_ID, conversationId: CONVERSATION_ID, conversationKey: "workspace_1:conversation_1", projectContext: null },
    conversationEntries: [], activeGoal: null, authoritySignal: new AbortController().signal,
    isModelAuthorityCurrent: () => true, workspaceRoot: "C:/projects/demo", workspaceName: "demo",
    fetchRunSettings: async () => ({ profile: {}, permissions: {} }), composePromptWithProfile: (prompt: string) => prompt,
    buildPermissionSnapshotForRun: () => [], activeRunKind: "desktop-agent",
    activeStudioRunRegistry: { hasBlocking: () => false, register: () => true, release: () => undefined, unregister: () => undefined, setServerRunId: () => undefined },
    activeConversationKeyRef: { current: "workspace_1:conversation_1" },
    getConversationChatState: () => state.chat,
    dispatchChatActionForConversation: dispatch,
    clearSubmittedComposerDraft: ((draft, context, phase) => {
      if (options.ownsComposer) owner.clearSubmittedComposerDraft(draft, context, { isContentCurrent: () => contentCurrent, phase })
    }) as LifecycleInput["clearSubmittedComposerDraft"],
    setError: () => undefined, setStudioFeedbackToast: () => undefined, abortAgentRunIfContextStale: () => false,
    throwIfAgentRunContextStale: () => undefined, isAgentRunContextCurrent: () => true, isAbortError: () => false,
    removeTransientLocalChatEntries: (_key: string, entryIds: string[]) => {
      state = reduceStudioChat(state, { type: "chat/removeLocalEntries", entryIds } as StudioAction)
    },
    clearSubmittedLocalChatAttachments: () => undefined, restoreSubmittedDraftToComposer: () => undefined,
    persistLocalChatEntriesAndReplaceRegeneratedTurn: (_draft: unknown, _context: unknown, entries: StudioChatRunLocalEntry[]) =>
      persistStudioChatLocalEntries(WORKSPACE_ID, CONVERSATION_ID, entries),
    checkpointLocalChatEntries: (entries: StudioChatRunLocalEntry[], checkpoint?: { persist?: true }) => {
      if (checkpoint?.persist) void persistStudioChatLocalEntries(WORKSPACE_ID, CONVERSATION_ID, entries)
      else appendStoredStudioChatLocalEntries(WORKSPACE_ID, CONVERSATION_ID, entries)
    },
    clearCheckpointLocalChatEntries: (ids: string[]) => removeStoredStudioChatLocalEntriesByIds(WORKSPACE_ID, CONVERSATION_ID, ids),
    routerRefresh: () => undefined,
    notifyRunCompleted: async () => undefined, notifyRunFailed: async () => undefined, reportRunOutcome: () => undefined,
    refreshDesktopAgentRunHistory: () => undefined, setDesktopAgentProjection: () => undefined, writeDesktopAgentRunId: () => undefined,
    canAutoApproveRemoteApproval: () => false, isCodexOrClaudeModel: () => true, buildProviderOptionsForRun: async () => ({}),
    handleStreamEvent: () => null, readAssistantDeltaFromEvent: () => null,
    createLocalEntryBodyFlush: () => ({ push: () => undefined, flush: () => undefined, cancel: () => undefined }),
    startExternalRun: options.startExternalRun,
  } as unknown as LifecycleInput
  return {
    send: () => runAgentChatDesktopProtocolLifecycle(input),
    readLive: () => state.chat.localEntries,
    readDraft,
    editor,
    reopen: (signal = new AbortController().signal) => owner.reconcileRestoredComposerAdmission(signal, () => true),
    replaceWithSameTextDraft: (nextKey?: string) => {
      contentCurrent = false
      editor.value = PROMPT
      composerDraftRef.current = { ...composerDraftRef.current!, body: PROMPT, pendingAdmissionKey: nextKey, pendingAdmissionReceipt: undefined }
      saveDraft(composerDraftRef.current)
    },
  }
}

test("restart after Send acceptance derives one prompt while the pre-receipt copy is visible only in Studio", async (t) => {
  const transcript = useTranscriptFixture(t)
  const accepted = Promise.withResolvers<string>()
  const receipt = Promise.withResolvers<Awaited<ReturnType<LifecycleInput["startExternalRun"]>>>()
  const { send, readLive } = directSendFixture({
    modelId: "claude:claude-sonnet-5",
    startExternalRun: ({ admissionKey }) => {
      accepted.resolve(admissionKey)
      return receipt.promise
    },
  })
  const inFlight = send()
  try {
    assert.equal(await accepted.promise, ADMISSION_KEY)
    assert.equal(readLive().find((row) => row.role === "user")?.body, PROMPT, "optimistic bubble before receipt")
    // Model the measured recovery order: native has accepted the command, then
    // recovers its user row before the reopened Studio tries to drain storage.
    transcript.rows.push(CANONICAL_PROMPT)
    await transcript.migrateOutbox(transcript.readOutbox())
    assert.deepEqual(transcript.rows, [CANONICAL_PROMPT])
  } finally {
    receipt.reject(new Error("fixture closed the original view before it got a receipt"))
    await inFlight
  }
})

for (const edited of [false, true]) {
  test(`pre-admission interruption leaves the existing draft recoverable; receipt only consumes its own key (edited=${edited})`, async (t) => {
    const transcript = useTranscriptFixture(t)
    const request = Promise.withResolvers<Parameters<LifecycleInput["startExternalRun"]>[0]>()
    const receipt = Promise.withResolvers<Awaited<ReturnType<LifecycleInput["startExternalRun"]>>>()
    const { send, readDraft, editor, replaceWithSameTextDraft } = directSendFixture({
      modelId: "claude:claude-sonnet-5",
      ownsComposer: true,
      startExternalRun: (input) => { request.resolve(input); return receipt.promise },
    })
    const running = send()
    try {
      const pending = await request.promise
      assert.equal(editor.value, "", "the optimistically submitted words leave the editor")
      assert.equal(readDraft()?.body, PROMPT, "the saved draft is still recoverable before run.started")
      assert.equal(readDraft()?.pendingAdmissionKey, pending.admissionKey, "the same durable key is available for retry")
      assert.deepEqual(readDraft()?.attachments.map((attachment) => attachment.id), [ATTACHMENT.id])
      await transcript.migrateOutbox(transcript.readOutbox())
      assert.deepEqual(transcript.rows, [], "an unaccepted command is never promoted to a transcript row")
      if (edited) replaceWithSameTextDraft()
      await pending.onRunStarted?.(RUN_ID)
      assert.equal(readDraft()?.body, edited ? PROMPT : "", "a receipt cannot consume another draft, including identical text")
    } finally {
      receipt.reject(new Error("fixture finished observing the transport"))
      await running
    }
  })
}

for (const outcome of ["accepted", "missing", "new-draft"] as const) {
  test(`restart reconciles one saved admission without resending the prompt (${outcome})`, async (t) => {
    const transcript = useTranscriptFixture(t)
    const request = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Awaited<ReturnType<LifecycleInput["startExternalRun"]>>>()
    const fixture = directSendFixture({
      modelId: "claude:claude-sonnet-5", ownsComposer: true,
      startExternalRun: () => { request.resolve(); return response.promise },
    })
    const running = fixture.send()
    try {
      await request.promise
      assert.equal(fixture.readDraft()?.pendingAdmissionReceipt, true)
      transcript.verifyAdmission(async (admissionKey) => {
        if (outcome === "missing") return new Response(null, { status: 404 })
        if (outcome === "new-draft") fixture.replaceWithSameTextDraft("cq_2")
        return Response.json({ ok: true, status: "accepted", received: true, runId: RUN_ID,
          admissionKey, workspaceId: WORKSPACE_ID, conversationId: CONVERSATION_ID })
      })
      await fixture.reopen()
      assert.deepEqual(transcript.admissionRequests, [ADMISSION_KEY], "use the existing receipt, once for this draft")
      assert.deepEqual(transcript.rows, [], "recovery makes no transcript append")
      assert.equal(fixture.readDraft()?.body, outcome === "accepted" ? "" : PROMPT)
      assert.equal(fixture.readDraft()?.pendingAdmissionKey,
        outcome === "accepted" ? undefined : outcome === "new-draft" ? "cq_2" : ADMISSION_KEY)
      assert.deepEqual(fixture.readDraft()?.attachments.map((attachment) => attachment.id),
        outcome === "accepted" ? [] : [ATTACHMENT.id])
    } finally {
      response.reject(new Error("fixture closed the original view without a receipt"))
      await running
    }
  })
}

test("an unanswered receipt lookup on reopening a draft expires without consuming or resending it", async (t) => {
  const transcript = useTranscriptFixture(t)
  const request = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Awaited<ReturnType<LifecycleInput["startExternalRun"]>>>()
  let sends = 0
  const fixture = directSendFixture({
    modelId: "claude:claude-sonnet-5", ownsComposer: true,
    startExternalRun: () => { sends += 1; request.resolve(); return response.promise },
  })
  const running = fixture.send()
  try {
    await request.promise
    const saved = fixture.readDraft()
    assert.equal(saved?.pendingAdmissionReceipt, true)
    assert.equal(saved?.pendingAdmissionKey, ADMISSION_KEY)
    const late = Promise.withResolvers<Response>()
    let transportSignal: AbortSignal | undefined
    transcript.verifyAdmission((_key, signal) => {
      transportSignal = signal
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        void late.promise.then(resolve, reject)
      })
    })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const visit = new AbortController()
    let settled = false
    const inspection = fixture.reopen(visit.signal).then(() => { settled = true })
    assert.deepEqual(transcript.admissionRequests, [ADMISSION_KEY])

    t.mock.timers.tick(CODEVALANCHE_AGENT_SEND_RECEIPT_LOOKUP_MS - 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, false)

    t.mock.timers.tick(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(settled, true, "the reopened draft does not wait forever for a receipt")
    await inspection
    assert.equal(transportSignal?.aborted, true)
    assert.equal(transportSignal?.reason.code, "native_request_timeout")
    assert.equal(visit.signal.aborted, false, "the visit still owns the draft")

    late.resolve(Response.json({ ok: true, status: "accepted", received: true, runId: RUN_ID,
      admissionKey: ADMISSION_KEY, workspaceId: WORKSPACE_ID, conversationId: CONVERSATION_ID }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(fixture.readDraft(), saved, "late confirmation does not alter a draft whose lookup expired")
    assert.equal(sends, 1)
    assert.deepEqual(transcript.admissionRequests, [ADMISSION_KEY])
    assert.deepEqual(transcript.rows, [])
  } finally {
    response.reject(new Error("fixture closes the original view"))
    await running
  }
})

test("opening a regular unsent draft makes no receipt request", async (t) => {
  const transcript = useTranscriptFixture(t)
  const fixture = directSendFixture({
    modelId: "claude:claude-sonnet-5", ownsComposer: true,
    startExternalRun: async () => { throw new Error("a draft must not be sent at open") },
  })
  await fixture.reopen()
  assert.equal(fixture.readDraft()?.body, PROMPT)
  assert.deepEqual(transcript.admissionRequests, [])
})

test("restart does not replay a pre-upgrade Send mirror and does migrate a distinct message with the same text", async (t) => {
  const transcript = useTranscriptFixture(t)
  const legacyPrompt = {
    id: "desktop-user-cq_1", role: "user", title: "You", body: PROMPT,
    modelId: "claude:claude-sonnet-5", createdAt: "2026-08-07T09:00:00.000Z",
  } as const
  const oldMessage = { ...legacyPrompt, id: "legacy-chat-42" }
  transcript.seedOutbox([legacyPrompt, oldMessage])
  transcript.rows.push(CANONICAL_PROMPT)
  await transcript.migrateOutbox(transcript.readOutbox())
  assert.deepEqual(transcript.rows.map((row) => row.id), [CANONICAL_PROMPT.id, oldMessage.id])
  assert.deepEqual(transcript.readOutbox(), [])
})

const CASES = [
  { name: "paused for the reset, a model the Continue-local offer covers", status: "paused_quota", modelId: "claude:claude-sonnet-5" },
  { name: "paused for the reset, a model the Continue-local offer does not cover", status: "paused_quota", modelId: "gemini:gemini-2.5-pro" },
  { name: "stopped for the person's review (ambiguous), Claude", status: "ambiguous", modelId: "claude:claude-sonnet-5" },
] as const

for (const scenario of CASES) {
  test(`an admitted prompt is written only by Send after quota stop (${scenario.name})`, async (t) => {
    const transcript = useTranscriptFixture(t)
    const { send } = directSendFixture({
      modelId: scenario.modelId,
      startExternalRun: async ({ onRunStarted }) => {
        transcript.rows.push(CANONICAL_PROMPT)
        await onRunStarted?.(RUN_ID)
        return {
          ok: false, finalText: "", runId: RUN_ID, projection: { timeline: [], events: [], status: "running", runId: RUN_ID },
          quotaCheckpoint: {
            checkpointId: "cp-1", status: scenario.status, provider: "anthropic-cli", modelId: scenario.modelId, authRoute: "subscription",
            resetAt: new Date(Date.now() + 2 * 3_600_000).toISOString(), rateLimitType: "weekly",
            resumePolicy: scenario.status === "ambiguous" ? "user_review_required" : "redispatch_same_request", physicalAttemptCount: 1,
          },
        } as Awaited<ReturnType<LifecycleInput["startExternalRun"]>>
      },
    })
    await send()
    assert.deepEqual(transcript.rows.filter((row) => row.role === "user"), [CANONICAL_PROMPT])
  })
}
