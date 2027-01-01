import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

// Lot E — E2 (B2): a queue snapshot seen in this window decides an unconfirmed turn's fate.
import {
  publishAgentChatQueueSnapshotObservation,
  type QueueAuthoritySnapshot,
} from "../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts"
import { isRefusedAgentChatPreviewEvidenceSubmission } from "../../app/studio/_components/containers/agentChatPreviewEvidenceSubmission.ts"
import {
  submitAgentChatPreviewEvidencePrompt,
  type SubmitAgentChatPreviewEvidencePromptInput,
} from "../../app/studio/_components/containers/agentChatPreviewEvidencePrompt.ts"
import { agentChatDraftHasExactModelChoice } from "../../app/studio/_components/containers/agentChatRunRouteSelection.ts"
import { buildAgentChatSubmitDraftPlan } from "../../app/studio/_components/containers/agentChatSubmitDraftPlan.ts"
import type { StudioChatPromptDraft } from "../../app/studio/_state/studioReducer.ts"
import { submitAgentChatAnnotatedTurn } from "../../app/studio/_components/containers/agentChatAnnotatedTurn.ts"
// Lot E — E1 (R2 Phase 0): container slices found by name.
import { sliceSourceFunction } from "../helpers/agentChatContainerSources.mts"

/**
 * MANDATE 18.8 — an annotation is "sent" only once a turn was actually admitted.
 *
 * `agentChatPreviewEvidencePrompt.ts:110` fired `runDraft` with `void` and
 * returned `true`. The container's wrapper (`AgentChatContainer.tsx:4466`)
 * resolved to `void` even when the model authority or the draft materialization
 * REFUSED, and the inspector (`InspectorContainer.tsx:691`) read any non-false
 * result as sent and retired the pins. So a refused annotation cleared the
 * pins and the user's words with nothing running. (Since 2026-09-25 the pins
 * are composer chips; the same rule decides when they leave the composer.)
 *
 * The evidence's own repro is the third test here: a production-shaped callback
 * that starts nothing must not yield `accepted: true`.
 */

type Recorded =
  | { kind: "dispatch"; type: string }
  | { kind: "queueRead" }
  | { kind: "runDraft" }
  | { kind: "error"; message: string | null }
  // Lot E — E2 (B2): the durable queue door the turn is handed to.
  | { kind: "enqueue"; draft: StudioChatPromptDraft }

/**
 * The binding the composer sends with every turn: account (connection), model,
 * and harness. The annotation is a new turn, so it must send the same one.
 */
const COMPOSER_MODEL_CHOICE = {
  connectionId: "60b96aa1-0000-4000-8000-000000000000",
  driverId: "anthropic",
  modelId: "claude-sonnet-5",
  harnessId: "claude-code",
} as const
/** The model the composer has selected: the binding above, as one qualified id. */
const COMPOSER_SELECTED_MODEL_ID = "anthropic:claude-sonnet-5"

function harness(overrides: {
  isRunningAgent?: boolean
  hasBlockingActiveRun?: boolean
  attachmentFiles?: File[]
  supportsAttachments?: boolean
  queuedPrompts?: unknown[]
  selectedChatModelId?: string
  selectedModelChoice?: SubmitAgentChatPreviewEvidencePromptInput["selectedModelChoice"]
  nativePermission?: SubmitAgentChatPreviewEvidencePromptInput["nativePermission"]
  runDraft?: SubmitAgentChatPreviewEvidencePromptInput["runDraft"]
  // Lot E — E2 (B2): how the durable queue answers, and the picture upload.
  enqueue?: "admitted" | "refused" | "unknown"
  uploadTransientChatAttachmentFile?: SubmitAgentChatPreviewEvidencePromptInput["uploadTransientChatAttachmentFile"]
  prompt?: string
  draftId?: string
  carriedAttachments?: SubmitAgentChatPreviewEvidencePromptInput["carriedAttachments"]
  attachmentBatchId?: string
  workspaceId?: string
  reasoning?: SubmitAgentChatPreviewEvidencePromptInput["selectedChatModelIntelligence"]
  mode?: SubmitAgentChatPreviewEvidencePromptInput["requestedMode"]
} = {}) {
  const log: Recorded[] = []
  const startedDrafts: StudioChatPromptDraft[] = []
  const enqueuedDrafts: StudioChatPromptDraft[] = []
  const queued: unknown[] = overrides.queuedPrompts ? [...overrides.queuedPrompts] : []
  const input: SubmitAgentChatPreviewEvidencePromptInput = {
    prompt: overrides.prompt ?? "Pin 1: the header is misaligned",
    attachmentFiles: overrides.attachmentFiles ?? [],
    hasBlockingActiveRun: overrides.hasBlockingActiveRun ?? false,
    conversationId: "conversation-a",
    isRunningAgent: overrides.isRunningAgent ?? false,
    // The selected model as the composer names it: qualified, the same driver
    // and model as the binding below. (Was "claude-sonnet-5", an unqualified id
    // the composer and the server have always refused — lane L2-A.)
    selectedChatModelId: overrides.selectedChatModelId ?? COMPOSER_SELECTED_MODEL_ID,
    selectedChatModelIntelligence: overrides.reasoning ?? "medium" as never,
    selectedModelChoice: "selectedModelChoice" in overrides
      ? overrides.selectedModelChoice
      : COMPOSER_MODEL_CHOICE as never,
    nativePermission: "nativePermission" in overrides
      ? overrides.nativePermission
      : ({ harnessId: "claude-code", profileId: "ask-every-time" } as never),
    requestedMode: overrides.mode ?? "write" as never,
    workspaceRevision: "revision-1",
    supportsAttachmentsModel: () => overrides.supportsAttachments ?? true,
    buildDraftId: () => overrides.draftId ?? "draft-1",
    ...(overrides.carriedAttachments ? { carriedAttachments: overrides.carriedAttachments } : {}),
    ...(overrides.attachmentBatchId ? { attachmentBatchId: overrides.attachmentBatchId } : {}),
    now: () => "2026-09-13T10:00:00.000Z",
    uploadTransientChatAttachmentFile: overrides.uploadTransientChatAttachmentFile
      ?? (async () => { throw new Error("no attachments in this harness") }),
    getActiveRunContext: () => ({
      ...(overrides.workspaceId ? { workspaceId: overrides.workspaceId } : {}),
      conversationKey: "workspace:conversation-a",
    }) as never,
    setError: (message) => { log.push({ kind: "error", message }) },
    dispatch: (action) => { log.push({ kind: "dispatch", type: action.type }) },
    readQueuedPrompts: () => {
      log.push({ kind: "queueRead" })
      return queued as ReturnType<SubmitAgentChatPreviewEvidencePromptInput["readQueuedPrompts"]>
    },
    runDraft: overrides.runDraft ?? (async (draft) => {
      log.push({ kind: "runDraft" })
      startedDrafts.push(draft)
      return { started: true }
    }),
    // Lot E — E2 (B2): the composer's durable door, as the container hands it over.
    enqueueQueuedPrompt: async (draft) => {
      log.push({ kind: "enqueue", draft })
      enqueuedDrafts.push(draft)
      const answer = overrides.enqueue ?? "admitted"
      if (answer === "unknown") throw new Error("queue_outcome_unknown")
      return answer === "admitted"
    },
  }
  return {
    log,
    readQueued: () => queued,
    submit: () => submitAgentChatPreviewEvidencePrompt(input),
    starts: () => log.filter((entry) => entry.kind === "runDraft").length,
    startedDraft: () => startedDrafts[0] ?? null,
    enqueued: () => enqueuedDrafts,
    errors: () => log.flatMap((entry) => entry.kind === "error" ? [entry.message] : []),
  }
}

test("a refused start is a refused annotation, not a sent one", async () => {
  const h = harness({
    runDraft: async () => {
      return { started: false }
    },
  })
  const result = await h.submit()
  assert.equal(result.accepted, false, "the pins must survive a turn that never started")
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(result), true)
})

test("a confirmed start is accepted, and the helper waited for it", async () => {
  const order: string[] = []
  const h = harness({
    runDraft: async () => {
      order.push("runDraft:start")
      await new Promise((resolve) => setTimeout(resolve, 0))
      order.push("runDraft:admitted")
      return { started: true }
    },
  })
  const result = await h.submit()
  assert.deepEqual(order, ["runDraft:start", "runDraft:admitted"])
  assert.equal(result.accepted, true)
  assert.equal(result.accepted === true ? result.admitted : null, "started")
})

test("the evidence repro: a production-shaped callback that starts nothing cannot be accepted", async () => {
  // Exactly the probe's shape — the container's wrapper used to resolve to
  // `void` whether or not anything was admitted.
  let calls = 0
  const h = harness({
    runDraft: (async () => { calls += 1 }) as SubmitAgentChatPreviewEvidencePromptInput["runDraft"],
  })
  const result = await h.submit()
  assert.equal(calls, 1, "the callback is still invoked")
  assert.equal(result.accepted, false, "a callback that reports nothing has confirmed nothing")
})

test("every refusal before the start says which refusal it was", async () => {
  const blocking = await harness({ hasBlockingActiveRun: true }).submit()
  assert.equal(blocking.accepted, false)
  assert.equal(blocking.accepted === false ? blocking.reason : null, "conversation_busy")

  const unsupported = await harness({
    attachmentFiles: [new File(["x"], "notes.zip", { type: "application/zip" })],
  }).submit()
  assert.equal(unsupported.accepted, false)
  assert.equal(unsupported.accepted === false ? unsupported.reason : null, "attachments_unsupported")
  // Lot E — E2 (B2): pictures sent while a run is going are no longer refused
  // (`images_while_running`); they wait in the queue with the words — see
  // "pictures sent while a run is going wait in the queue with the words, in a
  // batch of their own" below.
})

// Lot E — E2 (B2). Was "the queued path reports queued, admits no run, and
// does not claim durability it has not proved": the row it proved was a row
// only this page knew, which nobody sent and the next queue snapshot erased.
test("the queued path goes through the durable queue and says durable only once the queue took it", async () => {
  const h = harness({ isRunningAgent: true })
  const result = await h.submit()
  assert.deepEqual(result, { accepted: true, admitted: "queued", durable: true, turnId: "draft-1" })
  assert.equal(h.starts(), 0, "a queued annotation must not also start a run")
  assert.equal(h.enqueued().length, 1, "exactly one durable enqueue")
  const [queued] = h.enqueued()
  assert.equal(queued.id, "draft-1")
  assert.equal(queued.body, "Pin 1: the header is misaligned")
  assert.equal(queued.displayBody, queued.body, "the queued turn is the whole evidence prompt, as a started one is")
  assert.equal(queued.queuePayloadVersion, 2, "the queue refuses a permission without the version-2 capture")
  // The composer's own capture (`buildAgentChatQueuedRunPromptDraftWithPermission`) copies the permission whole.
  assert.deepEqual(queued.nativePermission, { harnessId: "claude-code", profileId: "ask-every-time" })
  assert.deepEqual(h.readQueued(), [], "no row of this page's own: the queue's snapshot brings the row")
  assert.deepEqual(
    h.log.filter((entry) => entry.kind === "dispatch").map((entry) => entry.type),
    [],
    "RETIRED: chat/addQueuedPrompt",
  )
})

test("a queued turn without a permission states it as null, the way the composer's queued rows do", async () => {
  const h = harness({ isRunningAgent: true, nativePermission: undefined })
  await h.submit()
  const [queued] = h.enqueued()
  assert.ok(queued)
  assert.equal(queued.queuePayloadVersion, 2)
  assert.equal(queued.nativePermission, null)
})

test("pictures sent while a run is going wait in the queue with the words, in a batch of their own", async () => {
  const uploads: Array<{ name: string; batchId: string }> = []
  const h = harness({
    isRunningAgent: true,
    attachmentFiles: [new File(["x"], "annotation-1.png", { type: "image/png" })],
    uploadTransientChatAttachmentFile: async (file, batchId) => {
      uploads.push({ name: file.name, batchId })
      return {
        localId: `local-${file.name}`, id: `id-${file.name}`, batchId, fileName: file.name, mimeType: file.type,
        sizeBytes: file.size, kind: "image", previewUrl: null, status: "ready", error: null,
      }
    },
  })
  const result = await h.submit()
  assert.equal(result.accepted, true, "RETIRED: images_while_running refused every default annotation during a run")
  assert.equal(result.accepted === true ? result.admitted : null, "queued")
  assert.equal(uploads.length, 1)
  const [queued] = h.enqueued()
  assert.deepEqual(queued.attachments.map((attachment) => attachment.fileName), ["annotation-1.png"])
  assert.equal(queued.attachmentBatchId, uploads[0].batchId, "the queue sends the run the pictures of the turn's own batch")
  assert.equal(h.starts(), 0)
})

test("while a run is going the files handed over for this message wait in the queue with it (12 Nov 2026)", async () => {
  // The caller hands over only this message's files (the running turn's own
  // are left out by `selectAgentChatFollowUpAttachments`). RETIRED: dropping
  // them all during a run -- the owner's four screenshots stayed behind.
  const mine = {
    localId: "local-mine", id: "id-mine", batchId: "batch-next-message", fileName: "spec.pdf", mimeType: "application/pdf",
    sizeBytes: 3, kind: "document" as const, previewUrl: null, status: "ready" as const, error: null,
  }
  const h = harness({ isRunningAgent: true, carriedAttachments: [mine], attachmentBatchId: "batch-next-message" })
  const result = await h.submit()
  assert.equal(result.accepted, true)
  const [queued] = h.enqueued()
  assert.deepEqual(queued.attachments.map((attachment) => attachment.localId), ["local-mine"])
  assert.equal(queued.attachmentBatchId, "batch-next-message")
})

test("a queue that refuses the turn keeps the message and the chips and says why in words", async () => {
  const h = harness({ isRunningAgent: true, enqueue: "refused" })
  const result = await h.submit()
  assert.equal(result.accepted, false)
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(result), true, "a refused submission keeps the chips")
  assert.equal(result.accepted === false ? result.reason : null, "queue_refused")
  assert.equal(
    result.accepted === false ? result.message : null,
    "The queue didn't take this message, so nothing was sent. It's still here: send it again.",
  )
  assert.deepEqual(h.errors().filter(Boolean), [result.accepted === false ? result.message : null])
  assert.equal(h.starts(), 0)
})

test("an answer nobody can confirm keeps the turn, and sending the same turn again cannot queue it twice", async () => {
  const first = harness({ isRunningAgent: true, enqueue: "unknown", prompt: "Pin 1: unconfirmed", draftId: "draft-first" })
  const unconfirmed = await first.submit()
  assert.equal(unconfirmed.accepted, false, "not sent as far as anyone knows: the message and chips stay")
  assert.equal(unconfirmed.accepted === false ? unconfirmed.reason : null, "queue_outcome_unknown")
  assert.equal(
    unconfirmed.accepted === false ? unconfirmed.message : null,
    "We couldn't confirm the queue took this message. Check the queue before you send it again.",
  )
  // The person sends the same turn again: a fresh draft would be `draft-again`.
  const again = harness({ isRunningAgent: true, enqueue: "admitted", prompt: "Pin 1: unconfirmed", draftId: "draft-again" })
  const confirmed = await again.submit()
  assert.deepEqual(confirmed, { accepted: true, admitted: "queued", durable: true, turnId: "draft-first" })
  assert.equal(again.enqueued()[0], first.enqueued()[0], "the SAME draft — identity and bytes — so the queue answers from its record")
  // Answered: forgotten, so later words that happen to match are a new turn.
  const later = harness({ isRunningAgent: true, prompt: "Pin 1: unconfirmed", draftId: "draft-later" })
  await later.submit()
  assert.equal(later.enqueued()[0]?.id, "draft-later")
})

/**
 * Lot E — E2 (B2, external review): the kept draft is sent again ONLY for the
 * same turn. Matching on the words alone sent the OLD draft — its old picture,
 * model and permission — when the person changed any of them and sent the same
 * words again.
 */
const PNG_A = new Uint8Array([137, 80, 78, 71, 1])
const PNG_B = new Uint8Array([137, 80, 78, 71, 2])

function pictureTurn(workspaceId: string, bytes: Uint8Array, overrides: Parameters<typeof harness>[0] = {}) {
  let uploads = 0
  const h = harness({
    isRunningAgent: true,
    workspaceId,
    prompt: "Make the heading red.",
    attachmentFiles: [new File([bytes], "annotation-1.png", { type: "image/png" })],
    uploadTransientChatAttachmentFile: async (file, batchId) => {
      uploads += 1
      const content = new Uint8Array(await file.arrayBuffer()).join("-")
      return {
        localId: `local-${content}`, id: `id-${content}`, batchId, fileName: file.name, mimeType: file.type,
        sizeBytes: file.size, kind: "image", previewUrl: null, status: "ready", error: null,
      }
    },
    ...overrides,
  })
  return { ...h, uploads: () => uploads }
}

async function leaveUnconfirmed(workspaceId: string) {
  const first = pictureTurn(workspaceId, PNG_A, { enqueue: "unknown", draftId: "draft-first" })
  const result = await first.submit()
  assert.equal(result.accepted === false ? result.reason : null, "queue_outcome_unknown")
  return first
}

test("unconfirmed, then sent again unchanged — words, picture bytes, model, reasoning, mode, permission: the same draft, no second row", async () => {
  const first = await leaveUnconfirmed("ws-same")
  const again = pictureTurn("ws-same", PNG_A.slice(), { draftId: "draft-again" })
  const result = await again.submit()
  assert.equal(result.accepted === true ? result.turnId : null, "draft-first")
  assert.equal(again.enqueued()[0], first.enqueued()[0], "the same draft, byte for byte")
  assert.equal(again.uploads(), 0, "its picture is already uploaded")
})

test("unconfirmed, then sent again with a changed picture: a new draft, carrying the new picture", async () => {
  const first = await leaveUnconfirmed("ws-picture")
  const again = pictureTurn("ws-picture", PNG_B, { draftId: "draft-again" })
  const result = await again.submit()
  assert.equal(result.accepted === true ? result.turnId : null, "draft-again", "a changed picture is a new turn")
  assert.equal(again.uploads(), 1, "the new picture is uploaded")
  assert.deepEqual(again.enqueued()[0].attachments.map((attachment) => attachment.id), ["id-137-80-78-71-2"])
  assert.notDeepEqual(again.enqueued()[0].attachments, first.enqueued()[0].attachments)
})

test("unconfirmed, then sent again with another model: a new draft", async () => {
  await leaveUnconfirmed("ws-model")
  const again = pictureTurn("ws-model", PNG_A.slice(), {
    draftId: "draft-again",
    selectedChatModelId: "anthropic:claude-opus-5",
    selectedModelChoice: { ...COMPOSER_MODEL_CHOICE, modelId: "claude-opus-5" } as never,
  })
  const result = await again.submit()
  assert.equal(result.accepted === true ? result.turnId : null, "draft-again")
  assert.equal(again.enqueued()[0].modelChoice?.modelId, "claude-opus-5")
})

test("unconfirmed, then sent again under another permission: a new draft", async () => {
  await leaveUnconfirmed("ws-permission")
  const again = pictureTurn("ws-permission", PNG_A.slice(), {
    draftId: "draft-again",
    nativePermission: { harnessId: "claude-code", profileId: "full-access" } as never,
  })
  const result = await again.submit()
  assert.equal(result.accepted === true ? result.turnId : null, "draft-again")
  assert.equal((again.enqueued()[0].nativePermission as { profileId?: string } | null)?.profileId, "full-access")
})

test("unconfirmed, then sent again with another reasoning effort or mode: a new draft", async () => {
  await leaveUnconfirmed("ws-reasoning")
  const reasoning = pictureTurn("ws-reasoning", PNG_A.slice(), { draftId: "draft-reasoning", reasoning: "high" as never })
  assert.equal((await reasoning.submit()).accepted === true ? reasoning.enqueued()[0].id : null, "draft-reasoning")
  await leaveUnconfirmed("ws-mode")
  const mode = pictureTurn("ws-mode", PNG_A.slice(), { draftId: "draft-mode", mode: "plan" as never })
  assert.equal((await mode.submit()).accepted === true ? mode.enqueued()[0].id : null, "draft-mode")
})

// Lot F — F1 (audit A2): only a snapshot that holds the draft shows its fate. A
// snapshot without it may have been read before it was sent, so it answers
// nothing, and the kept draft is sent again (the queue answers it from its record).
test("an unconfirmed draft is forgotten once a queue snapshot shows it landed; a snapshot without it keeps it", async () => {
  const snapshot = (workspaceId: string, ids: string[]): QueueAuthoritySnapshot => ({
    workspaceId, conversationId: "conversation-a", queueGeneration: "pqg_fate", sequence: 7,
    rows: ids.map((id, index) => ({
      rowId: `pqr_${index}`, revision: 1, snapshotSha256: "a".repeat(64), actor: "user",
      createdAt: "2026-09-25T12:00:00.000Z", updatedAt: "2026-09-25T12:00:00.000Z", idempotencyKey: `k_${id}`,
      payload: { id } as StudioChatPromptDraft,
    })),
    claims: [], migration: null, capabilities: { liveInterjection: false },
  })
  for (const [workspaceId, ids, expected] of [
    ["ws-landed", ["draft-first"], "draft-again"],
    ["ws-absent", [], "draft-first"],
  ] as const) {
    await leaveUnconfirmed(workspaceId)
    publishAgentChatQueueSnapshotObservation({ workspaceId, conversationId: "conversation-a", snapshot: snapshot(workspaceId, [...ids]) })
    const again = pictureTurn(workspaceId, PNG_A.slice(), { draftId: "draft-again" })
    const result = await again.submit()
    assert.equal(result.accepted === true ? result.turnId : null, expected, expected === "draft-again"
      ? `${workspaceId}: it landed, so this is a new turn`
      : `${workspaceId}: a snapshot without it answers nothing; the kept draft is sent again`)
  }
})

test("a full queue refuses instead of reporting a row it did not add", async () => {
  const h = harness({
    isRunningAgent: true,
    queuedPrompts: Array.from({ length: 50 }, (_, index) => ({ id: `queued-${index}`, body: "x" })),
  })
  const result = await h.submit()
  assert.equal(result.accepted, false)
  assert.equal(result.accepted === false ? result.reason : null, "queue_full")
  assert.equal(h.starts(), 0)
  assert.equal(h.enqueued().length, 0, "refused before anything is uploaded or queued") // Lot E — E2 (B2)
  assert.equal(h.log.filter((entry) => entry.kind === "queueRead").length, 1)
  assert.equal(h.readQueued().length, 50, "the rows the person sees are only read")
})

test("the composer's annotated send counts only an accepted submission as sent", async () => {
  // The chips and the words leave the composer on "sent" only: never on a
  // refusal, a bare `false`, or a callback that resolved to nothing.
  const chip = {
    id: "chip-1", label: "h1", previewKey: "k", pageUrl: null, source: null, image: null, createdAt: "2026-09-25T10:00:00.000Z",
    evidence: {
      ariaLabel: null, className: null, id: null, pageRoute: "/", role: null, selector: "h1", tagName: "h1", text: null,
      rect: { height: 1, left: 0, top: 0, width: 1 }, viewport: { devicePixelRatio: 1, height: 1, scrollX: 0, scrollY: 0, width: 1 },
    },
  }
  const outcomes: string[] = []
  for (const submission of [false, { accepted: false, reason: "not_started" }, undefined, { accepted: true, admitted: "started" }]) {
    const outcome = await submitAgentChatAnnotatedTurn({
      message: "Make it red",
      chips: [chip],
      includeAskedPictures: true,
      setError: () => undefined,
      submit: async () => submission as never,
    })
    outcomes.push(outcome.kind)
  }
  assert.deepEqual(outcomes, ["refused", "refused", "refused", "sent"])
})

test("the refusal predicate keeps the old boolean contract readable", () => {
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(false), true)
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission({ accepted: false, reason: "conversation_busy" }), true)
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission({ accepted: true, admitted: "started" }), false)
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(true), false)
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(undefined), false)
})

/**
 * H100 — the annotation turn was refused the moment it reached the server:
 * "The run has no complete account, model, and harness binding. Codevalanche
 * refused to infer one." (invalid_model_choice, installed 0.2.7778, 22 Sep).
 *
 * The journal shows why: the annotation run's `run.started` carried only
 * `providerId: "anthropic-cli"`, while a turn sent from the composer in the
 * SAME conversation carried `modelChoice {connectionId, modelId, harnessId}`.
 * The annotation draft was built here with `modelId` and nothing else, and
 * `agentChatDesktopProtocolRunLifecycle.ts` copies the run request's
 * `modelChoice` from `draft.modelChoice` alone — so the POST left it out.
 */
test("the annotation's draft carries the same account, model and harness binding the composer sends", async () => {
  const h = harness()
  const result = await h.submit()
  assert.equal(result.accepted, true)
  const draft = h.startedDraft()
  assert.ok(draft, "the annotation must reach the run with a draft")
  assert.equal(
    agentChatDraftHasExactModelChoice(draft.modelChoice),
    true,
    "without connection × model × harness on the draft the server refuses the run (invalid_model_choice)",
  )
  assert.deepEqual(draft.modelChoice, COMPOSER_MODEL_CHOICE)
  assert.equal(draft.modelId, COMPOSER_SELECTED_MODEL_ID, "the binding and the submitted model must describe one selection")
})

test("a queued annotation carries the binding too, so the claim that runs it is not refused later", async () => {
  const h = harness({ isRunningAgent: true })
  const result = await h.submit()
  assert.equal(result.accepted, true)
  // Lot E — E2 (B2): the row is the durable queue's, handed over through its door.
  const queuedDraft = h.enqueued()[0] as StudioChatPromptDraft | undefined
  assert.ok(queuedDraft, "the queued row must exist")
  assert.equal(agentChatDraftHasExactModelChoice(queuedDraft.modelChoice), true)
  assert.deepEqual(queuedDraft.modelChoice, COMPOSER_MODEL_CHOICE)
})

test("the native permission the composer sends rides on the annotation draft as well", async () => {
  const h = harness()
  await h.submit()
  const draft = h.startedDraft()
  assert.ok(draft)
  assert.deepEqual(
    draft.nativePermission,
    { harnessId: "claude-code", profileId: "ask-every-time" },
    "claude-code, codex and zcode runs are refused without an explicit permission profile",
  )
})

test("an incomplete binding is refused here, in plain words, instead of being sent and refused by the server", async () => {
  const missing = harness({ selectedModelChoice: undefined })
  const missingResult = await missing.submit()
  assert.equal(missingResult.accepted, false)
  assert.equal(missingResult.accepted === false ? missingResult.reason : null, "model_binding_incomplete")
  assert.equal(missing.starts(), 0, "nothing may be sent without the binding")
  const message = missing.log.find((entry) => entry.kind === "error" && entry.message)
  assert.ok(message && message.kind === "error" && message.message, "the refusal must say something")
  assert.doesNotMatch(
    message.message ?? "",
    /invalid_model_choice|modelChoice|harnessId|connectionId/u,
    "the person reads plain words, not the server's error code",
  )

  const partial = harness({
    selectedModelChoice: { connectionId: "60b96aa1", driverId: "anthropic", modelId: "claude-sonnet-5" } as never,
  })
  const partialResult = await partial.submit()
  assert.equal(partialResult.accepted, false, "a binding without a harness is not a binding")
  assert.equal(partial.starts(), 0)
})

test("the container resolves the composer's binding BEFORE the annotation draft is built", () => {
  const container = fs.readFileSync(
    path.join(import.meta.dirname, "../..", "app/studio/_components/containers/agentChatPreviewAnnotationActions.ts"),
    "utf8",
  )
  // Lot E — E1 (R2 Phase 0): the handler itself, found by name. The old slice
  // ran on through the two functions after it, up to `handleBranchChatMessage`.
  const body = sliceSourceFunction(container, "handleSubmitPreviewEvidencePrompt")
  const resolveAt = body.indexOf("resolveChatModelSelectionForSubmit()")
  const submitAt = body.indexOf("submitAgentChatPreviewEvidencePrompt({")
  assert.notEqual(resolveAt, -1, "the annotation turn must use the composer's own model resolver")
  assert.notEqual(submitAt, -1)
  assert.ok(
    resolveAt < submitAt,
    "resolving the model INSIDE runDraft left the already-built draft with no binding (H100)",
  )
  assert.match(
    body,
    /selectedModelChoice:/u,
    "the resolved binding must be handed to the submission, not only to the run route",
  )
  // a2416e0de: the permission intent is snapshotted at admission (sendPermission) and that snapshot travels.
  assert.match(body, /nativePermission: sendPermission,/u, "the permission profile travels with the annotation turn too")
  // Lot E — E1 (for E2's B2): the container hands the submission the composer's own queue door.
  // Astra 45: the queued draft carries the GitHub task context, still through the same door.
  assert.match(body, /enqueueQueuedPrompt: \(draft\) => \{[^}]*return queueAuthority\.enqueue\(\{ \.\.\.draft, body: buildGithubTaskSubmission\(draft\.body, composerTurn\?\.githubTaskContext\)\.body \}, "back"\)/u, "an annotation sent while a run is going must join the durable queue through the composer's own door")
})

/**
 * L2-A — the annotation's gate was weaker than the composer's and the
 * server's. It checked account, model and agent only, so a binding with no
 * driver, or one left over from a model the person had since changed, was
 * sent and bounced by the server (`invalid_model_choice` /
 * `model_choice_mismatch`) instead of being refused here in words. A refused
 * submission keeps the message and its chips (the composer clears them only
 * on an accepted one).
 */
function expectRefusedLocally(
  h: ReturnType<typeof harness>,
  result: Awaited<ReturnType<ReturnType<typeof harness>["submit"]>>,
) {
  assert.equal(result.accepted, false, "the annotation must be refused before anything is sent")
  assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(result), true, "a refused submission keeps the chips")
  assert.equal(result.accepted === false ? result.reason : null, "model_binding_incomplete")
  assert.equal(h.starts(), 0, "nothing may be started")
  assert.equal(h.readQueued().length, 0, "nothing may be queued")
  assert.equal(h.enqueued().length, 0, "nothing may reach the durable queue") // Lot E — E2 (B2)
  const message = h.log.find((entry) => entry.kind === "error" && entry.message)
  assert.ok(message && message.kind === "error" && message.message, "the refusal must say something")
  assert.equal(message.message, "Choose an account, a model and an agent for this conversation, then send again.")
  assert.doesNotMatch(
    message.message ?? "",
    /invalid_model_choice|model_choice_mismatch|modelChoice|driverId|harnessId|connectionId/u,
    "the person reads plain words, not the server's error code",
  )
}

test("L2-A: an annotation whose binding has no driver is refused here, in plain words, and keeps its chips", async () => {
  const { driverId: _driverId, ...withoutDriver } = COMPOSER_MODEL_CHOICE
  for (const isRunningAgent of [false, true]) {
    const h = harness({ isRunningAgent, selectedModelChoice: withoutDriver as never })
    expectRefusedLocally(h, await h.submit())
  }
})

test("L2-A: an annotation whose binding names another model than the selected one is refused here and keeps its chips", async () => {
  for (const isRunningAgent of [false, true]) {
    const h = harness({
      isRunningAgent,
      selectedModelChoice: { ...COMPOSER_MODEL_CHOICE, modelId: "claude-opus-5" } as never,
    })
    expectRefusedLocally(h, await h.submit())
  }
})

test("L2-A: the composer and the annotation accept and refuse exactly the same bindings", async () => {
  const cases: Array<{ name: string; selected: string; choice: Record<string, unknown> | undefined; sendable: boolean }> = [
    { name: "exact binding", selected: COMPOSER_SELECTED_MODEL_ID, choice: { ...COMPOSER_MODEL_CHOICE }, sendable: true },
    { name: "no driver", selected: COMPOSER_SELECTED_MODEL_ID,
      choice: { connectionId: COMPOSER_MODEL_CHOICE.connectionId, modelId: "claude-sonnet-5", harnessId: "claude-code" }, sendable: false },
    { name: "another model", selected: COMPOSER_SELECTED_MODEL_ID,
      choice: { ...COMPOSER_MODEL_CHOICE, modelId: "claude-opus-5" }, sendable: false },
    { name: "another driver", selected: COMPOSER_SELECTED_MODEL_ID,
      choice: { ...COMPOSER_MODEL_CHOICE, driverId: "openai" }, sendable: false },
    { name: "no harness", selected: COMPOSER_SELECTED_MODEL_ID,
      choice: { connectionId: COMPOSER_MODEL_CHOICE.connectionId, driverId: "anthropic", modelId: "claude-sonnet-5" }, sendable: false },
    { name: "no account", selected: COMPOSER_SELECTED_MODEL_ID,
      choice: { driverId: "anthropic", modelId: "claude-sonnet-5", harnessId: "claude-code" }, sendable: false },
    { name: "blank account", selected: COMPOSER_SELECTED_MODEL_ID,
      choice: { ...COMPOSER_MODEL_CHOICE, connectionId: "   " }, sendable: false },
    { name: "unqualified selected model", selected: "claude-sonnet-5",
      choice: { ...COMPOSER_MODEL_CHOICE }, sendable: false },
    { name: "no binding at all", selected: COMPOSER_SELECTED_MODEL_ID, choice: undefined, sendable: false },
  ]
  for (const entry of cases) {
    const composer = buildAgentChatSubmitDraftPlan({
      buildDraftId: () => "composer-draft",
      chat: {
        agentPrompt: "Fix the header",
        attachmentBatchId: "batch-1",
        chatModelOptions: [],
        isRunningAgent: false,
        pendingChatAttachments: [],
        selectedChatModelId: entry.selected,
      },
      conversationId: "conversation-a",
      desktopModeEnabled: true,
      now: () => "2026-09-22T10:00:00.000Z",
      selectedChatModel: null,
      selectedModelChoice: entry.choice as never,
      selectedChatModelIntelligence: "medium" as never,
    })
    const annotation = await harness({
      selectedChatModelId: entry.selected,
      selectedModelChoice: entry.choice as never,
    }).submit()
    assert.equal(composer.kind === "ready", entry.sendable, `composer, ${entry.name}`)
    assert.equal(annotation.accepted, entry.sendable, `annotation, ${entry.name}`)
  }
})
