import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import type { SubmitAgentChatPreviewEvidencePromptInput } from "../../app/studio/_components/containers/agentChatPreviewEvidencePrompt.ts"
import type { StudioAnnotationChip } from "../../app/studio/_components/containers/useStudioAnnotationChips.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"
import { buildCodevalanchePreviewAnnotationChip } from "../../lib/codevalanche/workspace/workspacePreviewAnnotationChips.ts"

registerRepositoryImportResolution()
// The desktop app, where agent models read the files from disk (the owner's 1.1.59).
;(globalThis as { codevalancheDesktop?: unknown }).codevalancheDesktop = { enabled: true, source: "local-sidecar", platform: "win32" }
const { createAgentChatPreviewAnnotationActions } = await import("../../app/studio/_components/containers/agentChatPreviewAnnotationActions.ts")
const { submitAgentChatPreviewEvidencePrompt } = await import("../../app/studio/_components/containers/agentChatPreviewEvidencePrompt.ts")
const { holdAgentChatSteerFiles, releaseAgentChatSteerFiles } = await import("../../app/studio/_components/containers/agentChatSteerFiles.ts")

/**
 * Owner, 12 Nov 2026 (installed 1.1.59): Annotate on "button Foreign
 * Payments", four screenshots added in the composer, Send while the Codex
 * agent was working. The words and the chip went to the queue; the four
 * screenshots stayed in the composer and never reached the agent.
 *
 * The annotated send handed the composer's files over and the helper dropped
 * them all whenever a run was going ("they belong to the running turn"). Now
 * the files the person added for THIS message travel with it, as a queued
 * follow-up's do, and leave the composer once the queue took them; the running
 * turn's own files (and those riding an unanswered steer) are not this message's.
 */

const MODEL_CHOICE = { connectionId: "60b96aa1-0000-4000-8000-000000000000", driverId: "anthropic", modelId: "claude-sonnet-5", harnessId: "claude-code" } as const
const MODEL_ID = "anthropic:claude-sonnet-5"
const KEY = "workspace-1:conversation-a"

function file(localId: string, batchId: string, status: StudioChatPendingAttachment["status"] = "ready"): StudioChatPendingAttachment {
  return {
    localId, id: status === "ready" ? `id-${localId}` : undefined, batchId, fileName: "image.png", mimeType: "image/png",
    sizeBytes: 3, kind: "image", previewUrl: `blob:${localId}`, status, error: status === "error" ? "upload failed" : null,
  } as StudioChatPendingAttachment
}

function chip(): StudioAnnotationChip {
  const built = buildCodevalanchePreviewAnnotationChip({
    id: "chip-1",
    evidence: {
      ariaLabel: null, className: "pay", componentId: null, id: null, pageRoute: "/", previewKey: "ws|launch-1|http://127.0.0.1:5173",
      rect: { height: 40, left: 10, top: 10, width: 200 }, role: "button", selector: "button.pay", sourceBinding: null,
      style: { backgroundColor: null, color: null, fontFamily: null, fontSize: null, fontWeight: null, lineHeight: null },
      tagName: "button", text: "Foreign Payments", viewport: { devicePixelRatio: 1, height: 800, scrollX: 0, scrollY: 0, width: 1280 },
    },
    previewKey: "ws|launch-1|http://127.0.0.1:5173",
    pageUrl: "http://127.0.0.1:5173/",
    createdAt: "2026-11-12T10:40:00.000Z",
  })
  return { ...built, source: null, image: { file: new File([new Uint8Array([9])], "crop.png", { type: "image/png" }), previewUrl: "blob:crop", askBeforeSending: false } }
}

function actions(options: { isRunning: boolean; pending: StudioChatPendingAttachment[]; runningTurn: StudioChatPendingAttachment[]; enqueue?: boolean }) {
  const dispatched: Array<{ key: string; action: StudioAction }> = []
  const patches: unknown[] = []
  const enqueued: StudioChatPromptDraft[] = []
  const live: string[] = []
  const started: StudioChatPromptDraft[] = []
  const uploads: string[] = []
  let chips = [chip()]
  const built = createAgentChatPreviewAnnotationActions({
    input: { conversationId: "conversation-a", setError: () => undefined },
    chat: {
      pendingChatAttachments: options.pending, attachmentBatchId: options.pending[0]?.batchId ?? "batch-x", agentPrompt: "uite sa faci si foreign payments",
      pendingPrompt: options.runningTurn.length ? { attachments: options.runningTurn } as never : null,
    },
    getConversationChatState: () => ({ pendingChatAttachments: options.pending }),
    selectedHarnessId: "claude-code",
    nativePermission: { harnessId: "claude-code", profileId: "full-access" } as never,
    permissionDiscovery: { isPolicyCurrent: () => true },
    nativePermissionAdmission: { read: () => "ready" } as never,
    captureCurrentModelAuthorityTicket: () => ({ ticket: 1 }) as never,
    resolveChatModelSelectionForSubmit: () => ({
      chat: { selectedChatModelId: MODEL_ID }, selectedChatModel: { modelChoice: MODEL_CHOICE }, selectedModelChoice: MODEL_CHOICE, selectedChatModelIntelligence: "high",
    }) as never,
    activeStudioRunRegistry: { isActive: () => options.isRunning, hasBlocking: () => false } as never,
    activeConversationKey: KEY,
    agentChatRunActivity: { isRunning: options.isRunning },
    getActiveComposerDraftWorkspaceRevision: () => "revision-1",
    uploadTransientChatAttachmentFile: async (picture: File, batchId: string) => {
      uploads.push(batchId)
      return { ...file(`picture-${uploads.length}`, batchId), fileName: picture.name }
    },
    getActiveRunContext: () => ({ workspaceId: "workspace-1", conversationKey: KEY }) as never,
    dispatch: () => undefined,
    readQueuedPrompts: () => [],
    queueAuthority: { enqueue: async (draft: StudioChatPromptDraft) => { enqueued.push(draft); return options.enqueue ?? true } } as never,
    sendIntoLiveRun: (id: string) => { live.push(id) },
    runWithCurrentModelAuthority: (() => ({ started: false })) as never,
    runMaterializedChatDraft: () => false,
    chatInputRef: { current: null },
    annotationChips: {
      read: () => chips, readIncludePictures: () => true,
      clear: (_key: string, ids: string[]) => { chips = chips.filter((item) => !ids.includes(item.id)) },
    } as never,
    annotatedTurnInFlightRef: { current: new Set() },
    activeConversationKeyRef: { current: KEY },
    submitDraftAfterPermission: async (input: { draft: StudioChatPromptDraft }) => { started.push(input.draft); return true },
    dispatchChatActionForConversation: (key: string, action: StudioAction) => { dispatched.push({ key, action }) },
    patchActiveComposerDraft: (patch: unknown) => { patches.push(patch) },
  })
  return {
    send: () => built.submitAnnotatedComposerTurn({
      message: "uite sa faci si foreign payments", modelAuthorityTicket: { ticket: 1 } as never, isPermissionPolicyCurrent: () => true,
    }),
    dispatched, patches, enqueued, started, uploads, live,
  }
}

test("Annotate sent mid-run: the four screenshots added for it go to the queue with the words and the chip, and leave the composer", async () => {
  const runningFile = file("running-turn-file", "batch-running")
  const screenshots = ["s1", "s2", "s3", "s4"].map((id) => file(id, "batch-next"))
  const h = actions({ isRunning: true, pending: [runningFile, ...screenshots], runningTurn: [runningFile] })
  assert.equal(await h.send(), "accepted")
  assert.equal(h.enqueued.length, 1, "one queued turn")
  const [row] = h.enqueued
  assert.deepEqual(h.live, [row.id], "and the working agent may take it from there at once")
  assert.deepEqual(row.attachments.map((attachment) => attachment.localId), ["s1", "s2", "s3", "s4", "picture-1"],
    "the four screenshots and the chip's picture, never the running turn's file")
  assert.equal(row.attachmentBatchId, "batch-next", "one batch for the row: the queue runs a row only when every file is in it")
  assert.deepEqual(h.uploads, ["batch-next"], "the chip's picture joins the screenshots' batch")
  const removal = h.dispatched.find((entry) => entry.action.type === "chat/removePendingAttachments")
  assert.deepEqual(removal, { key: KEY, action: { type: "chat/removePendingAttachments", localIds: ["s1", "s2", "s3", "s4"] } },
    "the queued files leave the composer; the running turn keeps its own until it settles")
  assert.deepEqual(h.patches.find((patch) => (patch as { attachments?: unknown }).attachments),
    { attachments: [runningFile] }, "the saved draft lets go of them too, so a reload cannot send them twice")
})

test("a queue that refuses the annotated turn keeps the screenshots in the composer", async () => {
  const screenshots = ["s1", "s2"].map((id) => file(id, "batch-next"))
  const h = actions({ isRunning: true, pending: screenshots, runningTurn: [], enqueue: false })
  assert.equal(await h.send(), "refused")
  assert.equal(h.dispatched.some((entry) => entry.action.type === "chat/removePendingAttachments"), false)
})

test("files riding a steer still waiting for its answer are that message's, not the annotated turn's", async () => {
  const steering = file("steering", "batch-next")
  const mine = file("mine", "batch-next")
  holdAgentChatSteerFiles(KEY, ["steering"])
  try {
    const h = actions({ isRunning: true, pending: [steering, mine], runningTurn: [] })
    assert.equal(await h.send(), "accepted")
    assert.deepEqual(h.enqueued[0].attachments.map((attachment) => attachment.localId), ["mine", "picture-1"])
  } finally {
    releaseAgentChatSteerFiles(KEY, ["steering"])
  }
})

test("with no run going the composer's files start with the annotated turn, as before", async () => {
  const screenshots = ["s1", "s2"].map((id) => file(id, "batch-next"))
  const h = actions({ isRunning: false, pending: screenshots, runningTurn: [] })
  assert.equal(await h.send(), "accepted")
  assert.equal(h.enqueued.length, 0)
  assert.deepEqual(h.started[0].attachments.map((attachment) => attachment.localId), ["s1", "s2", "picture-1"])
  assert.equal(h.started[0].attachmentBatchId, "batch-next")
})

function helperInput(overrides: Partial<SubmitAgentChatPreviewEvidencePromptInput>): SubmitAgentChatPreviewEvidencePromptInput & { errors: Array<string | null>; enqueued: StudioChatPromptDraft[] } {
  const errors: Array<string | null> = []
  const enqueued: StudioChatPromptDraft[] = []
  return {
    errors, enqueued,
    prompt: "Pin 1", attachmentFiles: [], hasBlockingActiveRun: false, conversationId: "conversation-a", isRunningAgent: true,
    selectedChatModelId: MODEL_ID, selectedChatModelIntelligence: "high" as never, selectedModelChoice: MODEL_CHOICE as never,
    nativePermission: { harnessId: "claude-code", profileId: "full-access" } as never, requestedMode: "write" as never,
    workspaceRevision: "revision-1", supportsAttachmentsModel: () => true, buildDraftId: () => "draft-1", now: () => "2026-11-12T10:40:00.000Z",
    uploadTransientChatAttachmentFile: async () => { throw new Error("no upload expected") },
    getActiveRunContext: () => ({ workspaceId: "workspace-1" }) as never,
    setError: (message) => { errors.push(message) }, dispatch: () => undefined, readQueuedPrompts: () => [],
    runDraft: async () => ({ started: true }),
    enqueueQueuedPrompt: async (draft) => { enqueued.push(draft); return true },
    ...overrides,
  }
}

test("a composer file that failed to upload holds the annotated turn back and says so, during a run and without one", async () => {
  for (const isRunningAgent of [true, false]) {
    const input = helperInput({ isRunningAgent, carriedAttachments: [file("ok", "b"), file("bad", "b", "error")] })
    const result = await submitAgentChatPreviewEvidencePrompt(input)
    assert.deepEqual(result, { accepted: false, reason: "attachments_not_ready" })
    assert.equal(input.enqueued.length, 0, "nothing sent without the person's file")
    assert.equal(input.errors.at(-1), "1 attachment could not be uploaded. Remove it or attach it again.")
  }
})

test("a composer file still uploading, or files in two batches, are never left behind", async () => {
  for (const carriedAttachments of [[file("ok", "b"), file("busy", "b", "uploading")], [file("one", "b1"), file("two", "b2")]]) {
    const input = helperInput({ carriedAttachments })
    const result = await submitAgentChatPreviewEvidencePrompt(input)
    assert.deepEqual(result, { accepted: false, reason: "attachments_not_ready" })
    assert.equal(input.enqueued.length, 0)
  }
})
