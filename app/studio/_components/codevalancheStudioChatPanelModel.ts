import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { StudioChatLocalEntry } from "@/app/studio/_state/studioReducer"
import type { ChatModelIntelligenceLevel } from "./codevalancheChatModelPolicy.ts"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceConversationReport,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheAgentStudioRunHistoryItem } from "@/lib/agent/codevalancheAgentStudioProjection.ts"
import { formatCodevalancheAgentRunResponseBody } from "../../../lib/codevalanche/workspace/workspaceAgentResponsePresentation.ts"
import { CODEVALANCHE_READABLE_ASSISTANT_BODY_PREFIXES } from "../../../lib/localization/codevalancheRunStatusCopy.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

export const ATTACHMENT_PREVIEW_MIN_ZOOM = 0.5
export const ATTACHMENT_PREVIEW_MAX_ZOOM = 2
export const ATTACHMENT_PREVIEW_ZOOM_STEP = 0.25

export type CodevalancheStudioChatRunMetadata = {
  id: string
  durationMs: number | null
  status: string
  /** Plan in chat 2.3: the last plan this run published, folded under its "Worked for" line. */
  tasks?: CodevalancheAgentStudioRunHistoryItem["tasks"]
}

/**
 * Local assistant entries have no durable workspace run when Codex or Claude
 * owns execution. Their only safe history association is the explicit runId;
 * never infer one from recency or a matching conversation label.
 */
export function resolveCodevalancheStudioLocalAssistantRun(input: {
  localEntry: Pick<StudioChatLocalEntry, "runId">
  workspaceRuns: readonly CodevalancheWorkspaceAgentLoopRun[]
  desktopRunHistory: readonly CodevalancheAgentStudioRunHistoryItem[]
}): {
  agentRun: CodevalancheStudioChatRunMetadata | null
  workspaceRun: CodevalancheWorkspaceAgentLoopRun | null
} {
  const runId = input.localEntry.runId?.trim()
  if (!runId) return { agentRun: null, workspaceRun: null }
  const workspaceRun = input.workspaceRuns.find((run) => run.id === runId) || null
  const desktopRun = input.desktopRunHistory.find((run) => run.runId === runId) || null
  if (desktopRun) {
    return {
      agentRun: {
        id: desktopRun.runId,
        durationMs: desktopRun.durationMs,
        status: desktopRun.status,
        tasks: desktopRun.tasks,
      },
      workspaceRun,
    }
  }
  return {
    agentRun: workspaceRun
      ? { id: workspaceRun.id, durationMs: workspaceRun.durationMs, status: workspaceRun.status }
      : null,
    workspaceRun,
  }
}

/**
 * Durable assistant transcript entries are written by both the workspace loop
 * and native harnesses.  The latter have no workspace-loop record, so looking
 * only there drops their terminal timing after a refresh.  Associate only by
 * the entry's explicit run identity; recency is not evidence.
 */
export function resolveCodevalancheStudioConversationAssistantRun(input: {
  entry: { id: string; relatedId: string | null }
  workspaceRuns: readonly CodevalancheWorkspaceAgentLoopRun[]
  desktopRunHistory: readonly CodevalancheAgentStudioRunHistoryItem[]
}): {
  agentRun: CodevalancheStudioChatRunMetadata | null
  workspaceRun: CodevalancheWorkspaceAgentLoopRun | null
} {
  const relatedId = input.entry.relatedId?.trim() || ""
  const runId = relatedId.startsWith("agent-loop:")
    ? relatedId.slice("agent-loop:".length)
    : relatedId || (input.entry.id.startsWith("agent-loop:")
      ? input.entry.id.slice("agent-loop:".length)
      : "")
  if (!runId) return { agentRun: null, workspaceRun: null }
  return resolveCodevalancheStudioLocalAssistantRun({
    localEntry: { runId } as Pick<StudioChatLocalEntry, "runId">,
    workspaceRuns: input.workspaceRuns,
    desktopRunHistory: input.desktopRunHistory,
  })
}

type CodevalancheStudioModelPreferenceSeed = {
  modelId: string
  reasoningEffort: ChatModelIntelligenceLevel | null
}

/**
 * Q22 — THE ONE RULE FOR THE MODEL A CONVERSATION OPENS ON.
 *
 * Measured on 0.2.7811 (25 Sep 2026): the model on "New task" varied — first
 * DeepSeek Flash, later 5.6 Luna — while the last conversation had used
 * 6 Astra, and a Side chat opened on DeepSeek Flash beside a conversation on
 * 5.6 Luna. Five places chose a model, in an order nobody could predict: a
 * stale composer draft of the Tasks home, the project's saved preference (the
 * server copy, and a local cache the draft page re-saved as "the last model
 * anywhere" every time it opened), the durable last choice only after both of
 * those were empty, and a pick made on the New task page itself was never
 * recorded as a choice at all.
 *
 * The rule, as Claude Code and Codex apply it:
 *
 *  1. A saved conversation opens on the model its composer draft holds, else
 *     on the model it recorded (owner, 2026-09-02: a conversation owns its
 *     model; choosing one in A never changes B).
 *  2. A New task the person already started writing keeps the model its draft
 *     holds.
 *  3. Otherwise — every fresh New task, a project's new chat, and a
 *     conversation with no model of its own such as a Side chat — the model
 *     the person CHOSE LAST, anywhere (a New task or a conversation).
 *  4. Otherwise nothing here: the composer's last rung selects the Settings
 *     default model when it can run, else the first model that can run
 *     (`resolveCodevalancheStudioDefaultRunnableModelId`).
 *
 * RETIRED HERE: the project's saved model preference as the first answer for
 * a New task, and the draft page's re-save of that cache as the app-wide last
 * choice. Neither was a choice the person made.
 *
 * `replacesRestoredDraftModel` tells the caller that the restored draft is an
 * untouched New task whose model is only what an earlier default left there,
 * so the model from this rule replaces it.
 */
export function resolveCodevalancheStudioConversationModelFallback(input: {
  isDraftConversation: boolean
  conversationModelId: string | null | undefined
  conversationReasoningEffort: ChatModelIntelligenceLevel | null | undefined
  /** The model the person chose last, anywhere (the app-wide last choice). */
  lastChosenModelPreference?: CodevalancheStudioModelPreferenceSeed | null
  /** The composer draft restored for this conversation, when there is one. */
  restoredDraft?: {
    modelId?: string | null
    body?: string | null
    references?: readonly unknown[] | null
    attachments?: readonly unknown[] | null
  } | null
}): CodevalancheStudioModelPreferenceSeed & { replacesRestoredDraftModel: boolean } {
  const lastChosen = input.lastChosenModelPreference?.modelId?.trim()
    ? { modelId: input.lastChosenModelPreference.modelId.trim(), reasoningEffort: input.lastChosenModelPreference.reasoningEffort ?? null }
    : null
  const restored = input.restoredDraft ?? null
  const restoredModelId = restored?.modelId?.trim() || ""
  if (!input.isDraftConversation) {
    const conversationModelId = input.conversationModelId?.trim() || ""
    if (conversationModelId) {
      return { modelId: conversationModelId, reasoningEffort: input.conversationReasoningEffort ?? null, replacesRestoredDraftModel: Boolean(restored && !restoredModelId) }
    }
    if (lastChosen) return { ...lastChosen, replacesRestoredDraftModel: Boolean(restored && !restoredModelId) }
    return { modelId: "", reasoningEffort: null, replacesRestoredDraftModel: false }
  }
  const startedWriting = Boolean(restored && (
    (restored.body ?? "").trim().length > 0
    || (restored.references?.length ?? 0) > 0
    || (restored.attachments?.length ?? 0) > 0
  ))
  if (startedWriting && restoredModelId) {
    return { modelId: restoredModelId, reasoningEffort: null, replacesRestoredDraftModel: false }
  }
  if (lastChosen) return { ...lastChosen, replacesRestoredDraftModel: Boolean(restored) }
  // Nothing chosen yet: an untouched draft keeps no model of its own, so the
  // composer's last rung (Settings default, else the first runnable) decides.
  return { modelId: "", reasoningEffort: null, replacesRestoredDraftModel: Boolean(restored && restoredModelId) }
}

export function isReadableCodevalancheDesktopAssistantConversationEntry(body: string): boolean {
  return CODEVALANCHE_READABLE_ASSISTANT_BODY_PREFIXES.some((prefix) => body.startsWith(prefix))
}

export function projectCodevalancheStudioChangedFileEvidence<TFile, TDiff>(input: {
  readableAssistant: boolean
  relatedRunId: string | null
  /**
   * The run the LATEST REVIEW belongs to, or null when that cannot be
   * established.
   *
   * This used to be `newestRunId` — the newest run in the conversation — on the
   * assumption that the workspace latest review must be about it. It is not:
   * buildWorkspaceLatestReviewCompare is scoped to the WORKSPACE, so in a
   * project with more than one conversation the newest run in the one being
   * read and the run the latest review describes are routinely different. The
   * card then swapped in another conversation's files, under this run's id,
   * with live Accept/Reject bound to them.
   */
  latestReviewRunId: string | null
  entryChangedPaths: readonly string[]
  entryChangedFiles: readonly TFile[]
  entryChangedFileDiffs: readonly TDiff[]
  latestRunChangedPaths: readonly string[]
  latestReviewFileDiffs: readonly TDiff[]
  latestReviewSnapshotId: string | null
}): {
  changedPaths: string[]
  changedFiles: TFile[]
  changedFileDiffs: TDiff[]
  reviewSnapshotId: string | null
} {
  const useLatestReview = Boolean(
    input.relatedRunId &&
    input.relatedRunId === input.latestReviewRunId &&
    input.latestReviewSnapshotId,
  )
  // A readable (runtime-written) assistant row used to have its own file
  // evidence zeroed unless it was the latest-review run. The reason was the
  // diff behind `entryChangedPaths`: the desktop readers diffed the WHOLE
  // working tree against HEAD, so every turn after the first edit — a pure
  // question included — carried the same cumulative file list, and hiding it
  // was the lesser evil. The readers now diff only what the run itself
  // changed (`_runtimeWorkspaceDiff.ts`), so the entry's own paths are the
  // truth about that turn and stay under the message that produced them
  // (owner, 2026-09-08: the card must persist with its response, not float
  // under whichever response is latest). An empty list renders nothing.
  return {
    changedPaths: useLatestReview
      ? [...input.latestRunChangedPaths]
      : [...input.entryChangedPaths],
    changedFiles: [...input.entryChangedFiles],
    changedFileDiffs: useLatestReview
      ? [...input.latestReviewFileDiffs]
      : [...input.entryChangedFileDiffs],
    reviewSnapshotId: useLatestReview ? input.latestReviewSnapshotId : null,
  }
}

export function formatLatestAgentRunChatBody(run: CodevalancheWorkspaceAgentLoopRun) {
  return formatCodevalancheAgentRunResponseBody(run)
}

export function isVisibleChatConversationEntry(entry: CodevalancheWorkspaceConversationReport["entries"][number]) {
  if (entry.kind !== "user" && entry.kind !== "agent") {
    return false
  }
  return !isInternalChatTimelineEntryTitle(entry.title)
}

export function isVisibleStudioChatLocalEntry(entry: Pick<StudioChatLocalEntry, "title">) {
  return !isInternalChatTimelineEntryTitle(entry.title)
}

/**
 * The engine leaves bookkeeping rows out itself, by their source. These titles
 * are read only for rows an older version saved, which carry nothing else.
 */
function isInternalChatTimelineEntryTitle(title: string) {
  return title === "AI usage recorded" ||
    title === "Agent tool wrote files" ||
    title === "Context compacted"
}

export function buildChatMessageAttachments(input: {
  attachments: Array<{
    id?: string | null
    localId?: string | null
    batchId?: string | null
    fileName: string
    mimeType: string
    sizeBytes: number
    kind: "image" | "document"
    previewUrl?: string | null
    origin?: "user" | "agent" | null
    sourcePath?: string | null
    generatedImageId?: string | null
  }>
  workspaceId: string
}) {
  return input.attachments.map((attachment) => {
    // An agent-produced chip has no attachment-store id: its bytes are a file
    // in the project, served by the produced-asset route -- or, #200, an image
    // the model generated, served by the id the app kept it under.
    const storeUrl = attachment.origin === "agent" && attachment.generatedImageId
      ? buildGeneratedChatAttachmentPreviewUrl(input.workspaceId, attachment.generatedImageId)
      : attachment.origin === "agent"
      ? buildProducedChatAttachmentPreviewUrl(input.workspaceId, attachment.sourcePath)
      : buildStoredChatAttachmentPreviewUrl(input.workspaceId, attachment.id)
    return {
      id: attachment.id,
      localId: attachment.localId,
      batchId: attachment.batchId,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      kind: attachment.kind,
      ...(attachment.origin === "agent" && attachment.sourcePath ? { origin: "agent" as const, sourcePath: attachment.sourcePath } : {}),
      ...(attachment.origin === "agent" && attachment.generatedImageId ? { generatedImageId: attachment.generatedImageId } : {}),
      previewUrl: attachment.kind === "image"
        ? attachment.previewUrl || storeUrl
        : isPreviewableChatAttachmentMimeType(attachment.mimeType)
          ? attachment.previewUrl || storeUrl
        : null,
    }
  })
}

export function buildProducedChatAttachmentPreviewUrl(
  workspaceId: string,
  sourcePath?: string | null,
) {
  if (!workspaceId || !sourcePath) {
    return null
  }
  return `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/chat-attachments/produced", workspaceId)}?path=${encodeURIComponent(sourcePath)}`
}

/** #200: an image the model generated, by the id the app kept it under (never a path). */
export function buildGeneratedChatAttachmentPreviewUrl(
  workspaceId: string,
  generatedImageId?: string | null,
) {
  if (!workspaceId || !generatedImageId || !/^[0-9a-f]{64}$/u.test(generatedImageId)) {
    return null
  }
  return `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/chat-attachments/generated", workspaceId)}?id=${generatedImageId}`
}

function isPreviewableChatAttachmentMimeType(mimeType: string) {
  return mimeType === "text/plain" ||
    mimeType === "text/markdown" ||
    mimeType === "application/json" ||
    mimeType === "application/pdf" ||
    mimeType === "image/svg+xml" ||
    mimeType === "application/svg+xml"
}

function buildStoredChatAttachmentPreviewUrl(workspaceId: string, attachmentId?: string | null) {
  if (!workspaceId || !attachmentId) {
    return null
  }
  return `${codevalancheRoutePath("/api/codevalanche/workspaces/:param/chat-attachments", workspaceId)}?attachmentId=${encodeURIComponent(attachmentId)}`
}

/**
 * Should the composer offer to attach a file right now, and if not, why?
 *
 * Before 2026-08-06 the attach affordance consulted `selectedWorkspace` and
 * `isRunningAgent` only — never the model. Codevalanche offered "Add photos & files"
 * on every model, including the ones whose transport cannot read an attachment
 * at all, and the refusal arrived later at submit
 * (`agentChatSubmitDraftPlan.ts`) or at the server gate
 * (`workspaceAgentLoop.ts`). Both fail closed, so nothing unsafe happened — but
 * the user was invited to do something Codevalanche had already decided to refuse.
 *
 * The model answer comes from `supportsStudioChatAttachmentsModel`, the same
 * helper the submit gate uses, so the affordance and the refusal cannot
 * disagree. Reasons are ordered by which blocker the user must clear first.
 *
 * A RUNNING agent is not a blocker (owner, 7 Oct 2026). The refusal it used to
 * be left a pasted screenshot nowhere; a file added during a run now joins the
 * message sent next and travels with it through the queue.
 */
export type CodevalancheStudioComposerAttachmentAffordance = {
  readonly enabled: boolean
  /** User-facing reason, present exactly when `enabled` is false. */
  readonly disabledReason: string | null
}

export function resolveCodevalancheStudioComposerAttachmentAffordance(input: {
  hasSelectedWorkspace: boolean
  modelSupportsAttachments: boolean
  /** False when no model is chosen: "this model can't read" named a model that wasn't there. */
  hasSelectedModel?: boolean
}): CodevalancheStudioComposerAttachmentAffordance {
  if (!input.hasSelectedWorkspace) {
    return { enabled: false, disabledReason: studioT("studio.composer.slashCommandsSelectProject") }
  }
  if (input.hasSelectedModel === false) {
    return { enabled: false, disabledReason: studioT("studio.composer.attachmentsNeedModel") }
  }
  if (!input.modelSupportsAttachments) {
    return { enabled: false, disabledReason: studioT("studio.composer.attachmentsUnsupported") }
  }
  return { enabled: true, disabledReason: null }
}
