/**
 * The composer models where they are consumed: durable drafts, the follow-up
 * queue badge, quote re-validation and the paste decision.
 *
 * Each test names the wiring it defends, not the model function - the models
 * already have their own tests, and a model with no consumer is what this lane
 * exists to fix.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  buildStudioChatComposerDraft,
  normalizeStoredComposerDraft,
  normalizeStoredComposerReferenceSpellings,
  normalizeStoredQueuedPrompts,
  serializeComposerDraftForStorage,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import * as draftStorage from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"
import type { StudioChatPendingAttachment } from "../../app/studio/_state/studioReducer.ts"
import {
  formatStudioComposerReference,
  parseStudioComposerReference,
  readStudioComposerReferenceSpellings,
  resolveStudioComposerReferences,
} from "../../app/studio/_components/codevalancheStudioComposerReferenceModel.ts"
import {
  buildStudioComposerQuoteReference,
  resolveStudioComposerQuoteSelectionOffsets,
  revalidateStudioComposerQuoteReferences,
} from "../../app/studio/_components/codevalancheStudioComposerQuoteModel.ts"
import { describeStudioComposerFollowUpQueue } from "../../app/studio/_components/codevalancheStudioComposerFollowUpQueueModel.ts"
import { STUDIO_CHAT_QUEUED_PROMPT_LIMIT } from "../../app/studio/_components/containers/agentChatQueuedPromptOperations.ts"
import {
  buildStudioComposerPasteHandle,
  decideStudioComposerPaste,
} from "../../app/studio/_components/codevalancheStudioComposerPasteModel.ts"
import { buildStudioLargePasteFileIdentity } from "../../app/studio/_components/smartLargePaste.ts"
import { createInitialStudioState, type StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import { resolveStudioConversationChatAction } from "../../app/studio/_components/containers/useStudioConversationChatStates.ts"
import {
  buildAgentChatDraftConversationComposerResetActions,
  buildAgentChatDraftConversationKey,
} from "../../app/studio/_components/containers/agentChatDraftConversationMaterialization.ts"
import { readFileSync } from "node:fs"
import { STUDIO_SMART_LARGE_PASTE_MIN_CHARS } from "../../app/studio/_components/smartLargePaste.ts"

const FILE_SPELLING = formatStudioComposerReference({
  kind: "file",
  path: "app/studio/_components/CodevalancheStudioChatPanel.tsx",
  lines: { start: 650, end: 691 },
})
const QUOTE_SPELLING = formatStudioComposerReference({
  kind: "quote",
  messageId: "msg_7",
  range: { start: 0, end: 11 },
  text: "hello world",
  truncated: false,
})

// ------------------------------------------------------------ durable drafts

test("a durable draft round-trips reference SPELLINGS through storage", () => {
  const draft = buildStudioChatComposerDraft({
    body: "Look at this",
    attachments: [],
    attachmentBatchId: "cab_1",
    workspaceRevision: "rev-1",
    modelId: "codex:gpt-5.5",
    reasoningEffort: null,
    mode: "chat",
    references: [FILE_SPELLING, QUOTE_SPELLING],
  })
  const stored = JSON.parse(JSON.stringify(serializeComposerDraftForStorage(draft)))
  const restored = normalizeStoredComposerDraft(stored, "rev-1")

  assert.ok(restored)
  assert.deepEqual(restored.references, [FILE_SPELLING, QUOTE_SPELLING])
  // The spellings are still readable after the trip - that is what round
  // tripping buys, and what the submit path depends on.
  const resolved = resolveStudioComposerReferences(readStudioComposerReferenceSpellings(restored))
  assert.equal(resolved.ok, true)
  if (!resolved.ok) return
  assert.deepEqual(resolved.references.map((reference) => reference.kind), ["file", "quote"])
})

test("MIGRATION: a draft written before references existed still loads", () => {
  const legacy = {
    id: "ccd_legacy",
    body: "Older draft",
    createdAt: "2026-08-01T10:00:00.000Z",
    updatedAt: "2026-08-01T10:00:00.000Z",
    workspaceRevision: "rev-1",
    attachments: [],
    attachmentBatchId: "cab_legacy",
    modelId: "codex:gpt-5.5",
    reasoningEffort: null,
    mode: "chat",
  }
  const restored = normalizeStoredComposerDraft(legacy, "rev-1")

  assert.ok(restored)
  assert.equal(restored.body, "Older draft")
  assert.equal(restored.references, undefined)
  assert.deepEqual(readStudioComposerReferenceSpellings(restored), [])
})

test("MIGRATION: an undecodable references field refuses the whole draft", () => {
  const corrupt = {
    id: "ccd_corrupt",
    body: "Draft with broken references",
    createdAt: "2026-08-01T10:00:00.000Z",
    updatedAt: "2026-08-01T10:00:00.000Z",
    workspaceRevision: "rev-1",
    attachments: [],
    attachmentBatchId: "cab_corrupt",
    modelId: "codex:gpt-5.5",
    reasoningEffort: null,
    mode: "chat",
    references: [{ path: "not-a-spelling" }],
  }
  assert.equal(normalizeStoredComposerDraft(corrupt, "rev-1"), null)
  assert.equal(normalizeStoredComposerReferenceSpellings("nope").ok, false)
  assert.deepEqual(normalizeStoredComposerReferenceSpellings(undefined), { ok: true, references: [] })
})

test("a spelling this build cannot parse survives storage instead of being dropped", () => {
  // Dropping it would silently remove context the user attached; keeping it
  // means the submit path refuses, visibly, with the spelling in hand.
  const stored = {
    id: "ccd_future",
    body: "From a newer build",
    createdAt: "2026-08-01T10:00:00.000Z",
    updatedAt: "2026-08-01T10:00:00.000Z",
    workspaceRevision: "rev-1",
    attachments: [],
    attachmentBatchId: "cab_future",
    modelId: "codex:gpt-5.5",
    reasoningEffort: null,
    mode: "chat",
    references: ["symbol://Foo?kind=class"],
  }
  const restored = normalizeStoredComposerDraft(stored, "rev-1")
  assert.ok(restored)
  assert.deepEqual(restored.references, ["symbol://Foo?kind=class"])
  assert.equal(parseStudioComposerReference("symbol://Foo?kind=class").ok, false)
  assert.equal(resolveStudioComposerReferences(restored.references).ok, false)
})

test("queued prompts carry their reference spellings through storage too", () => {
  const restored = normalizeStoredQueuedPrompts([
    {
      id: "cq_1",
      body: "Follow-up",
      createdAt: "2026-08-01T10:00:00.000Z",
      workspaceRevision: "rev-1",
      attachments: [],
      modelId: "codex:gpt-5.5",
      reasoningEffort: null,
      mode: "chat",
      references: [FILE_SPELLING],
    },
  ], "rev-1")

  assert.equal(restored.length, 1)
  assert.deepEqual(restored[0].references, [FILE_SPELLING])
})

test("queued Fast intent survives the legacy queue restart round trip exactly", () => {
  const bindingKey = "codex\u0000account-a\u0000gpt-fast\u0000codex"
  const restored = normalizeStoredQueuedPrompts([{
    id: "cq_fast",
    body: "Fast follow-up",
    createdAt: "2026-09-01T00:00:00.000Z",
    workspaceRevision: "rev-1",
    attachments: [],
    modelId: "codex:gpt-fast",
    modelChoice: { connectionId: "account-a", driverId: "codex", modelId: "gpt-fast", harnessId: "codex" },
    reasoningEffort: "low",
    mode: "write",
    nativeParameterBindingKey: bindingKey,
    nativeParameter: { name: "service_tier", value: "priority" },
  }], "rev-1")
  assert.equal(restored.length, 1)
  assert.equal(restored[0]!.nativeParameterBindingKey, bindingKey)
  assert.deepEqual(restored[0]!.nativeParameter, { name: "service_tier", value: "priority" })
})

// ------------------------------------- restored files (live register #4, 9 Oct 2026)

function uploadedChip(localId: string, overrides: Partial<StudioChatPendingAttachment> = {}): StudioChatPendingAttachment {
  return {
    localId, id: `cwaa_${localId}`, batchId: "cab_1", fileName: "image.png", mimeType: "image/png", sizeBytes: 323_000,
    kind: "image", previewUrl: `blob:local-${localId}`, previewText: null, status: "ready", error: null, ...overrides,
  }
}

test("#4: a file the saved draft names by its server id comes back READY with the server preview, not as a red chip", () => {
  const draft = buildStudioChatComposerDraft({
    body: "four screenshots", attachments: [uploadedChip("a"), uploadedChip("b", { fileName: "notes.md", mimeType: "text/markdown", kind: "document", previewText: "# notes" })],
    attachmentBatchId: "cab_1", workspaceRevision: "rev-1", modelId: "codex:gpt-5.5", reasoningEffort: null, mode: "chat",
  })
  const restored = normalizeStoredComposerDraft(JSON.parse(JSON.stringify(serializeComposerDraftForStorage(draft))), "rev-1", "ws_1")
  assert.ok(restored)
  assert.deepEqual(restored.attachments.map((attachment) => [attachment.localId, attachment.status, attachment.error]), [
    ["a", "ready", null],
    ["b", "ready", null],
  ], "on 0.2.8863 every restored file came back status:error \"Reattach this file...\" and a send skipped it")
  assert.equal(restored.attachments[0]!.previewUrl, "/api/codevalanche/workspaces/ws_1/chat-attachments?attachmentId=cwaa_a")
  assert.equal(restored.attachments[1]!.previewText, "# notes")
  // A restored file survives the next save too (only ready files with an id are saved).
  assert.equal(serializeComposerDraftForStorage(restored).attachments.length, 2)
  // Queued rows restored from the same storage get the same treatment.
  const queued = normalizeStoredQueuedPrompts([{
    id: "cq_files", body: "with files", createdAt: "2026-10-09T05:39:30.000Z", workspaceRevision: "rev-1",
    attachments: [uploadedChip("q")], modelId: "codex:gpt-5.5", reasoningEffort: null, mode: "chat",
  }], "rev-1", "ws_1")
  assert.equal(queued[0]!.attachments[0]!.status, "ready")
})

test("#4: restoring a draft never replaces the chips on screen; it keeps uploads in flight and their batch", () => {
  const stored = uploadedChip("a", { previewUrl: "/api/codevalanche/workspaces/ws_1/chat-attachments?attachmentId=cwaa_a" })
  const live = uploadedChip("a")
  const uploading = uploadedChip("c", { id: null, status: "uploading", batchId: "cab_live" })
  const merged = draftStorage.mergeRestoredComposerDraftAttachments({
    restored: [stored, uploadedChip("b")], restoredBatchId: "cab_1",
    live: [live, uploading], liveBatchId: "cab_live",
  })
  assert.deepEqual(merged.composer.map((attachment) => attachment.localId), ["a", "b", "c"])
  assert.equal(merged.composer[0], live, "the chip on screen wins over its saved copy (same localId)")
  assert.equal(merged.composer[2]!.status, "uploading", "an upload in flight is not dropped")
  assert.equal(merged.attachmentBatchId, "cab_live", "a kept chip keeps the batch it was uploaded into")
  // Same server file under another localId: shown once.
  const sameFile = draftStorage.mergeRestoredComposerDraftAttachments({
    restored: [uploadedChip("x", { id: "cwaa_same" })], restoredBatchId: "cab_1",
    live: [uploadedChip("y", { id: "cwaa_same" })], liveBatchId: "cab_1",
  })
  assert.deepEqual(sameFile.composer.map((attachment) => attachment.localId), ["y"])
  // Nothing on screen: the saved draft is the composer, as before.
  const fromStorage = draftStorage.mergeRestoredComposerDraftAttachments({
    restored: [stored], restoredBatchId: "cab_1", live: [], liveBatchId: "cab_other",
  })
  assert.deepEqual(fromStorage, { composer: [stored], draft: [stored], attachmentBatchId: "cab_1" })
  // The RUNNING turn's own files stay on screen but never go back into the saved draft.
  const running = uploadedChip("run")
  const duringRun = draftStorage.mergeRestoredComposerDraftAttachments({
    restored: [], restoredBatchId: "cab_1", live: [running, uploadedChip("next")], liveBatchId: "cab_1",
    runningTurn: [running],
  })
  assert.deepEqual(duringRun.composer.map((attachment) => attachment.localId), ["run", "next"])
  assert.deepEqual(duringRun.draft.map((attachment) => attachment.localId), ["next"])
})

// ------------------------------------------------------------- queue badge

test("the queue badge text comes from the model, not from panel arithmetic", () => {
  const queue = [{ id: "cq_1" }, { id: "cq_2" }]
  const described = describeStudioComposerFollowUpQueue(queue, {
    limit: STUDIO_CHAT_QUEUED_PROMPT_LIMIT,
  })
  assert.equal(described.label, "2 follow-ups queued")
  assert.equal(described.count, 2)
  assert.equal(described.remaining, STUDIO_CHAT_QUEUED_PROMPT_LIMIT - 2)
  assert.equal(described.isFull, false)
  assert.equal(describeStudioComposerFollowUpQueue([{ id: "cq_1" }]).label, "1 follow-up queued")

  const full = Array.from({ length: STUDIO_CHAT_QUEUED_PROMPT_LIMIT }, (_, index) => ({ id: `cq_${index}` }))
  assert.equal(describeStudioComposerFollowUpQueue(full).isFull, true)
})

// -------------------------------------------------------- quote revalidation

test("a re-streamed message invalidates its stale quote chip", () => {
  const original = "The router picks the cheapest model."
  const offsets = resolveStudioComposerQuoteSelectionOffsets(original, "cheapest model")
  assert.ok(offsets)
  const built = buildStudioComposerQuoteReference(
    { messageId: "msg_1", role: "assistant", text: original },
    offsets,
  )
  assert.equal(built.ok, true)
  if (!built.ok) return

  const unchanged = revalidateStudioComposerQuoteReferences([built.reference], [
    { messageId: "msg_1", role: "assistant", text: original },
  ])
  assert.deepEqual(unchanged.stale, [])

  // The message re-streamed with different words at the same offsets.
  const rewritten = revalidateStudioComposerQuoteReferences([built.reference], [
    { messageId: "msg_1", role: "assistant", text: "The router picks the FASTEST model." },
  ])
  assert.equal(rewritten.stale.length, 1)
  assert.deepEqual(rewritten.kept, [])

  // A message that is simply not in the visible window is not evidence of a
  // change, so its quote is kept rather than falsely marked stale.
  const outOfWindow = revalidateStudioComposerQuoteReferences([built.reference], [])
  assert.deepEqual(outOfWindow.stale, [])
  assert.equal(outOfWindow.kept.length, 1)
})

test("selection offsets are refused rather than guessed", () => {
  assert.equal(resolveStudioComposerQuoteSelectionOffsets("abc def", "zzz"), null)
  assert.equal(resolveStudioComposerQuoteSelectionOffsets("abc abc", "abc"), null, "ambiguous with no hint")
  assert.deepEqual(
    resolveStudioComposerQuoteSelectionOffsets("abc abc", "abc", { hintIndex: 4 }),
    { start: 4, end: 7 },
  )
  assert.equal(resolveStudioComposerQuoteSelectionOffsets("abc", "   "), null)
})

// -------------------------------------------------------------- paste wiring

test("the paste decision keeps the full text beside the card, never inside it", () => {
  const pasted = `${"x".repeat(STUDIO_SMART_LARGE_PASTE_MIN_CHARS)}\n`
  const identity = buildStudioLargePasteFileIdentity(pasted)
  const handle = buildStudioComposerPasteHandle()
  const decision = decideStudioComposerPaste({
    text: pasted,
    handle,
    fileName: identity.fileName,
  })

  assert.equal(decision.kind, "collapsed-card")
  if (decision.kind !== "collapsed-card") return
  assert.equal(decision.card.handle, handle)
  assert.equal(decision.card.fileName, identity.fileName)
  assert.equal(decision.card.reference.attachmentId, handle)
  assert.equal(decision.fullText, pasted)
  // The bytes are NOT in the card - that is the whole point of the handle.
  assert.equal(JSON.stringify(decision.card).includes(decision.fullText), false)
  assert.match(identity.fileName, /^pasted-context-\d{8}-\d{6}\.(txt|md)$/)

  const small = decideStudioComposerPaste({ text: "short", handle, fileName: identity.fileName })
  assert.equal(small.kind, "inline")
})

// ------------------------------------- sent paste must not haunt New task (owner, 17 Oct 2026)

test("a paste sent from New task does not come back in the next New task's composer", () => {
  const draftKey = buildAgentChatDraftConversationKey("ws_1")
  const conversationKey = "ws_1:conv_sent"
  const studioState = createInitialStudioState({ previewSession: null })
  const pasteChip = uploadedChip("paste", {
    fileName: "pasted-context-20261017-101500.md", mimeType: "text/markdown", kind: "document", previewText: "long paste",
  })
  // New task, on screen, holding the paste chip it is about to send.
  const draftChat: StudioChatState = { ...studioState.chat, agentPrompt: "summarize", pendingChatAttachments: [pasteChip], attachmentBatchId: "cab_1" }
  const saved = new Map<string, StudioChatState>([[draftKey, draftChat]])
  const apply = (activeConversationKey: string, actions: ReturnType<typeof buildAgentChatDraftConversationComposerResetActions>) => {
    for (const action of actions) {
      const result = resolveStudioConversationChatAction({
        activeConversationKey, conversationKey: draftKey,
        currentChat: saved.get(activeConversationKey) ?? studioState.chat,
        savedConversationChatStates: saved, studioState, action,
      })
      saved.set(draftKey, result.chat)
    }
  }

  // Materialization: New task's own slice lets go of the words AND the files,
  // and keeps its batch so a refused start can still restore them there.
  apply(draftKey, buildAgentChatDraftConversationComposerResetActions())
  assert.deepEqual(saved.get(draftKey)!.pendingChatAttachments, [], "the sent chip stayed in New task's slice")
  assert.equal(saved.get(draftKey)!.agentPrompt, "")
  assert.equal(saved.get(draftKey)!.attachmentBatchId, "cab_1")

  // The person is in the new conversation now and clicks "New conversation":
  // the reset reaches New task's slice although another conversation is active.
  saved.set(draftKey, draftChat)
  apply(conversationKey, buildAgentChatDraftConversationComposerResetActions({ attachmentBatchId: "cab_fresh" }))
  const reopened = saved.get(draftKey)!
  assert.deepEqual(reopened.pendingChatAttachments, [])
  assert.equal(reopened.attachmentBatchId, "cab_fresh")

  // What the next New task actually shows: the empty saved draft merged with
  // the slice's "live" chips — nothing.
  const merged = draftStorage.mergeRestoredComposerDraftAttachments({
    restored: [], restoredBatchId: "cab_new", live: reopened.pendingChatAttachments, liveBatchId: reopened.attachmentBatchId,
  })
  assert.deepEqual(merged.composer, [])

  // The container wires both doors to New task's own key.
  const container = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatDelivery.ts", import.meta.url), "utf8")
  assert.match(container, /dispatchDraftConversationPromptCleared: \(\) => \{[\s\S]{0,240}buildAgentChatDraftConversationKey\(input\.selectedWorkspace\.id\)[\s\S]{0,120}buildAgentChatDraftConversationComposerResetActions\(\)/)
  const newChatOwner = readFileSync(new URL("../../app/studio/_components/containers/useAgentChatDictationOwner.ts", import.meta.url), "utf8")
  assert.match(newChatOwner, /buildAgentChatDraftConversationKey\(snapshot\.workspaceId\)\s*for \(const action of buildAgentChatDraftConversationComposerResetActions\(\{ attachmentBatchId \}\)\)/)
})


test("content recovery identity shares the local draft write and legacy metadata cannot invent one", () => {
  const draft=buildStudioChatComposerDraft({body:"Keep my unsent words",modelId:"codex:fixture",reasoningEffort:"medium",mode:"write",attachments:[],attachmentBatchId:"batch",workspaceRevision:"rev"})
  const contentIntent="11111111-1111-4111-8111-111111111111"
  const stored=serializeComposerDraftForStorage({...draft,contentIntent})
  const read=normalizeStoredComposerDraft(stored,"rev")
  assert.equal(read?.body,draft.body);assert.equal(read?.contentIntent,contentIntent)
  const legacy=normalizeStoredComposerDraft({...stored,contentIntent:"unproven-old-token"},"rev")
  assert.equal(legacy?.body,draft.body);assert.equal(legacy?.contentIntent,undefined)
})
