import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"

import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import test from "node:test"

import React from "react"
import { renderToStaticMarkup } from "react-dom/server"

/**
 * H-L2-11 — contextul „staged” (foldere suplimentare / worktree) al unui New task NU e curatat din starea DURABILA a ciornei dupa primul mesaj trimis: la urmatorul New task (aceeasi sesiune sau dupa restart) reapare
 * ca selectie deja facuta, iar conversatia nou creata nu primeste copie durabila a contextului ei.
 *
 * Lantul real (toate fisierele citite, nimic simulat in afara fetch-ului si a localStorage-ului):
 *  - `handleRunAgentLoop` (agentChatSubmitEntryActions.ts:85-88) re-scrie `executionContext` in ciorna activa la fiecare trimitere;
 *  - `mirrorSubmittedDraftRunToActiveDraft` (agentChatSubmitAdmissionActions.ts:237) si `materializeAgentChatDraftConversationForSubmit` (agentChatDraftConversationMaterialization.ts:133) fac `patchActiveComposerDraft({ body: "" })`:
 *    `patchStudioChatComposerDraft` PASTREAZA `executionContext`, iar `mirrorComposerDraftToDurableStore` (useStudioComposerDraft.ts:60-83) il trimite cu `body: ""`;
 *  - serverul sterge intrarea doar daca `isEmptyStudioUiComposerDraft` (studioUiStateDocument.ts:207-210): corp gol + fara referinte + FARA `executionContext.environment` si FARA foldere suplimentare — deci o ciorna cu context ramane;
 *  - `clearDraftConversationComposerState` (AgentChatContainer.tsx:1659-1665) curata doar localStorage; niciun apel de produs nu sterge intrarea durabila (`saveStudioWorkspaceComposerDraft` are un singur apelant: useStudioComposerDraft.ts:82);
 *  - la urmatorul New task, restaurarea durabila (useAgentChatDraftContinuity.ts:279-291) aplica `durableDraft.executionContext` intr-un compozitor gol (`composerIsUntouched`).
 *
 * Al doilea declansator, aceeasi cauza: butonul „New task” (`CodevalancheStudioConversationSidebar.tsx:898-901`) curata ciorna „draft-new” doar din localStorage si scrie una goala noua tot acolo (handlerul evenimentului
 * `new-chat-requested`, `AgentChatContainer.tsx:840-858`); intrarea durabila cu textul NETRIMIS ramane si restaurarea o pune inapoi (comentariul din `handleStartNewTask`: „A fresh task: the project's unsent draft is not carried into it”).
 *
 * Aparat: `useStudioComposerDraft` REAL (randat pe server ca sa obtin API-ul), `materializeAgentChatDraftConversationForSubmit` REAL cu porturile legate ca in AgentChatContainer.tsx:1631-1665,
 * `flushPendingStudioDurableWrites` REAL (fetch-ul de test capteaza PATCH-urile), iar „serverul” aplica EXACT regula din `writeStudioWorkspaceComposerDraft` (studioUiStateStore.ts:224-228) cu `isEmptyStudioUiComposerDraft` REAL.
 *
 * Comportament corect: dupa trimitere, intrarea durabila a ciornei „draft-new” dispare (ca la un New task fara context). Controale: (1) fara context staged intrarea dispare; (2) contextul unei ciorne netrimise e durabil
 * (functia exista); (3) conversatia noua primeste contextul in localStorage (copierea locala functioneaza).
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/chat/codevalanche-composer-fresh-durable-draft.test.mts
 */

const memory = new Map<string, string>()
const fakeStorage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => { memory.set(key, String(value)) },
  removeItem: (key: string) => { memory.delete(key) },
}
;(globalThis as unknown as { window: unknown }).window = {
  localStorage: fakeStorage,
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
}

type DurableWrite = { url: string; conversationId: string; composerDraft: unknown }
const durableWrites: DurableWrite[] = []
const written = new EventEmitter()
const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: string }) => {
  const target = String(url)
  if (target === "/api/codevalanche/auth/session") {
    return Response.json({ ok: true, session: { tenantId: "tenant_1", userId: "user_1" } })
  }
  if (init?.method === "PATCH" && target.includes("/studio-ui-state")) {
    const payload = JSON.parse(String(init.body)) as { conversationId: string; composerDraft?: unknown; composerRunDraft?: unknown }
    durableWrites.push({ url: target, conversationId: payload.conversationId, composerDraft: Object.hasOwn(payload, "composerRunDraft") ? payload.composerRunDraft : payload.composerDraft })
    written.emit(payload.conversationId)
    return new Response("{}", { status: 200 })
  }
  throw new Error(`unexpected fetch ${init?.method ?? "GET"} ${target}`)
}) as typeof fetch

const { useStudioComposerDraft } = await import("../../app/studio/_components/containers/useStudioComposerDraft.ts")
const { discardAgentChatLostFollowUp, readAgentChatLostFollowUps } = await import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
const { carryAgentChatNewTaskBox } = await import("../../app/studio/_components/containers/useAgentChatNewTaskBox.ts")
const { createAgentChatMaterializingDrafts } = await import("../../app/studio/_components/containers/agentChatMaterializingFollowUp.ts")
const { materializeAgentChatDraftConversationForSubmit } = await import("../../app/studio/_components/containers/agentChatDraftConversationMaterialization.ts")
const { flushPendingStudioDurableWrites } = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
const storage = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")
const continuity = await import("../../app/studio/_components/containers/studioComposerDraftContinuityActions.ts")
const { isEmptyStudioUiComposerDraft, StudioUiComposerDraftSchema } = await import("../../lib/codevalanche/studio/studioUiStateDocument.ts")
const { DRAFT_WORKSPACE_CONVERSATION_ID } = await import("../../lib/codevalanche/workspace/workspaceConversationTypes.ts")
const { refreshCodevalancheSession, resetCodevalancheSessionStoreForTesting } = await import("../../lib/codevalanche/session/codevalancheSessionStore.ts")
await refreshCodevalancheSession()

test.after(() => { resetCodevalancheSessionStoreForTesting(); globalThis.fetch = originalFetch })

const WORKSPACE_ID = "cws_1"
const SUBJECT = { tenantId: "tenant_1", userId: "user_1" }
const WORKSPACE = { id: WORKSPACE_ID, latestCommitSha: null, updatedAt: "2026-10-02T00:00:00.000Z" }
const STAGED = {
  additionalFolderPaths: ["D:\\shared-assets"],
  environment: { kind: "new-worktree" as const, branch: "feature-x", startPoint: "main" },
}

function mountScope(conversationId: string, body = "") {
  let api: ReturnType<typeof useStudioComposerDraft> | null = null
  function Harness() {
    api = useStudioComposerDraft({
      storageSubject: SUBJECT,
      workspaceId: WORKSPACE_ID,
      conversationId,
      selectedWorkspace: WORKSPACE as never,
      workspaceRevisionRef: { current: "" },
      getDraftInputs: () => ({
        body,
        attachments: [],
        attachmentBatchId: "batch_1",
        modelId: "gpt-5",
        reasoningEffort: null,
        mode: "chat",
      }),
    })
    return null
  }
  renderToStaticMarkup(React.createElement(Harness))
  return api!
}

async function flushDrafts(...conversationIds: string[]) {
  const patches = conversationIds.map(id => once(written, id))
  flushPendingStudioDurableWrites()
  await Promise.all(patches)
}

/** What the server file holds after the captured PATCHes: the exact rule of `writeStudioWorkspaceComposerDraft`. */
function replayOnServer(writes: readonly DurableWrite[]) {
  const documents = new Map<string, ReturnType<typeof StudioUiComposerDraftSchema.parse>>()
  for (const write of writes) {
    const parsed = write.composerDraft === null ? null : StudioUiComposerDraftSchema.parse(write.composerDraft)
    if (!parsed || isEmptyStudioUiComposerDraft(parsed)) documents.delete(write.conversationId)
    else documents.set(write.conversationId, parsed)
  }
  return documents
}

async function typeStageAndSend(staged: typeof STAGED | null) {
  memory.clear()
  durableWrites.length = 0
  const scope = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
  if (staged) scope.patchActiveComposerDraft({ executionContext: staged })
  scope.patchActiveComposerDraft({ body: "refactor the parser" })
  await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID)
  const beforeSend = replayOnServer(durableWrites)

  // handleRunAgentLoop (agentChatSubmitEntryActions.ts:85-88)
  const executionContext = scope.composerDraftRef.current?.executionContext
  if (executionContext) scope.patchActiveComposerDraft({ executionContext })
  // mirrorSubmittedDraftRunToActiveDraft (agentChatSubmitAdmissionActions.ts:237)
  scope.patchActiveComposerDraft({ body: "" })
  // materializeDraftConversationForSubmit (AgentChatContainer.tsx:1631-1665)
  const materialized = await materializeAgentChatDraftConversationForSubmit({
    draft: {
      id: "draft_1",
      conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
      body: "refactor the parser",
      modelId: "gpt-5",
      reasoningEffort: null,
      mode: "chat",
      attachments: [],
      attachmentBatchId: "batch_1",
      workspaceRevision: "rev_1",
      ...(staged ? { executionContext: staged } : {}),
    } as never,
    workspaceId: WORKSPACE_ID,
    currentAttachmentBatchId: "batch_1",
    fetchImpl: (async () => new Response(JSON.stringify({ conversation: { id: "cwc_new" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch,
    getActiveRunContext: () => ({
      workspaceId: WORKSPACE_ID,
      conversationId: DRAFT_WORKSPACE_CONVERSATION_ID,
      conversationKey: `${WORKSPACE_ID}:${DRAFT_WORKSPACE_CONVERSATION_ID}`,
      selectedPath: null,
      projectContext: undefined,
    }),
    buildComposerDraftFromCurrentChat: scope.buildComposerDraftFromCurrentChat,
    writeStoredComposerDraftState: (workspaceId, conversationId, draft) =>
      continuity.writeStudioComposerDraftStateDurably(SUBJECT, workspaceId, conversationId, draft),
    dispatchDraftConversationPromptCleared: () => {},
    patchActiveComposerDraft: scope.patchActiveComposerDraft,
    clearDraftConversationComposerState: () => {
      continuity.clearStudioComposerDraftState(SUBJECT, WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID)
    },
    setError: (message) => { throw new Error(`materialization failed: ${message}`) },
  })
  assert.ok(materialized, "conversatia trebuie creata")
  await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID, "cwc_new")
  return {
    beforeSend,
    afterSend: replayOnServer(durableWrites),
    localDraftForNewConversation: storage.readStoredComposerDraftState(SUBJECT, WORKSPACE_ID, "cwc_new", "rev_1"),
    localDraftForNewTask: storage.readStoredComposerDraftState(SUBJECT, WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID, "rev_1"),
  }
}

test("Replayed creation sends the original prompt without touching an existing thread draft", async () => {
  const { createAgentChatSubmittedDraftLifecycleHandlers } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const sourceId = DRAFT_WORKSPACE_CONVERSATION_ID
  const destination = "cwc_retry"
  const prompt = "first request"
  for (const scenario of ["distinct", "same words", "file", "pending", "empty", "deleted", "wrong project", "same draft", "held"]) {
    memory.clear()
    durableWrites.length = 0
    const source = mountScope(sourceId)
    const target = mountScope(destination)
    const draft = { id: "cq_retry", createdAt: new Date().toISOString(), conversationId: sourceId, body: prompt,
      modelId: "gpt-5", reasoningEffort: null, mode: "chat", attachments: [], attachmentBatchId: "batch_1", workspaceRevision: "rev_1" }
    source.patchActiveComposerDraft({ body: prompt })
    target.patchActiveComposerDraft({ body: scenario === "same words" ? prompt : ["file", "empty"].includes(scenario) ? "" : "saved here" })
    if (scenario === "file") target.patchActiveComposerDraft({ attachments: [{
      id: "a1", localId: "local", batchId: "batch_1", fileName: "keep.txt", mimeType: "text/plain", sizeBytes: 2,
      kind: "document", status: "ready", previewText: null, previewUrl: null, error: null,
    }] })
    if (scenario === "pending") target.patchActiveComposerDraft({ pendingAdmissionKey: "cq_other" })
    await flushDrafts(sourceId)
    flushPendingStudioDurableWrites()
    const read = () => storage.readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, destination, "")?.draft
    let saved = read()!
    if (scenario === "file") assert.equal(saved.attachments.length, 1)
    let count = durableWrites.filter(write => write.conversationId === destination).length
    const sourceKey = WORKSPACE_ID + ":" + sourceId
    source.patchActiveComposerDraft({ body: "" })
    const requests: unknown[] = []
    const errors: unknown[] = []
    const created = await materializeAgentChatDraftConversationForSubmit({
      draft: draft as never, workspaceId: WORKSPACE_ID, currentAttachmentBatchId: "batch_1",
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)))
        if (scenario === "held") {
          // The user opened the new thread from the list while the first 201 was in flight.
          target.patchActiveComposerDraft({ body: "edited before the first response" })
          await flushDrafts(destination)
          saved = read()!
          count = durableWrites.filter(write => write.conversationId === destination).length
        }
        const id = scenario === "same draft" ? sourceId : destination
        const workspaceId = scenario === "wrong project" ? "another" : WORKSPACE_ID
        return Response.json({ conversation: { id, workspaceId } }, { status: scenario === "deleted" ? 410 : 201 })
      },
      getActiveRunContext: () => ({ workspaceId: WORKSPACE_ID, conversationId: sourceId, conversationKey: sourceKey,
        selectedPath: null, projectContext: undefined }),
      buildComposerDraftFromCurrentChat: source.buildComposerDraftFromCurrentChat,
      writeStoredComposerDraftState: source.writeMaterializedComposerDraft,
      dispatchDraftConversationPromptCleared() {}, patchActiveComposerDraft: source.patchActiveComposerDraft,
      clearDraftConversationComposerState: () => continuity.clearStudioComposerDraftState(SUBJECT, WORKSPACE_ID, sourceId),
      setError: error => errors.push(error),
    })
    assert.equal(requests.length, 1)
    assert.equal((requests[0] as { idempotencyKey: string }).idempotencyKey, "studio-send:" + draft.id)
    if (["deleted", "wrong project", "same draft"].includes(scenario)) {
      assert.equal(created, null)
      assert.equal(errors.length, 1)
    } else {
      assert.ok(created)
      assert.equal(created.draft.body, prompt)
      assert.equal(created.draft.id, draft.id)
      assert.equal(created.runContext.conversationId, destination)
      if (scenario === "held") {
        flushPendingStudioDurableWrites()
        assert.deepEqual(read(), saved)
        assert.equal(durableWrites.filter(write => write.conversationId === destination).length, count)
        assert.equal(replayOnServer(durableWrites).get(destination)?.body, saved.body)
        continue
      }
      const context = { ...created.runContext, presentationConversationKey: sourceKey }
      const { clearSubmittedComposerDraft } = createAgentChatSubmittedDraftLifecycleHandlers({
        ...source, input: { selectedWorkspace: WORKSPACE, conversationId: sourceId, composerDraftStorageSubject: SUBJECT },
        activeConversationKeyRef: { current: sourceKey }, chatInputRef: { current: null },
        dispatchChatActionForConversation() {}, clearComposerReferencesForConversation() {},
      } as never)
      const ownership = source.captureComposerDraftHydrationState()
      clearSubmittedComposerDraft(created.draft, context, { ...ownership, phase: "before-admission" })
      if (scenario === "empty") assert.equal(read()?.pendingAdmissionKey, draft.id)
      else assert.deepEqual(read(), saved, scenario)
      clearSubmittedComposerDraft(created.draft, context, { ...ownership, phase: "admitted" })
    }
    await flushDrafts(sourceId)
    if (scenario === "empty") {
      assert.equal(read()?.body, "")
      assert.equal(read()?.pendingAdmissionKey, undefined)
    } else {
      assert.deepEqual(read(), saved, scenario)
      assert.equal(durableWrites.filter(write => write.conversationId === destination).length, count, scenario)
      if (saved.body) assert.equal(replayOnServer(durableWrites).get(destination)?.body, saved.body)
    }
  }
})

test("New task keeps the next edit when run confirmation follows input but precedes route binding", async () => {
  const { createAgentChatSubmittedDraftLifecycleHandlers } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const sourceId = DRAFT_WORKSPACE_CONVERSATION_ID
  const conversationId = "cwc_new"
  const context = {
    workspaceId: WORKSPACE_ID, conversationId, conversationKey: WORKSPACE_ID + ":" + conversationId,
    presentationConversationKey: WORKSPACE_ID + ":" + sourceId, projectContext: null, selectedPath: null,
  }
  const sent = { id: "cq_first", createdAt: new Date().toISOString(), body: "STREAM8K-1X1", attachments: [] }
  async function checkRestart(owner: string, empty: string) {
    const { fetchStudioWorkspaceComposerDraft, resetStudioComposerDraftWritesForTests } =
      await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")
    memory.clear()
    resetStudioComposerDraftWritesForTests()
    const disk = Object.fromEntries(replayOnServer(durableWrites))
    const previous = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if ((init?.method ?? "GET") === "GET" && String(url).includes("/studio-ui-state?conversationId=")) {
        return Response.json({ ok: true, composerDrafts: disk })
      }
      return previous(url, init)
    }
    try {
      const restore = (id: string) => fetchStudioWorkspaceComposerDraft({ workspaceId: WORKSPACE_ID, conversationId: id })
      assert.equal((await restore(owner))?.body, "NEXT-1X1")
      assert.equal(await restore(empty), null)
    } finally {
      globalThis.fetch = previous
    }
  }
  for (const scenario of ["confirmed", "restart before", "failed", "other admission", "rewritten", "cleared",
    "other thread", "reference", "attachment", "other draft", "other time", "queued"]) {
    memory.clear()
    durableWrites.length = 0
    const source = mountScope(sourceId)
    source.patchActiveComposerDraft({ body: sent.body })
    source.patchActiveComposerDraft({ body: "" })
    const initial = source.composerDraftRef.current!
    const read = (id: string) => storage.readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, id, "")?.draft
    const write = (draft: typeof initial) => storage.writeStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, conversationId, draft)
    write(initial)
    source.patchStoredComposerDraft(conversationId, { body: "" })
    const activeConversationKeyRef = { current: context.presentationConversationKey }
    const { clearSubmittedComposerDraft } = createAgentChatSubmittedDraftLifecycleHandlers({
      ...source, input: { selectedWorkspace: WORKSPACE, conversationId: sourceId, composerDraftStorageSubject: SUBJECT },
      activeConversationKeyRef, dispatchChatActionForConversation() {}, clearComposerReferencesForConversation() {},
      chatInputRef: { current: null },
    } as never)
    const ownership = source.captureComposerDraftHydrationState()
    clearSubmittedComposerDraft(sent as never, context, { ...ownership, phase: "before-admission" })
    const checkpoint = read(conversationId)!
    assert.equal(checkpoint.pendingAdmissionReceipt, true)
    assert.equal(checkpoint.body, sent.body)
    source.patchActiveComposerDraft({ body: "NEXT-1X1", pendingAdmissionKey: undefined })
    const edit = source.composerDraftRef.current!
    await flushDrafts(sourceId, conversationId)
    const before = replayOnServer(durableWrites)
    assert.equal(before.get(sourceId)?.body, edit.body, scenario)
    assert.equal(before.has(conversationId), false)
    assert.equal(ownership.isContentCurrent(), false)
    if (scenario === "restart before") {
      await checkRestart(sourceId, conversationId)
      continue
    }
    if (scenario === "other admission") write({ ...checkpoint, pendingAdmissionKey: "cq_other" })
    if (scenario === "rewritten") write({ ...checkpoint, contentIntent: crypto.randomUUID() })
    if (scenario === "cleared") write({ ...checkpoint, body: "", contentIntent: crypto.randomUUID(), pendingAdmissionKey: undefined, pendingAdmissionReceipt: undefined })
    if (scenario === "other thread") activeConversationKeyRef.current = "elsewhere"
    if (scenario === "reference") write({ ...checkpoint, references: ["other.ts"] })
    if (scenario === "other draft") write({ ...checkpoint, id: "ccd_other" })
    if (scenario === "other time") write({ ...checkpoint, pendingAdmissionCreatedAt: "2025-01-01T00:00:00.000Z" })
    if (scenario === "attachment") write({ ...checkpoint, attachments: [{
      id: "a1", localId: "file", fileName: "notes.txt", mimeType: "text/plain", batchId: "batch_1",
      kind: "document", sizeBytes: 8, previewUrl: null, previewText: null, status: "ready", error: null,
    }] })
    const savedEdit = read(sourceId)
    const pending = read(conversationId)!
    if (scenario === "attachment") assert.equal(pending.attachments.length, 1)
    clearSubmittedComposerDraft(sent as never, context, {
      ...ownership, phase: scenario === "failed" ? undefined : "admitted", originatesFromQueueDrain: scenario === "queued",
    })
    assert.deepEqual(read(sourceId), savedEdit)
    if (scenario !== "confirmed") {
      assert.deepEqual(read(conversationId), pending, scenario)
      if (scenario === "cleared") {
        const target = mountScope(conversationId)
        target.composerDraftRef.current = checkpoint
        target.captureComposerDraftSubmissionState()
        target.composerDraftRef.current = pending
        target.takeMaterializedDraftEdit({ id: edit.id, body: edit.body, contentIntent: edit.contentIntent! })
        assert.deepEqual(read(conversationId), pending)
        // It stays in New task, for the next New task to show.
        const { id: leftId, leftBehind, ...left } = read(sourceId)!
        const { id: noted, ...saved } = savedEdit!
        assert.equal(leftBehind, true)
        assert.notEqual(leftId, noted)
        assert.deepEqual({ ...left, contentIntent: null, updatedAt: null }, { ...saved, contentIntent: null, updatedAt: null })
      }
      continue
    }
    const target = mountScope(conversationId)
    target.composerDraftRef.current = read(conversationId)!
    assert.equal(target.composerDraftRef.current.body, "")
    assert.equal(target.composerDraftRef.current.pendingAdmissionKey, undefined)
    target.captureComposerDraftSubmissionState()
    target.takeMaterializedDraftEdit({ id: edit.id, body: edit.body, contentIntent: edit.contentIntent! })
    assert.equal(read(conversationId)?.body, edit.body)
    assert.equal(read(sourceId)?.body, "")
    await flushDrafts(sourceId, conversationId)
    await checkRestart(conversationId, sourceId)
  }
})

test("only the acknowledged New task can hand its unsent edit to the exact next owner, once", () => {
  const source = "w:draft-new"
  const target = { workspaceId: "w", conversationId: "new", conversationKey: "w:new" }
  const edit = { id: "composer", body: "next", contentIntent: "edit" }
  for (const scenario of ["accepted", "retired", "refused", "reopened", "other project", "new draft", "unconfirmed", "cleared"]) {
    const ledger = createAgentChatMaterializingDrafts()
    const handle = ledger.open(source, {
      draftId: edit.id, acknowledged: () => scenario !== "unconfirmed", isRetired: () => scenario === "retired",
      releasePresentation() {}, release() {},
    })
    ledger.noteEdit(source, edit)
    if (scenario === "cleared") ledger.noteEdit(source, { ...edit, body: "" })
    if (scenario === "new draft") ledger.noteEdit(source, { ...edit, id: "different" })
    handle.settle(scenario === "refused" ? null : target)
    assert.equal(ledger.observeCommittedConversation(source), undefined)
    if (scenario === "reopened") ledger.open(source).settle(target)
    if (scenario === "other project") assert.equal(ledger.observeCommittedConversation("other:new"), undefined)
    assert.deepEqual(ledger.observeCommittedConversation(target.conversationKey), scenario === "accepted" ? edit : undefined, scenario)
    assert.equal(ledger.observeCommittedConversation(target.conversationKey), undefined)
  }
})

test("a materialized editor takes only the still-current unsent text and preserves competing writes", async () => {
  for (const scenario of ["accepted", "sent", "same words typed again", "occupied", "replaced"]) {
    memory.clear()
    durableWrites.length = 0
    const source = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
    const target = mountScope("cwc_new")
    source.patchActiveComposerDraft({ body: "" })
    const initial = source.composerDraftRef.current!
    target.composerDraftRef.current = initial
    target.patchActiveComposerDraft({ body: "" })
    source.patchActiveComposerDraft({ body: "next words" })
    const edit = source.composerDraftRef.current!
    assert.ok(edit.contentIntent)
    if (scenario === "sent") source.patchActiveComposerDraft({ body: "" })
    if (scenario === "same words typed again") source.patchActiveComposerDraft({ body: edit.body })
    if (scenario === "occupied") target.patchActiveComposerDraft({ body: "other words" })
    if (scenario === "replaced") storage.writeStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, "cwc_new", { ...initial, id: "other" })
    target.takeMaterializedDraftEdit({ id: edit.id, contentIntent: edit.contentIntent, body: edit.body })
    const read = (id: string) => storage.readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, id, "")?.draft
    assert.equal(read("cwc_new")?.body, scenario === "accepted" ? edit.body : scenario === "occupied" ? "other words" : "", scenario)
    assert.equal(read(DRAFT_WORKSPACE_CONVERSATION_ID)?.body, ["accepted", "sent"].includes(scenario) ? "" : edit.body, scenario)
    await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID, "cwc_new")
    if (scenario === "accepted") {
      const saved = replayOnServer(durableWrites)
      assert.equal(saved.get("cwc_new")?.body, edit.body)
      assert.equal(saved.has(DRAFT_WORKSPACE_CONVERSATION_ID), false)
    }
  }
})

test("the list of files taken out goes with the files to the new conversation", () => {
  memory.clear()
  const source = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
  const target = mountScope("cwc_new")
  source.patchActiveComposerDraft({ body: "" })
  target.composerDraftRef.current = source.composerDraftRef.current!
  target.patchActiveComposerDraft({ body: "" })
  const file = { id: "a2", localId: "f2", fileName: "notes.txt", mimeType: "text/plain", batchId: "batch_1", kind: "document" as const,
    sizeBytes: 8, previewUrl: null, previewText: null, status: "ready" as const, error: null }
  source.patchActiveComposerDraft({ body: "next words", attachments: [file], attachmentBatchId: "batch_1", removedAttachments: { batchId: "batch_1", ids: ["a1"] } })
  const edit = source.composerDraftRef.current!
  assert.equal(target.takeMaterializedDraftEdit({ id: edit.id, contentIntent: edit.contentIntent!, body: edit.body }, [file]), "moved")
  const moved = storage.readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, "cwc_new", "")?.draft
  assert.equal(moved?.attachmentBatchId, "batch_1")
  assert.deepEqual(moved?.removedAttachments, { batchId: "batch_1", ids: ["a1"] })
})

test("control: fara context staged, dupa trimitere nu ramane nicio intrare durabila pentru New task", async () => {
  const result = await typeStageAndSend(null)
  assert.deepEqual([...result.afterSend.keys()], [], "intrarea durabila a ciornei trebuie stearsa dupa trimitere")
})

test("control: contextul staged al unei ciorne netrimise este durabil (supravietuieste restartului)", async () => {
  const result = await typeStageAndSend(STAGED)
  assert.deepEqual(result.beforeSend.get(DRAFT_WORKSPACE_CONVERSATION_ID)?.executionContext, STAGED)
})

test("control: conversatia creata primeste contextul in localStorage; ciorna New task e curatata local", async () => {
  const result = await typeStageAndSend(STAGED)
  assert.deepEqual(result.localDraftForNewConversation?.executionContext, STAGED)
  assert.equal(result.localDraftForNewTask, null)
})

async function typeThenPressNewTask(body: string) {
  memory.clear()
  durableWrites.length = 0
  const scope = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
  scope.patchActiveComposerDraft({ body })
  await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID)
  const beforeNewTask = replayOnServer(durableWrites)
  // „New task” (CodevalancheStudioConversationSidebar.tsx:898-901): `clearStoredComposerDraftState` + evenimentul `new-chat-requested`, al carui handler
  // (AgentChatContainer.tsx:840-858) scrie o ciorna goala NOUA — ambele doar in localStorage, nimic catre starea durabila.
  continuity.clearStudioComposerDraftState(SUBJECT, WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID)
  storage.writeStoredComposerDraftState(SUBJECT, WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID, storage.buildStudioChatComposerDraft({
    body: "", attachments: [], attachmentBatchId: "batch_2", workspaceRevision: "rev_1", modelId: "gpt-5", reasoningEffort: null, mode: "chat",
  }))
  await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID)
  return { beforeNewTask, afterNewTask: replayOnServer(durableWrites) }
}

test("control: textul netrimis al ciornei New task este durabil inainte de „New task” (functia exista si e voita)", async () => {
  const result = await typeThenPressNewTask("intrebare neterminata despre migrarea bazei de date")
  assert.equal(result.beforeNewTask.get(DRAFT_WORKSPACE_CONVERSATION_ID)?.body, "intrebare neterminata despre migrarea bazei de date")
})

test("„New task” (start proaspat explicit) nu lasa textul netrimis vechi in intrarea DURABILA a ciornei", async () => {
  const result = await typeThenPressNewTask("intrebare neterminata despre migrarea bazei de date")
  const stale = result.afterNewTask.get(DRAFT_WORKSPACE_CONVERSATION_ID)
  assert.equal(
    stale,
    undefined,
    `dupa „New task” intrarea durabila „${DRAFT_WORKSPACE_CONVERSATION_ID}” are inca body=${JSON.stringify(stale?.body)}: restaurarea durabila (useAgentChatDraftContinuity.ts:279-291) il pune inapoi intr-un compozitor gol, desi `
      + "handleStartNewTask spune ca „the project's unsent draft is not carried into” un task proaspat",
  )
})

test("dupa primul mesaj dintr-un New task cu context staged, intrarea DURABILA a ciornei nu mai poarta contextul", async () => {
  const result = await typeStageAndSend(STAGED)
  const stale = result.afterSend.get(DRAFT_WORKSPACE_CONVERSATION_ID)
  assert.equal(
    stale,
    undefined,
    `intrarea durabila „${DRAFT_WORKSPACE_CONVERSATION_ID}” a ramas dupa trimitere cu body=${JSON.stringify(stale?.body)} si executionContext=${JSON.stringify(stale?.executionContext)}: `
      + "urmatorul New task (aceeasi sesiune sau dupa restart) o restaureaza (useAgentChatDraftContinuity.ts:279-291)",
  )
})

test("materialized conversation keeps its staged context in the durable draft", async () => {
  const result = await typeStageAndSend(STAGED)
  assert.deepEqual(result.afterSend.get("cwc_new")?.executionContext, STAGED)
})

// ---- REV-R09 probe: a NON-content write on the draft-new scope after the send (a workspace-revision observation,
// AgentChatContainer.tsx:1727-1744 applyWorkspaceRevisionBaseline -> patchActiveComposerDraft({ workspaceRevision })) while the
// route has not moved yet. composerDraftRef still holds the staged executionContext (spec step 3 not applied).
test("REV-R09 probe: a later non-content write on the draft-new scope does not resurrect the staged context", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  memory.clear()
  durableWrites.length = 0
  const scope = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
  scope.patchActiveComposerDraft({ executionContext: STAGED })
  scope.patchActiveComposerDraft({ body: "refactor the parser" })
  await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID)
  scope.patchActiveComposerDraft({ executionContext: STAGED })
  scope.patchActiveComposerDraft({ body: "" })
  const materialized = await materializeAgentChatDraftConversationForSubmit({
    draft: { id: "draft_1", conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, body: "refactor the parser", modelId: "gpt-5", reasoningEffort: null, mode: "chat", attachments: [], attachmentBatchId: "batch_1", workspaceRevision: "rev_1", executionContext: STAGED } as never,
    workspaceId: WORKSPACE_ID,
    currentAttachmentBatchId: "batch_1",
    fetchImpl: (async () => new Response(JSON.stringify({ conversation: { id: "cwc_new" } }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
    getActiveRunContext: () => ({ workspaceId: WORKSPACE_ID, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, conversationKey: `${WORKSPACE_ID}:${DRAFT_WORKSPACE_CONVERSATION_ID}`, selectedPath: null, projectContext: undefined }),
    buildComposerDraftFromCurrentChat: scope.buildComposerDraftFromCurrentChat,
    writeStoredComposerDraftState: (workspaceId, conversationId, draft) => continuity.writeStudioComposerDraftStateDurably(SUBJECT, workspaceId, conversationId, draft),
    dispatchDraftConversationPromptCleared: () => {},
    patchActiveComposerDraft: scope.patchActiveComposerDraft,
    clearDraftConversationComposerState: () => { continuity.clearStudioComposerDraftState(SUBJECT, WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID) },
    setError: (message) => { throw new Error(`materialization failed: ${message}`) },
  })
  assert.ok(materialized)
  await flushDrafts(DRAFT_WORKSPACE_CONVERSATION_ID, "cwc_new")
  const afterSend = replayOnServer(durableWrites).get(DRAFT_WORKSPACE_CONVERSATION_ID)
  scope.patchActiveComposerDraft({ workspaceRevision: "rev_2" })
  flushPendingStudioDurableWrites()
  t.mock.timers.runAll()
  const afterRevision = replayOnServer(durableWrites).get(DRAFT_WORKSPACE_CONVERSATION_ID)
  assert.equal(afterSend, undefined, "control: right after the send the entry is gone (Sol's fix)")
  assert.equal(afterRevision, undefined, `a revision observation re-created the durable New task entry: ${JSON.stringify(afterRevision)}`)
})

/** New task's own bubbles, taken away for the next case. */
function takeApart() {
  const items = readAgentChatLostFollowUps(WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID)
  for (const item of items) discardAgentChatLostFollowUp(item.id)
  return items
}

test("a message given back to New task takes an empty box, and stands as its own bubble beside other words", async t => {
  const { openAgentChatReturnedMessages } = await import("../../app/studio/_components/containers/agentChatReturnedMessages.ts")
  const { buildAgentChatNewTaskBoxKey, createAgentChatSubmittedDraftLifecycleHandlers } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const conversationKey = WORKSPACE_ID + ":" + DRAFT_WORKSPACE_CONVERSATION_ID
  const folder = (name: string) => ({ additionalFolderPaths: ["C:/work/" + name], environment: null })
  for (const scenario of ["empty box", "words", "own folder"]) {
    memory.clear()
    const source = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
    source.patchActiveComposerDraft({ body: scenario === "empty box" ? "" : "typed since",
      ...(scenario === "own folder" ? { executionContext: folder("own") } : {}) })
    const selected: unknown[] = []
    const { returnDetachedDraftToNewTask, showReturnedDraftsInNewTask } = createAgentChatSubmittedDraftLifecycleHandlers({
      ...source, input: { selectedWorkspace: WORKSPACE, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, composerDraftStorageSubject: SUBJECT },
      activeConversationKeyRef: { current: conversationKey }, chatInputRef: { current: null },
      getConversationChatState: () => ({ agentPrompt: "", pendingChatAttachments: [], composerReferences: [], attachmentBatchId: "batch_1" }),
      dispatchChatActionForConversation() {}, dispatch: (action: { modelId?: string }) => { selected.push(action.modelId) },
      setSelectedChatModelReasoning() {}, hasSendLeavingNewTask: () => false,
    } as never)
    t.after(openAgentChatReturnedMessages(buildAgentChatNewTaskBoxKey(SUBJECT, WORKSPACE_ID), () => showReturnedDraftsInNewTask()))
    returnDetachedDraftToNewTask({ id: "cq_back", createdAt: new Date().toISOString(), conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, body: "given back",
      modelId: "gpt-5", reasoningEffort: null, mode: "chat", attachments: [], attachmentBatchId: "batch_1", workspaceRevision: "rev_1",
      executionContext: folder("sent") } as never)
    showReturnedDraftsInNewTask()
    showReturnedDraftsInNewTask()
    const box = source.composerDraftRef.current!
    assert.equal(box.body, scenario === "empty box" ? "given back" : "typed since", scenario)
    assert.deepEqual(box.executionContext, scenario === "words" ? undefined : folder(scenario === "own folder" ? "own" : "sent"), scenario)
    const apart = takeApart()
    assert.deepEqual(apart.map(item => [item.words, item.send.executionContext]), scenario === "empty box" ? [] : [["given back", folder("sent")]], scenario)
    assert.deepEqual(selected, scenario === "empty box" ? ["gpt-5"] : [], scenario)
  }
})

test("returned messages keep equal words, never share a box, and are saved while the box is away", async t => {
  const { openAgentChatReturnedMessages } = await import("../../app/studio/_components/containers/agentChatReturnedMessages.ts")
  const { buildAgentChatNewTaskBoxKey, createAgentChatSubmittedDraftLifecycleHandlers } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  const conversationKey = WORKSPACE_ID + ":" + DRAFT_WORKSPACE_CONVERSATION_ID
  const file = (batchId: string) => ({ id: "id_" + batchId, localId: "file_" + batchId, batchId, fileName: batchId + ".txt", mimeType: "text/plain", sizeBytes: 2, kind: "text", previewUrl: null, status: "ready", error: null })
  const draft = (id: string, body: string, batchId?: string) => ({ id, createdAt: new Date().toISOString(), conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, body,
    modelId: "gpt-5", reasoningEffort: null, mode: "chat", attachments: batchId ? [file(batchId)] : [], attachmentBatchId: batchId ?? "batch_box", workspaceRevision: "rev_1" }) as never
  const open = (conversationId: string, leaving = { current: false }) => {
    const source = mountScope(conversationId)
    const { returnDetachedDraftToNewTask, showReturnedDraftsInNewTask } = createAgentChatSubmittedDraftLifecycleHandlers({
      ...source, input: { selectedWorkspace: WORKSPACE, conversationId, composerDraftStorageSubject: SUBJECT },
      activeConversationKeyRef: { current: WORKSPACE_ID + ":" + conversationId }, chatInputRef: { current: null },
      getConversationChatState: () => ({ agentPrompt: "", pendingChatAttachments: [], composerReferences: [], attachmentBatchId: "batch_box" }),
      dispatchChatActionForConversation() {}, dispatch() {}, setSelectedChatModelReasoning() {}, hasSendLeavingNewTask: (key: string) => key === conversationKey && leaving.current,
    } as never)
    t.after(openAgentChatReturnedMessages(buildAgentChatNewTaskBoxKey(SUBJECT, WORKSPACE_ID), () => showReturnedDraftsInNewTask()))
    return { source, leaving, back: returnDetachedDraftToNewTask, show: showReturnedDraftsInNewTask }
  }
  memory.clear()
  const equal = open(DRAFT_WORKSPACE_CONVERSATION_ID)
  equal.source.patchActiveComposerDraft({ body: "" })
  equal.back(draft("cq_1", "continue")); equal.back(draft("cq_2", "continue")); equal.show()
  assert.equal(equal.source.composerDraftRef.current!.body, "continue")
  assert.deepEqual(takeApart().map(item => item.words), ["continue"], "equal words are still two messages, and never one text")

  memory.clear()
  const files = open(DRAFT_WORKSPACE_CONVERSATION_ID)
  files.source.patchActiveComposerDraft({ body: "newer", attachments: [file("batch_new")] as never, attachmentBatchId: "batch_new" })
  files.back(draft("cq_3", "older", "batch_old")); files.show()
  assert.equal(files.source.composerDraftRef.current!.body, "newer")
  assert.equal(files.source.composerDraftRef.current!.attachmentBatchId, "batch_new", "a box takes the files of one message")
  files.source.patchActiveComposerDraft({ body: "", attachments: [], attachmentBatchId: "batch_next" })
  files.show()
  assert.deepEqual(takeApart().map(item => [item.words, item.send.attachments?.map(sent => sent.batchId)]), [["older", ["batch_old"]]], "once, with its own file")
  assert.equal(files.source.composerDraftRef.current!.body, "")

  memory.clear()
  mountScope(DRAFT_WORKSPACE_CONVERSATION_ID).patchActiveComposerDraft({ body: "", modelId: "gpt-5" })
  const away = open("conversation-elsewhere", { current: true })
  const stored = () => [...memory.values()].join("").split("waits here").length - 1
  away.back(draft("cq_4", "waits here", "batch_kept")); away.show()
  assert.equal(stored(), 0, "the next message is still leaving the box")
  away.leaving.current = false
  away.show(); away.show()
  assert.equal(stored(), 1, "closing the app now loses nothing")
  away.back(draft("cq_5", "  starts with a space")); away.show()
  const again = open(DRAFT_WORKSPACE_CONVERSATION_ID)
  again.show()
  assert.equal(again.source.composerDraftRef.current!.body, "waits here", "the saved copy and the waiting one are the same message")
  assert.deepEqual(takeApart().map(item => item.words), ["  starts with a space"])
  assert.equal(again.source.composerDraftRef.current!.attachments.length, 1)

  memory.clear()
  mountScope(DRAFT_WORKSPACE_CONVERSATION_ID).patchActiveComposerDraft({ body: "", attachments: [file("batch_leaving")] as never, attachmentBatchId: "batch_leaving" })
  const beside = open("conversation-elsewhere")
  beside.back(draft("cq_6", "waits here"))
  assert.equal(stored(), 0, "never beside the file of a message that is being sent")
  beside.back(draft("cq_7", "with its own file", "batch_leaving"))
  assert.match([...memory.values()].join(""), /with its own file/, "its own file is no reason to wait")
})

test("words typed in New task beside a message sent again follow it into the conversation it became", async () => {
  const { readStoredComposerRunDraftState } = await import("../../app/studio/_components/containers/studioComposerDraftStorage.ts")
  memory.clear()
  const read = (id: string) => {
    const stored = readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, id, "")
    return stored?.kind === "resolved" ? stored.draft.body : null
  }
  const carry = (toConversationId: string) => {
    const composer = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
    composer.patchActiveComposerDraft({ body: "text B " })
    const shown: unknown[] = []
    carryAgentChatNewTaskBox({ ...composer, chatInputRef: { current: null }, dispatchChatActionForConversation: (key, action) => { if (action.type === "chat/setPrompt") shown.push([key, action.prompt]) } },
      { workspaceId: WORKSPACE_ID, toConversationId })
    return shown
  }
  assert.deepEqual(carry("cwc_idem_b"), [[`${WORKSPACE_ID}:${DRAFT_WORKSPACE_CONVERSATION_ID}`, ""]])
  assert.equal(read("cwc_idem_b"), "text B ")
  assert.equal(read(DRAFT_WORKSPACE_CONVERSATION_ID), "", "once, not in both boxes")

  mountScope("cwc_idem_own").patchActiveComposerDraft({ body: "its own words" })
  assert.deepEqual(carry("cwc_idem_own"), [])
  assert.equal(read("cwc_idem_own"), "its own words")
  assert.equal(read(DRAFT_WORKSPACE_CONVERSATION_ID), "text B ", "words the conversation cannot take stay where they were typed")
})

test("a run started from New task with a file ends: New task gets nothing back, and the conversation on screen lets the file go", async () => {
  const { createAgentChatSubmittedDraftLifecycleHandlers } = await import("../../app/studio/_components/containers/agentChatSubmittedDraftLifecycleOwner.ts")
  memory.clear()
  const conversationId = "cwc_file", conversationKey = WORKSPACE_ID + ":" + conversationId
  const file = (id: string) => ({ id, localId: "local_" + id, batchId: "batch_sent", fileName: id + ".txt", mimeType: "text/plain", sizeBytes: 2,
    kind: "document", status: id === "arriving" ? "uploading" : "ready", previewText: null, previewUrl: null, error: null })
  const read = (id: string) => storage.readStoredComposerRunDraftState(SUBJECT, WORKSPACE_ID, id, "")?.draft
  // The render that sent it: New task's draft is gone, its own copy of the words is not.
  const source = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID, "sent words")
  const shown = mountScope(conversationId)
  const files = [file("sent"), file("arriving")]
  shown.patchActiveComposerDraft({ body: "typed since", attachments: files as never, attachmentBatchId: "batch_sent" })
  const { clearSubmittedLocalChatAttachments } = createAgentChatSubmittedDraftLifecycleHandlers({
    ...source, composerDraftRef: shown.composerDraftRef,
    input: { selectedWorkspace: WORKSPACE, conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, composerDraftStorageSubject: SUBJECT },
    activeConversationKeyRef: { current: conversationKey }, chatInputRef: { current: null }, dispatchChatActionForConversation() {},
    getConversationChatState: () => ({ pendingChatAttachments: files, attachmentBatchId: "batch_sent" }),
  } as never)
  clearSubmittedLocalChatAttachments({ id: "cq_file", body: "sent words", attachments: [file("sent")], attachmentBatchId: "batch_sent" } as never,
    { workspaceId: WORKSPACE_ID, conversationId, conversationKey, projectContext: null, selectedPath: null } as never)
  assert.equal(read(DRAFT_WORKSPACE_CONVERSATION_ID), undefined)
  // Only finished files are saved. The one still arriving stays in the box, in the batch its upload answers to.
  assert.deepEqual([read(conversationId)!.body, read(conversationId)!.attachments], ["typed since", []])
  const box = shown.composerDraftRef.current!
  assert.deepEqual([box.body, box.attachments.map(each => each.id), box.attachmentBatchId], ["typed since", ["arriving"], "batch_sent"])
})

test("words left in New task are kept by its next opening and moved, not copied, to another project", async () => {
  const { clearStudioComposerDraftState } = await import("../../app/studio/_components/containers/studioComposerDraftContinuityActions.ts")
  const { carryCodevalancheStudioNewTaskDraft } = await import("../../app/studio/_components/codevalancheStudioNewTaskDraftCarry.ts")
  const other = "ws_other"
  const read = (workspaceId: string) => storage.readStoredComposerRunDraftState(SUBJECT, workspaceId, DRAFT_WORKSPACE_CONVERSATION_ID, "")?.draft
  memory.clear()
  const box = mountScope(DRAFT_WORKSPACE_CONVERSATION_ID)
  box.patchActiveComposerDraft({ body: "second" })
  box.replaceNewTaskComposerDraft({ ...box.composerDraftRef.current!, leftBehind: true })
  clearStudioComposerDraftState(SUBJECT, WORKSPACE_ID, DRAFT_WORKSPACE_CONVERSATION_ID)
  assert.equal(read(WORKSPACE_ID)?.body, "second")
  assert.equal(carryCodevalancheStudioNewTaskDraft({ subject: SUBJECT, sourceWorkspaceId: WORKSPACE_ID, targetWorkspaceId: other,
    conversationId: DRAFT_WORKSPACE_CONVERSATION_ID, body: "second", references: [], pendingAttachmentCount: 0 }), "carried")
  assert.equal(read(other)?.body, "second")
  assert.equal(read(WORKSPACE_ID), undefined)
})
