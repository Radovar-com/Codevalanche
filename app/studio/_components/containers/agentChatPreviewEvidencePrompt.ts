import { agentChatModelChoiceBindsSelection } from "./agentChatRunRouteSelection.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheAgentDefaultChoiceCodec.ts"
import type { CodevalancheAgentDefaultChoice, CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { canonicalizeCodevalancheAgentPersistedJson } from "../../../../lib/agent/codevalancheAgentPersistedJson.ts"
import { applyCodevalanchePreviewAnnotationImageOmission } from "../../../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { StudioAction, StudioChatPendingAttachment, StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import {
  buildAgentChatQueuedRunPromptDraftWithPermission,
  formatAgentChatQueuedPromptLimitMessage,
  isAgentChatHeldQueuedPrompt,
  STUDIO_CHAT_QUEUED_PROMPT_LIMIT,
} from "./agentChatQueuedPromptOperations.ts"
import {
  enqueueAgentChatQueuedPromptDurably,
  subscribeAgentChatQueueSnapshotObservations,
  type AgentChatDurableEnqueueResult,
} from "./agentChatQueueAuthorityClient.ts"
import {
  STUDIO_CHAT_ATTACHMENT_MAX_COUNT,
  buildStudioChatAttachmentBatchId,
  formatUnsupportedStudioChatAttachmentMessage,
  resolveStudioChatAttachmentMimeType,
} from "./studioChatAttachmentModel.ts"
import { localizeStudioChatAttachmentError } from "./studioChatAttachmentRejection.ts"
import type { StudioAgentRunContext } from "./useStudioRunController.ts"

import type { AgentChatPreviewEvidenceSubmission } from "./agentChatPreviewEvidenceSubmission.ts"

// The verdict type and its reader live next door, dependency-free, so a surface
// that only has to READ an outcome does not pull in the reducer, the attachment
// model and the queue operations (Lot D6, 18.8).
export type SubmitAgentChatPreviewEvidencePromptInput = {
  prompt: string
  attachmentFiles: File[]
  /**
   * Files already uploaded from the composer that travel in this same turn.
   * They share `attachmentBatchId`, and the new files are uploaded into that
   * batch, because a turn's attachments are one batch.
   */
  carriedAttachments?: readonly StudioChatPendingAttachment[]
  attachmentBatchId?: string
  hasBlockingActiveRun: boolean
  conversationId: string
  isRunningAgent: boolean
  /** Absent with the model on Automatic: the binding alone names the turn, as in the composer. */
  selectedChatModelId?: string
  selectedChatModelIntelligence: StudioChatPromptDraft["reasoningEffort"]
  /**
   * The conversation's selection-time binding — account (connection) × model ×
   * harness — exactly as the composer resolves it for its own turns.
   *
   * An annotation IS a new turn, so it needs the same binding. Without it the
   * draft reached `agentChatDesktopProtocolRunLifecycle.ts`, which copies the
   * run request's `modelChoice` from `draft.modelChoice` alone, so the POST
   * carried a provider id and nothing else and the server refused the run:
   * "The run has no complete account, model, and harness binding."
   * (`invalid_model_choice`, installed 0.2.7778, H100).
   */
  selectedModelChoice?: CodevalancheRunModelChoice
  /**
   * The native permission profile this turn runs under. Codex, Claude Code and
   * ZCode runs are refused without one, and admission never invents a default.
   */
  nativePermission?: StudioChatPromptDraft["nativePermission"]
  requestedMode: StudioChatPromptDraft["mode"]
  workspaceRevision: string
  supportsAttachmentsModel: (modelId: string) => boolean
  buildDraftId: () => string
  now: () => string
  uploadTransientChatAttachmentFile: (
    file: File,
    batchId: string,
  ) => Promise<StudioChatPendingAttachment>
  getActiveRunContext: () => StudioAgentRunContext
  setError: (message: string | null) => void
  /**
   * No longer used here: the queued path used to show a row that lived only in
   * this page (`chat/addQueuedPrompt`), which nobody sent and the next queue
   * snapshot erased. Kept in the type because the container still passes it.
   */
  dispatch: (action: StudioAction) => void
  /** Read the waiting rows before uploading so a full queue can refuse the turn. */
  readQueuedPrompts: () => StudioChatRunPromptDraft[]
  /**
   * The composer's own durable queue door (`queueAuthority.enqueue(draft,
   * "back")`): resolves true when the queue took the draft, false when it
   * refused it, and throws when nobody can say (`AgentChatQueueOutcomeUnknownError`).
   * Without it the helper uses the same server contract itself
   * (`enqueueAgentChatQueuedPromptDurably`), under the same request identity.
   */
  enqueueQueuedPrompt?: (draft: StudioChatRunPromptDraft) => Promise<boolean>
  /**
   * Starts the turn and REPORTS whether it was admitted. A callback that
   * resolves to nothing is read as "not admitted": the container's wrapper used
   * to resolve to `void` whether the authority and the materialization accepted
   * the draft or refused it (18.8).
   */
  runDraft: (
    draft: StudioChatRunPromptDraft,
    runContext: StudioAgentRunContext,
  ) => Promise<{ started: boolean } | void> | { started: boolean } | void
}

/**
 * What actually happened to the evidence turn.
 *
 * A refusal means nothing was sent, so the surface that raised it keeps the
 * person's message and chips instead of retiring a turn that never happened.
 */
export async function submitAgentChatPreviewEvidencePrompt(
  input: SubmitAgentChatPreviewEvidencePromptInput,
): Promise<AgentChatPreviewEvidenceSubmission> {
  if (input.hasBlockingActiveRun) {
    input.setError(studioT("studio.queue.conversationBusy"))
    return { accepted: false, reason: "conversation_busy" }
  }
  // One gate, before anything is uploaded, queued or sent: a turn with no
  // complete account × model × agent selection cannot run, so it is refused
  // here in words a person can act on rather than sent and bounced by the
  // server with its own error code (H100).
  //
  // RETIRED HERE (lane L2-A): the annotation's own, weaker gate
  // (`agentChatDraftHasExactModelChoice`: account, model and agent present).
  // It let through a binding with no driver, or one left over from a model the
  // person had since changed; the composer and the server refuse both. This is
  // now the composer's check itself, not a copy of it.
  const selection = readPreviewEvidenceModel(input)
  if (!selection) {
    input.setError(studioT("studio.previewAnnotation.turn.modelBinding"))
    return { accepted: false, reason: "model_binding_incomplete" }
  }
  const readyAttachmentFiles = input.attachmentFiles.filter((file) => resolveStudioChatAttachmentMimeType(file) !== null)
  if (input.attachmentFiles.length > 0 && readyAttachmentFiles.length === 0) {
    input.setError(localizeStudioChatAttachmentError(formatUnsupportedStudioChatAttachmentMessage(input.attachmentFiles)))
    return { accepted: false, reason: "attachments_unsupported" }
  }
  // The composer's files added for THIS message travel with it, during a run
  // too (the caller leaves out the running turn's own files:
  // `selectAgentChatFollowUpAttachments`, as the composer's queued follow-ups
  // do). RETIRED HERE: dropping every composer file while a run was going, on
  // the belief that they all belonged to the running turn -- an annotation
  // sent mid-run with four screenshots queued the words and the chip, and the
  // screenshots stayed in the composer, never sent (owner, 12 Nov 2026).
  //
  // A file that failed, is still uploading or sits in another batch would be
  // left behind: nothing is sent and the person is told, as the composer's
  // own send does (9 Oct 2026: never the words without the images).
  const carriedCandidates = input.carriedAttachments ?? []
  const failedCarried = carriedCandidates.filter((attachment) => attachment.status === "error").length
  if (failedCarried > 0) {
    input.setError(studioT("studio.composer.submit.attachmentsFailed", { count: failedCarried }))
    return { accepted: false, reason: "attachments_not_ready" }
  }
  const carriedAttachments = carriedCandidates.filter((attachment) => attachment.status === "ready" && attachment.id)
  if (carriedAttachments.length !== carriedCandidates.length
    || new Set(carriedAttachments.map((attachment) => attachment.batchId)).size > 1) {
    return { accepted: false, reason: "attachments_not_ready" }
  }
  // A model that cannot receive an image still gets the annotation. The selector and the source
  // context - the part it can act on - live in the prompt, not in the screenshot, so dropping the
  // image costs context rather than the whole feature. The lines naming the dropped pictures go
  // with them, and no sentence is written in their place (#160: the turn is the person's words
  // and the element data, nothing of Codevalanche's).
  // Automatic takes files, as in the composer: the agent opens them itself.
  const modelReceivesAttachments = selection.modelId === undefined || input.supportsAttachmentsModel(selection.modelId)
  if (carriedAttachments.length > 0 && !modelReceivesAttachments) {
    // Files the person attached are theirs: never dropped without a word.
    input.setError(studioT("studio.previewAnnotation.turn.attachmentsNotReadable"))
    return { accepted: false, reason: "attachments_unsupported" }
  }
  const sendableAttachmentFiles = modelReceivesAttachments ? readyAttachmentFiles : []
  const droppedAttachmentCount = readyAttachmentFiles.length - sendableAttachmentFiles.length
  const promptBody = droppedAttachmentCount > 0
    ? applyCodevalanchePreviewAnnotationImageOmission(input.prompt)
    : input.prompt
  // RETIRED HERE (lot E, E2): "a message with pictures can't wait in line"
  // (`images_while_running`). Annotation pictures are taken by default
  // (Settings > Browser > Annotation screenshots: "always"), so every
  // annotation sent while the agent worked was refused, with its only sentence
  // in the chat header, far from the composer: to the person, nothing happened
  // (installed 0.2.7821). The server's queue carries ready attachments to the
  // run it starts (`workspacePromptQueueDispatchPreparation.ts`), so the
  // pictures now wait in line with the words.
  if (input.isRunningAgent) {
    return await queueAgentChatPreviewEvidenceTurn(input, { selection, promptBody, files: sendableAttachmentFiles, carried: carriedAttachments })
  }
  const upload = await uploadPreviewEvidenceAttachments({
    files: sendableAttachmentFiles,
    carried: carriedAttachments,
    // The files' own batch: the turn's attachments are one batch.
    attachmentBatchId: carriedAttachments[0]?.batchId ?? undefined,
    uploadTransientChatAttachmentFile: input.uploadTransientChatAttachmentFile,
    setError: input.setError,
  })
  if (!upload) return { accepted: false, reason: "attachment_upload_failed" }
  // The model receives the whole evidence prompt, and so does the turn's
  // display text: a native harness (Codex, Claude Code, ...) is given the
  // display text as the turn itself (the run's `displayPrompt`), and the
  // transcript records it. The person still sees the short form: the
  // transcript row reads an annotation prompt back as the words and one chip
  // per element (`formatStudioChatPromptForDisplay`).
  //
  // RETIRED HERE (lane FX, 2026-09-25): a shorter display body on the draft.
  // The desktop run sent it to the harness, so an annotation's agent got the
  // words and the chip labels and no page, route, selector or source file.
  const draft: StudioChatRunPromptDraft = {
    id: input.buildDraftId(),
    conversationId: input.conversationId,
    body: promptBody,
    displayBody: promptBody,
    createdAt: input.now(),
    workspaceRevision: input.workspaceRevision,
    attachments: upload.attachments,
    // The whole binding travels ON the draft, because that is where every
    // route — the immediate run and the queued claim alike — reads it from.
    ...selection,
    ...(input.nativePermission ? { nativePermission: input.nativePermission } : {}),
    reasoningEffort: input.selectedChatModelIntelligence,
    mode: input.requestedMode,
    attachmentBatchId: upload.attachmentBatchId,
  }
  // AWAIT the start. Firing it and returning `true` is how a refused authority
  // or a blocked route retired the person's words with nothing running (18.8).
  const start = await input.runDraft(draft, input.getActiveRunContext())
  if (!start || start.started !== true) return { accepted: false, reason: "not_started" }
  return { accepted: true, admitted: "started", turnId: draft.id }
}

type PreviewEvidenceModel =
  | { modelId: string; modelChoice: NonNullable<StudioChatPromptDraft["modelChoice"]> }
  | { modelId?: never; modelChoice: CodevalancheAgentDefaultChoice }

/**
 * What the turn runs on, or null when the selection cannot run: the exact
 * account × model × agent, or the agent's own Automatic, which names no model
 * and no reasoning effort (the composer's rule, `buildAgentChatSubmitDraftPlan`).
 */
function readPreviewEvidenceModel(
  input: Pick<SubmitAgentChatPreviewEvidencePromptInput, "selectedChatModelId" | "selectedModelChoice" | "selectedChatModelIntelligence">,
): PreviewEvidenceModel | null {
  const { selectedChatModelId: modelId, selectedModelChoice: modelChoice } = input
  if (isCodevalancheAgentDefaultRunChoice(modelChoice)) {
    const automatic = decodeCodevalancheAgentDefaultChoice(modelChoice)
    return automatic && !modelId && input.selectedChatModelIntelligence === null ? { modelChoice: automatic } : null
  }
  return modelId && modelChoice && agentChatModelChoiceBindsSelection({ selectedModelId: modelId, modelChoice })
    ? { modelId, modelChoice }
    : null
}

/**
 * A queued turn whose answer nobody could confirm, per conversation. Sending
 * the SAME turn again sends this very draft — same identity, same bytes — so
 * the queue answers from its record instead of adding a second row (the
 * composer's rule, lane L2-A round 5).
 *
 * THE SAME TURN, NOT THE SAME WORDS (external review, lot E). The draft is
 * sent again only when everything that defines the turn is identical: the
 * words, each picture's bytes (SHA-256, in order), the model binding, the
 * reasoning effort, the mode, the permission, the workspace and the
 * conversation. Matching on the words alone sent the OLD picture, model or
 * permission when the person had changed one and sent the same words again.
 * A changed turn is a new turn with a new identity, and the kept draft is
 * forgotten; so is a kept draft a queue snapshot of its conversation shows
 * (it landed).
 *
 * Lot F — F1 (audit A2): ONLY A SNAPSHOT THAT HOLDS THE DRAFT ENDS THE WAIT.
 * RETIRED HERE: forgetting it on any snapshot of the conversation ("it is not
 * there"). Snapshots are published by reads that may have started BEFORE the
 * draft was sent -- another message's durable enqueue, a settlement's or Stop's
 * answer, the queue view's own reads -- and such a read shows no row for a
 * message that did not exist yet. The draft was forgotten, the person's second
 * send carried a new identity, and a message the server had taken was queued a
 * second time. Absence answers nothing; sending the kept draft again is always
 * safe, because the queue answers the same identity from its record.
 */
type UnconfirmedQueuedPreviewEvidenceTurn = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly fingerprint: string
  readonly draft: StudioChatRunPromptDraft
}

const unconfirmedQueuedPreviewEvidenceTurns = new Map<string, UnconfirmedQueuedPreviewEvidenceTurn>()
let stopWatchingUnconfirmedQueuedPreviewEvidenceTurns: (() => void) | null = null

function rememberUnconfirmedQueuedPreviewEvidenceTurn(key: string, turn: UnconfirmedQueuedPreviewEvidenceTurn) {
  unconfirmedQueuedPreviewEvidenceTurns.set(key, turn)
  stopWatchingUnconfirmedQueuedPreviewEvidenceTurns ??= subscribeAgentChatQueueSnapshotObservations((observation) => {
    for (const [rememberedKey, remembered] of unconfirmedQueuedPreviewEvidenceTurns) {
      if (remembered.workspaceId !== observation.workspaceId || remembered.conversationId !== observation.conversationId) continue
      // Lot F — F1 (audit A2): the queue answered for THIS draft: it landed, and
      // a later send is a new turn. A snapshot without it may predate it.
      const snapshot = observation.snapshot
      const holders = [...(snapshot?.rows ?? []), ...(snapshot?.claims ?? []), ...(snapshot?.steering ?? [])]
      if (!holders.some((row) => row?.payload?.id === remembered.draft.id)) continue
      forgetUnconfirmedQueuedPreviewEvidenceTurn(rememberedKey)
    }
  })
}

function forgetUnconfirmedQueuedPreviewEvidenceTurn(key: string) {
  unconfirmedQueuedPreviewEvidenceTurns.delete(key)
  if (unconfirmedQueuedPreviewEvidenceTurns.size === 0 && stopWatchingUnconfirmedQueuedPreviewEvidenceTurns) {
    stopWatchingUnconfirmedQueuedPreviewEvidenceTurns()
    stopWatchingUnconfirmedQueuedPreviewEvidenceTurns = null
  }
}

/** Everything that defines a queued turn, as one comparable string. */
async function fingerprintQueuedPreviewEvidenceTurn(input: {
  workspaceId: string
  conversationId: string
  promptBody: string
  files: readonly File[]
  carried: readonly StudioChatPendingAttachment[]
  submission: SubmitAgentChatPreviewEvidencePromptInput
}): Promise<string> {
  const choice = input.submission.selectedModelChoice
  return canonicalizeCodevalancheAgentPersistedJson({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    body: input.promptBody,
    pictures: await Promise.all(input.files.map(digestPreviewEvidenceFile)),
    // The composer's files of the turn, by their stored identity.
    files: input.carried.map((attachment) => `${attachment.batchId}/${attachment.id}`),
    modelId: input.submission.selectedChatModelId ?? null,
    modelChoice: choice
      ? {
          connectionId: choice.connectionId ?? null,
          driverId: choice.driverId ?? null,
          modelId: choice.modelId ?? null,
          harnessId: choice.harnessId ?? null,
        }
      : null,
    reasoningEffort: input.submission.selectedChatModelIntelligence ?? null,
    mode: input.submission.requestedMode,
    permission: input.submission.nativePermission ?? null,
  })
}

/** A picture's identity is its bytes: SHA-256 where the page has WebCrypto. */
async function digestPreviewEvidenceFile(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes))
    return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
  }
  // A page without WebCrypto (not a secure context): FNV-1a over the bytes, and their count.
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, "0")}:${bytes.length}`
}

/**
 * THE TURN WAITS IN THE DURABLE QUEUE (lot E, E2 — B2).
 *
 * RETIRED HERE: the row that lived only in this page. It was written with
 * `chat/addQueuedPrompt` and reported `durable: false`; nobody ever sent it —
 * the viewer drain that used to was retired on 17 Sep (`1024e1088`) — and the
 * next queue snapshot replaced the list and erased it, after the composer had
 * already cleared the chips and the words as sent.
 *
 * Now the turn joins the server's queue in the composer's own capture format
 * (`buildAgentChatQueuedRunPromptDraftWithPermission`: version 2, the permission
 * stated even when it is null — the queue refuses a permission without it) and
 * is reported `queued` only once the queue took it. It then runs after the
 * current run, like any queued follow-up. A refusal keeps the message and the
 * chips and says why; an answer nobody can confirm keeps them too and
 * remembers the draft, so sending it again cannot queue it twice.
 */
async function queueAgentChatPreviewEvidenceTurn(
  input: SubmitAgentChatPreviewEvidencePromptInput,
  turn: { selection: PreviewEvidenceModel; promptBody: string; files: File[]; carried: readonly StudioChatPendingAttachment[] },
): Promise<AgentChatPreviewEvidenceSubmission> {
  // The rows the person sees still waiting (the held Sending / Sent row is no
  // longer in the queue), read before anything is uploaded.
  const waitingRowCount = input.readQueuedPrompts().filter((prompt) => !isAgentChatHeldQueuedPrompt(prompt)).length
  if (waitingRowCount >= STUDIO_CHAT_QUEUED_PROMPT_LIMIT) {
    return refuseQueuedPreviewEvidenceTurn(input, "queue_full", formatAgentChatQueuedPromptLimitMessage())
  }
  const runContext = input.getActiveRunContext() as Partial<StudioAgentRunContext> | undefined
  const workspaceId = typeof runContext?.workspaceId === "string" ? runContext.workspaceId : ""
  // The queue view's own scope rule (the container scopes it `conversationId || "default"`).
  const queueConversationId = input.conversationId || "default"
  const memoryKey = `${workspaceId}\u0000${queueConversationId}`
  const fingerprint = await fingerprintQueuedPreviewEvidenceTurn({
    workspaceId, conversationId: queueConversationId, promptBody: turn.promptBody, files: turn.files, submission: input,
    carried: turn.carried,
  })
  const remembered = unconfirmedQueuedPreviewEvidenceTurns.get(memoryKey)
  let draft: StudioChatRunPromptDraft
  let uploadedNow: StudioChatPendingAttachment[] = []
  if (remembered && remembered.fingerprint === fingerprint) {
    draft = remembered.draft
  } else {
    // A changed turn is a new turn: the kept draft is not this one.
    if (remembered) forgetUnconfirmedQueuedPreviewEvidenceTurn(memoryKey)
    // The composer's files of this message travel with it, and the pictures
    // join their batch: the queue runs a row only when every file is in the
    // row's one batch. Without such files the pictures get a batch of their own.
    const upload = await uploadPreviewEvidenceAttachments({
      files: turn.files,
      carried: turn.carried,
      attachmentBatchId: turn.carried[0]?.batchId,
      uploadTransientChatAttachmentFile: input.uploadTransientChatAttachmentFile,
      setError: input.setError,
    })
    if (!upload) return { accepted: false, reason: "attachment_upload_failed" }
    // Only the pictures uploaded now: the composer's own files keep their previews.
    const carriedIds = new Set(turn.carried.map((attachment) => attachment.localId))
    uploadedNow = upload.attachments.filter((attachment) => !carriedIds.has(attachment.localId))
    draft = buildQueuedPreviewEvidenceDraft(input, turn.selection, turn.promptBody, upload)
  }
  const outcome = await enqueueQueuedPreviewEvidenceDraft(input, draft, workspaceId, queueConversationId)
  if (outcome.status === "admitted") {
    forgetUnconfirmedQueuedPreviewEvidenceTurn(memoryKey)
    input.setError(null)
    return { accepted: true, admitted: "queued", durable: true, turnId: draft.id }
  }
  if (outcome.status === "unknown") {
    rememberUnconfirmedQueuedPreviewEvidenceTurn(memoryKey, { workspaceId, conversationId: queueConversationId, fingerprint, draft })
    return refuseQueuedPreviewEvidenceTurn(input, "queue_outcome_unknown", studioT("studio.previewAnnotation.turn.queueUnconfirmed"))
  }
  forgetUnconfirmedQueuedPreviewEvidenceTurn(memoryKey)
  for (const attachment of uploadedNow) {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl)
  }
  return outcome.reason === "queue_full"
    ? refuseQueuedPreviewEvidenceTurn(input, "queue_full", formatAgentChatQueuedPromptLimitMessage())
    : refuseQueuedPreviewEvidenceTurn(input, "queue_refused", studioT("studio.previewAnnotation.turn.notQueued"))
}

function buildQueuedPreviewEvidenceDraft(
  input: SubmitAgentChatPreviewEvidencePromptInput,
  selection: PreviewEvidenceModel,
  promptBody: string,
  upload: { attachments: StudioChatPendingAttachment[]; attachmentBatchId?: string },
): StudioChatRunPromptDraft {
  return {
    ...buildAgentChatQueuedRunPromptDraftWithPermission({
      id: input.buildDraftId(),
      conversationId: input.conversationId,
      body: promptBody,
      createdAt: input.now(),
      workspaceRevision: input.workspaceRevision,
      ...selection,
      reasoningEffort: input.selectedChatModelIntelligence,
      mode: input.requestedMode,
      attachments: upload.attachments,
      attachmentBatchId: upload.attachmentBatchId,
      nativePermission: input.nativePermission ?? null,
    }),
    // The whole evidence prompt, as on a started turn; the transcript and the
    // queue list read it back as the words and one chip per element.
    displayBody: promptBody,
  }
}

async function enqueueQueuedPreviewEvidenceDraft(
  input: SubmitAgentChatPreviewEvidencePromptInput,
  draft: StudioChatRunPromptDraft,
  workspaceId: string,
  conversationId: string,
): Promise<AgentChatDurableEnqueueResult> {
  if (input.enqueueQueuedPrompt) {
    try {
      return await input.enqueueQueuedPrompt(draft)
        ? { status: "admitted" }
        : { status: "refused", reason: "queue_refused" }
    } catch {
      // The composer's door throws only when nobody can say whether the queue
      // took it (`AgentChatQueueOutcomeUnknownError`); nothing else is better known.
      return { status: "unknown" }
    }
  }
  // Without a workspace there is no queue to ask: nothing was sent.
  if (!workspaceId) return { status: "refused", reason: "queue_scope_unknown" }
  return enqueueAgentChatQueuedPromptDurably({ workspaceId, conversationId, draft })
    .catch((): AgentChatDurableEnqueueResult => ({ status: "unknown" }))
}

function refuseQueuedPreviewEvidenceTurn(
  input: Pick<SubmitAgentChatPreviewEvidencePromptInput, "setError">,
  reason: "queue_full" | "queue_refused" | "queue_outcome_unknown",
  message: string,
): AgentChatPreviewEvidenceSubmission {
  input.setError(message)
  return { accepted: false, reason, message }
}

async function uploadPreviewEvidenceAttachments(input: {
  files: File[]
  carried: readonly StudioChatPendingAttachment[]
  attachmentBatchId?: string
  uploadTransientChatAttachmentFile: (
    file: File,
    batchId: string,
  ) => Promise<StudioChatPendingAttachment>
  setError: (message: string | null) => void
}): Promise<{
  attachments: StudioChatPendingAttachment[]
  attachmentBatchId?: string
} | null> {
  if (input.files.length === 0 && input.carried.length === 0) {
    return { attachments: [] }
  }
  const attachmentBatchId = input.attachmentBatchId?.trim() || buildStudioChatAttachmentBatchId()
  const attachments: StudioChatPendingAttachment[] = [...input.carried]
  const uploaded: StudioChatPendingAttachment[] = []
  try {
    for (const file of input.files.slice(0, Math.max(0, STUDIO_CHAT_ATTACHMENT_MAX_COUNT - attachments.length))) {
      const attachment = await input.uploadTransientChatAttachmentFile(file, attachmentBatchId)
      uploaded.push(attachment)
      attachments.push(attachment)
    }
  } catch (uploadError) {
    for (const attachment of uploaded) {
      if (attachment.previewUrl) {
        URL.revokeObjectURL(attachment.previewUrl)
      }
    }
    // The upload prepares each file first, and the attachment model fails with a key (#194).
    input.setError(uploadError instanceof Error ? localizeStudioChatAttachmentError(uploadError.message) : studioT("studio.previewAnnotation.turn.uploadFailed"))
    return null
  }
  return { attachments, attachmentBatchId }
}
