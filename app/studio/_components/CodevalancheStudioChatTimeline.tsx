"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { arcadeMessage } from "./CodevalancheArcadeMessageSlot"

import { CodevalancheVisualProofCard } from "./CodevalancheVisualProof"
import { useSentMessageEdit } from "./SentMessageEditor"
import { ClaudeResumeOrigin } from "./ClaudeResumeOrigin"

import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import {
  Check,
  Copy,
  GitBranch,
  ScreenShare,
} from "@/components/ui/icons"
import { useCodevalancheStudioAutoOpenLocalPreview } from "./codevalancheStudioAutoOpenLocalPreview.ts"
import { findCodevalancheStudioLocalPreviewUrl } from "./codevalancheStudioLocalPreviewUrl.ts"
import { isCodevalancheStudioLocalHttpLink, requestCodevalancheStudioBrowserOpen } from "./codevalancheStudioBrowserOpenRequest.ts"
import { browserPaneRecords } from "./video/recordingOffer.ts"
import { recordWords } from "./video/recordWords.ts"
import { Button } from "@/components/ui/button"
import { CodevalancheStudioReadAloud } from "./CodevalancheStudioReadAloud.tsx"
import { CodevalancheStudioMessageReactionButton, CodevalancheStudioMessageReactionChips, useMessageHasReactions } from "./CodevalancheStudioMessageReactions"
import { CodevalancheStudioProjectsAttentionBlock } from "./CodevalancheStudioProjectsAttentionBlock"
import type { ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import type { ProjectsAttentionMessageAnnotation } from "../../../lib/codevalanche/workspace/workspaceProjectsAttentionMessageAnnotation.ts"
import { isCodevalancheAttachmentOnlyTurnBody } from "@/lib/codevalanche/workspace/codevalanchePastedTextAttachment.ts"
import { stripCodevalancheVoiceTurnInstruction } from "@/lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { readCodevalancheAgentRunStatusCapabilities, readCodevalancheAgentRunStatusOutcome } from "@/lib/agent/codevalancheAgentRunStatusTable.ts"
import {
  deriveChatMessageStatusPresentation,
  type CodevalancheStudioChatMessageStatusPresentation,
} from "@/app/studio/_components/chatTimelineModel"
import type { CodevalancheStudioAgentLiveStatus } from "@/app/studio/_components/runningAgentProgressModel"
import type { CodevalancheStudioConversationTerminalVerdict } from "@/app/studio/_components/containers/codevalancheStudioConversationProjection"
import type {
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceAgentCoordinationFileDiff,
  CodevalancheWorkspaceAssistantFileChange,
  CodevalancheWorkspaceCompareResult,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import {
  DEFAULT_TRANSCRIPT_SURFACE_ID,
  buildScopedTranscriptAnchorId,
} from "@/app/studio/_components/transcript/markerResolution.ts"
import type { StudioComposerQuoteReference } from "./codevalancheStudioComposerReferenceModel"
import type { CodevalancheStudioAiReviewComment, CodevalancheStudioAiReviewCommentEditResult, CodevalancheStudioAiReviewCommentSaveResult, CodevalancheStudioHunkChoice } from "./containers/agentChatAiReviewDecisions"
import type { CodevalancheStudioUndoCardIdentity } from "./containers/agentChatUndoSelection"
import { buildRecoveryDeepLinkModel, RecoveryDeepLinks, RecoveryHunkSnapshotCard, getChangedFilesCardId, getRecoveryHunkSnapshotCardId, getUserActionBadgeLabel } from "./CodevalancheStudioChatRecoveryCards"
import { AgentRunVerdictLine } from "./CodevalancheStudioAgentRunVerdictLine"
import { CodevalancheStudioChatMessageView, CodevalancheStudioUserMessageText } from "./CodevalancheStudioChatMessageView"
import { AssistantMessageBody, CodevalancheStudioChatMessageAttachment, ProducedMessageAttachments, UserMessageAttachments } from "./CodevalancheStudioChatMessageBody"
import { CodevalancheStudioPublishedPageCards } from "./CodevalancheStudioPublishedPageCards.tsx"
import { CodevalancheStudioAnnotatedUserTurnChips, pairCodevalancheAnnotatedTurnImages } from "./CodevalancheStudioAnnotatedUserTurn"
import { formatStudioChatPromptForDisplay, readStudioAnnotatedTurnForDisplay, readStudioFigmaContextForDisplay } from "./previewAnnotationDisplay"
import { formatCodevalancheFigmaContextLabel } from "@/lib/codevalanche/browser/codevalancheFigmaContextPrompt.ts"
import { CodevalancheFigmaLogo } from "./CodevalancheFigmaLogo"
import { readAgentHandoffMarker, readAgentHandoffState, type AgentHandoffState } from "./agentHandoffMarker"
import { readAgentTurnJournal } from "./agentTurnJournalClient.ts"
import { CodevalancheStudioAgentTurnJournalRow } from "./CodevalancheStudioAgentTurnJournalRow"
import { ChangedFilesCard } from "./CodevalancheStudioChangedFilesCard"
import { CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS } from "@/lib/codevalanche/workspace/operations/undoLimits.ts"
import { AgentRunStepsDisclosure } from "./CodevalancheAgentRunSteps"
import { AgentTurnActivity, useCodevalancheAgentTurnActivity } from "./CodevalancheAgentTurnActivity"
import { describeCodevalancheFinishedTurn, describeCodevalancheFinishedTurnPiece, hasCodevalancheAgentTurnActivity, sliceCodevalancheAgentTurnActivityTimeline, type CodevalancheAgentTurnActivityWindow } from "./codevalancheAgentTurnActivityModel"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { applyCodevalancheCoordinatorCorrections } from "./codevalancheStudioCoordinatorCorrections.ts"
import { useCodevalancheStudioFromCoordinatorRow } from "./CodevalancheStudioFromCoordinator"
import { useCodevalancheCoordinatorStepsPlan } from "./useCodevalancheCoordinatorStepsPlan.ts"
import { CodevalancheStudioAnswerSources } from "./CodevalancheStudioAnswerSources"
import { CodevalancheStudioFromAgentBox } from "./CodevalancheStudioFromAgentBox"
import { CodevalancheStudioToAgentLine } from "./CodevalancheStudioToAgentLine.tsx"
import { useCodevalancheCoordinatorShowSteps } from "@/lib/ui/codevalancheCoordinatorStepsPreference.ts"
import { CodevalancheStudioTurnImages, selectCodevalancheStudioTurnImages } from "./CodevalancheStudioTurnImages"
import { CodevalancheStudioRunFailureSignInAction } from "./CodevalancheStudioRunFailureSignInAction"
import {
  formatDuration,
  formatChatHoverTimestamp,
  formatChatTimestamp,
} from "./codevalancheStudioChatTimelineFormat"
import type { CodevalancheStudioChatRunMetadata } from "./codevalancheStudioChatPanelModel"
import { readCodevalancheCoordinatorAnswerAgents } from "./transcript/codevalancheAgentReportTurns.ts"
/** f22: the handoff divider's state word, in the person's language. */
function describeAgentHandoffState(state: AgentHandoffState | null): string | null {
  return state === "taken" ? studioT("studio.handoff.taken") : state === "handing" ? studioT("studio.handoff.handing") : state === "not_taken" ? studioT("studio.handoff.notTaken") : null
}

export type { CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatMessageBody"

/** A piece of an answer that is not its first carries no status pill of its own. */
const NO_STATUS_PRESENTATION: CodevalancheStudioChatMessageStatusPresentation = Object.freeze({ status: null, label: "", description: "" })

const CHAT_MESSAGE_ACTION_BUTTON_CLASS = "text-[var(--cv-fg-muted)]"
const CHAT_MESSAGE_ACTION_ICON_CLASS = "size-[var(--cv-space-3)]"

export type CodevalancheStudioChatMessageProps = {
  literalText?: boolean
  id: string
  voiceReplyId?: string | null
  role: "user" | "assistant"
  title: string
  body: string
  projectsAttentionBlock?: ProjectsAttentionMessageAnnotation
  projectsAttentionDiscovery?: ProjectsAttentionDiscovery
  isStreaming?: boolean
  /**
   * Item 14: no timestamp/copy/branch footer. Set for a piece of an answer a
   * steer closed while its run is still live, or that is not the answer's
   * last piece. A streaming message never shows it either: the run's one live
   * status line sits under the transcript, and a footer on text still being
   * written made the conversation read as finished.
   */
  visualProofRunId?: string | null
  hideMessageActions?: boolean
  /** The message its emoji reactions stand under (`codevalancheMessageReactionTarget`); unset draws none. */
  reactionTarget?: string | null
  /**
   * Item 2: the whole answer, when this bubble shows only its last piece. The
   * one Copy/Branch footer stands for the answer, so it acts on all of it.
   */
  messageBody?: string
  /**
   * 13 Oct 2026 (lane A): a desktop run's steps may be drawn between this
   * answer's words. False for a piece of an answer a steered message split
   * (it keeps "Worked for …" opening the whole list).
   */
  interleaveActivity?: boolean
  /** 13 Oct 2026 (lane A): this streaming answer is its conversation's running desktop turn. */
  liveActivityRunId?: string | null
  /**
   * Maintainer, 5 Dec 2026: a piece of an answer that steered messages split draws
   * the steps of its own stretch of the run, between its words. `answerBody`
   * is the whole answer the run's marks are found in; `finishedRunId` the
   * ended run whose steps it reads (a piece other than the first carries no
   * "Worked for" line, so it is not derived from `agentRun`).
   */
  activityWindow?: (CodevalancheAgentTurnActivityWindow & {
    readonly answerBody: string
    readonly finishedRunId: string | null
    readonly runLive: boolean
    /** Plan in chat 4.4: the whole run's time, status and last plan, for each piece's own line. */
    readonly run?: { readonly durationMs: number | null; readonly status: string | null; readonly tasks: CodevalancheStudioChatRunMetadata["tasks"] | null } | null
  }) | null
  hasRuntimeGeneratedNormalSuccessReceipt?: boolean
  /**
   * Set only for a PERSISTED assistant entry whose delivery row carries the
   * runId that wrote it. Forwarded to the body renderer, which needs declared
   * run provenance before it may re-render a retired status sentence.
   */
  runtimeWrittenTranscript?: boolean
  status?: CodevalancheStudioAgentLiveStatus | null
  statusLabel?: string | null
  /** Exact server-derived cross-task/provider provenance, when established. */
  originLabel?: string | null
  /** Where the origin label leads: the other chat of a message between conversations. */
  originHref?: string | null
  /** An agent's answer delivered to this chat: in the coordinator's chat it is a "From <agent>" box (SPEC-SINCRONIZARE S3). */
  fromAgent?: { conversationId: string; title: string } | null
  /** The agent this row was sent to; in the coordinator's chat it is drawn as one line (16 Nov 2026). */
  toAgent?: { conversationId: string; title: string } | null
  ownerInputRunId?: string | null
  /**
   * Q28: set on the FIRST message a fork copied, and only there — one
   * "Forked from …" divider for the whole run instead of a caption per message.
   */
  forkDividerLabel?: string | null
  terminalVerdict?: CodevalancheStudioConversationTerminalVerdict
  errorMessage?: string | null
  attachments?: CodevalancheStudioChatMessageAttachment[]
  onPreviewAttachment?: (attachment: CodevalancheStudioChatMessageAttachment) => void
  createdAt?: string | null
  /**
   * The transcript INSTANCE this message is rendered in. Two panes showing one
   * thread must pass two different ids, or both emit the same DOM id and a deep
   * link lands in whichever pane happens to come first in document order.
   * Unset falls back to the named default rather than to an unscoped id.
   */
  surfaceId?: string | null
  /**
   * Raised when the reader selects assistant text and asks to quote it.
   *
   * The transcript only FORWARDS this: the reference is built next to the text
   * it describes (AssistantMessageBody) and consumed by the composer, so no
   * selection state lives in this file. A selection module here would have a
   * producer on one side and a consumer on the other and belong to neither.
   */
  onQuoteSelection?: (reference: StudioComposerQuoteReference) => void
  workspaceId: string
  workspaceRoot?: string | null
  /**
   * The conversation this transcript belongs to. Threaded into every file
   * link below so opening a path stays in the thread the reader is in.
   */
  conversationId: string | null
  copied: boolean
  onCopy: (messageId: string, content: string, role?: "user" | "assistant") => void
  onBranch: (messageId: string, body: string, run: CodevalancheWorkspaceAgentLoopRun | null) => void
  lifecycleAction?: {
    messageId: string
    kind: "branch"
  } | null
  agentRun?: CodevalancheStudioChatRunMetadata | null
  workspaceAgentRun?: CodevalancheWorkspaceAgentLoopRun | null
  showChangeReview?: boolean
  changedPaths: string[]
  changedFiles: CodevalancheWorkspaceAssistantFileChange[]
  changedFileDiffs: CodevalancheWorkspaceCompareResult["files"]
  reviewSnapshotId?: string | null
  renderReviewEvidence?: import("./codevalancheStudioChangedFilesCardProps").ReviewEvidenceRenderer
  coordinationFileDiffs?: CodevalancheWorkspaceAgentCoordinationFileDiff[]
  changedFilesCollapsed: boolean
  onToggleChangedFiles: (messageId: string) => void
  /** Carries the pressed card's identity through to the undo request (H44). */
  onUndoChangedFiles: (selection: CodevalancheStudioUndoCardIdentity) => Promise<void> | void
  onReviewFileDecision: (
    runId: string,
    path: string,
    decision: "accepted" | "rejected",
    diffSha256?: string | null,
    operationId?: string | null,
  ) => void
  onReviewHunkDecision: (
    runId: string,
    path: string,
    hunkId: string,
    decision: "accepted" | "rejected",
    diffSha256: string,
  ) => Promise<void> | void
  onApplyHunkChoices: (input: {
    runId: string
    snapshotId: string
    path: string
    diffSha256: string
    choices: readonly CodevalancheStudioHunkChoice[]
  }) => Promise<void> | void
  onReviewHunkComment: (input: {
    runId: string
    path: string
    hunkId: string
    diffSha256: string
    comment: string
  }) => Promise<CodevalancheStudioAiReviewCommentSaveResult>
  onReviewHunkCommentEdit: (input: {
    commentId: string
    expectedRevision: number
    comment: string
  }) => Promise<CodevalancheStudioAiReviewCommentEditResult>
  onReviewHunkCommentDelete: (input: {
    commentId: string
    expectedRevision: number
  }) => Promise<void> | void
  aiReviewDecisions: Record<string, "accepted" | "rejected">
  aiReviewComments: Record<string, CodevalancheStudioAiReviewComment[]>
}
export function ChatMessage(input: CodevalancheStudioChatMessageProps) {
  // The coordinator's words it later corrected (missions_correct) are drawn struck through, the stored body unchanged.
  const coordinator = useCodevalancheStudioCoordinator()
  const corrected = input.role !== "user" && !input.literalText && coordinator?.conversationId === input.conversationId
    ? applyCodevalancheCoordinatorCorrections({ body: input.body, createdAtMs: input.createdAt ? Date.parse(input.createdAt) : null,
      corrections: coordinator?.overview?.corrections, label: correction => studioT("studio.coordinator.corrected", { correction }) }) : null
  // In an agent's window the coordinator's task and messages are framed as its own (SPEC-SINCRONIZARE S2), never the owner's bubble.
  const fromCoordinator = useCodevalancheStudioFromCoordinatorRow({ id: input.id, role: input.role, conversationId: input.conversationId, body: input.body,
    runId: input.ownerInputRunId, createdAt: input.createdAt })
  if (input.fromAgent && coordinator?.conversationId === input.conversationId) return <div id={buildScopedTranscriptAnchorId(input.surfaceId || DEFAULT_TRANSCRIPT_SURFACE_ID, input.id)}>
    <CodevalancheStudioFromAgentBox id={input.id} conversationId={input.conversationId} from={input.fromAgent} body={input.body} createdAt={input.createdAt} /></div>
  if (input.toAgent && coordinator?.conversationId === input.conversationId) return <div data-chat-row="line" id={buildScopedTranscriptAnchorId(input.surfaceId || DEFAULT_TRANSCRIPT_SURFACE_ID, input.id)}>
    <CodevalancheStudioToAgentLine conversationId={input.conversationId} to={input.toAgent} body={input.body} createdAt={input.createdAt} /></div>
  // A finished answer starts with its sources. Existing review actions stay below it. The run is the one saved with the answer
  // (`visualProofRunId`): `workspaceAgentRun` comes from the project's older loop history, which a desktop run is not in.
  const sourceRun = input.role === "assistant" && coordinator?.conversationId === input.conversationId && input.visualProofRunId
    && !input.isStreaming && !input.hideMessageActions ? input.visualProofRunId : null
  const sources = sourceRun ? <CodevalancheStudioAnswerSources runId={sourceRun} part="threads" /> : null
  const actions = sourceRun ? <CodevalancheStudioAnswerSources runId={sourceRun} part="actions" /> : null
  // ...and the message says so above it, small: "(corrected)" (SPEC-SINCRONIZARE S3).
  // COR-K: a stable hook for the probe on the one message a correction changed (the stored body is untouched).
  if (corrected !== null) return <div data-testid="coordinator-corrected-message" data-message-id={input.id} data-created-at={input.createdAt ?? undefined}>
    {sources}<RichChatMessage {...input} body={corrected} messageBody={input.messageBody ?? input.body}
      originLabel={input.originLabel ?? studioT("studio.coordinator.correctedTag")} />{actions}</div>
  if (fromCoordinator?.replace) return <div id={buildScopedTranscriptAnchorId(input.surfaceId || DEFAULT_TRANSCRIPT_SURFACE_ID, input.id)}>{fromCoordinator.replace}</div>
  if (fromCoordinator?.after && !input.literalText) return <><RichChatMessage {...input} />{fromCoordinator.after}</>
  if (input.literalText) return <CodevalancheStudioChatMessageView messageId={input.id} ownerInputRunId={input.ownerInputRunId} role={input.role} literalText={input.body} voiceReplyId={input.voiceReplyId}
    anchorId={buildScopedTranscriptAnchorId(input.surfaceId || DEFAULT_TRANSCRIPT_SURFACE_ID, input.id)} streaming={input.isStreaming} />
  // The Coordinator's answer names, small above it, the agent it is about, or how many (Maintainer, 16 Nov 2026, as Claude's project chat).
  const about = input.role === "assistant" && !input.originLabel && coordinator?.conversationId === input.conversationId
    ? readCodevalancheCoordinatorAnswerAgents(input.body) : []
  return <>{sources}<RichChatMessage {...input} {...about.length ? { originLabel: about.length === 1 ? about[0]! : studioT("studio.coordinator.reports.topicMany", { count: about.length }) } : {}} />{actions}</>
}
/** Offered once the turn's own journal names a page it wrote: the saved answer of a native run carries no files. */
function RecordAppSuggestion({ url, workspaceId, conversationId, runId }: {
  url: string; workspaceId: string; conversationId: string; runId: string
}) {
  const { translator } = useCodevalancheStudioLocalization()
  const [wrote, setWrote] = useState<"unknown" | "page">("unknown")
  useEffect(() => {
    const reading = new AbortController()
    void readAgentTurnJournal(workspaceId, runId, undefined, reading.signal).then(turn => {
      if (!reading.signal.aborted && turn && "changes" in turn && turn.status === "complete"
        && turn.changes.some(change => change.kind !== "deleted" && APP_PAGE_FILE.test(change.path))) setWrote("page")
    }, () => { /* An offer, not a result: without the journal there is none. */ })
    return () => reading.abort()
  }, [workspaceId, runId])
  if (wrote !== "page") return null
  return (
    <Button type="button" size="xs" variant="outline" className="mt-2" data-testid="studio-record-app-suggestion"
      onClick={() => requestCodevalancheStudioBrowserOpen({ url, workspaceId, conversationId, source: "agent", record: true })}>
      <ScreenShare aria-hidden="true" className={CHAT_MESSAGE_ACTION_ICON_CLASS} />
      {recordWords(translator.locale)("record")}
    </Button>
  )
}

const APP_PAGE_FILE = /\.(?:html?|[cm]?jsx?|tsx?|vue|svelte|astro|css|scss)$/iu

function RichChatMessage(input: CodevalancheStudioChatMessageProps) {
  const { state } = useCodevalancheAppearance()
  const isUser = input.role === "user"
  // By run: the saved answer replaces the streamed one under another id.
  const answerRunId = input.visualProofRunId ?? null
  const [streamedRunId, setStreamedRunId] = useState<string | null>(null)
  useEffect(() => {
    if (!isUser && input.isStreaming) setStreamedRunId(answerRunId)
  }, [answerRunId, input.isStreaming, isUser])
  useCodevalancheStudioAutoOpenLocalPreview({ answerId: answerRunId ?? input.id, text: input.messageBody ?? input.body, streaming: input.isStreaming === true,
    workspaceId: input.workspaceId ?? null, enabled: !isUser && !input.hideMessageActions })
  const attachments = input.attachments || []
  // #200: a generated picture is drawn above the answer and is not a file chip.
  const producedFileAttachments = attachments.filter((attachment) => !attachment.generatedImageId)
  // A turn that carried annotation chips shows them as chips (number, picture,
  // label) above the person's own words, never as the lines they are stored as.
  const annotatedTurn = isUser ? readStudioAnnotatedTurnForDisplay(input.body) : null
  const annotatedTurnImages = annotatedTurn ? pairCodevalancheAnnotatedTurnImages(annotatedTurn, attachments) : null
  const userAttachments = annotatedTurnImages ? annotatedTurnImages.rest : attachments
  // A turn sent with the Figma context chip shows it as one "Figma · name" line, never its address.
  const figmaContext = isUser ? readStudioFigmaContextForDisplay(input.body) : null
  // A handoff message opens with its marker, drawn as the thin "Context handoff A -> B" line (owner, 8 Nov 2026).
  const handoffMarker = isUser && !annotatedTurn && !figmaContext ? readAgentHandoffMarker(input.body) : null
  const plainUserBody = handoffMarker ? handoffMarker.rest : figmaContext ? formatStudioChatPromptForDisplay(input.body).trimEnd() : input.body
  // #140: a turn sent with files and no words is stored with its files' names as
  // its body, for readers without chips; here the chips already name them.
  const userBody = annotatedTurn
    ? annotatedTurn.message
    : isUser && isCodevalancheAttachmentOnlyTurnBody(plainUserBody, attachments) ? ""
      // A hands-free turn shows the words that were said, never the hidden
      // voice instruction that travelled with them.
      : isUser ? stripCodevalancheVoiceTurnInstruction(plainUserBody) : plainUserBody
  const edit = useSentMessageEdit(isUser && !input.isStreaming && !input.hideMessageActions
    && !annotatedTurn && !figmaContext && !handoffMarker && !input.fromAgent && !input.toAgent ? input.id : null, userBody, userAttachments)
  const timestampLabel = input.createdAt ? formatChatTimestamp(input.createdAt, state.timestampFormat) : null
  const timestampHoverLabel = input.createdAt ? formatChatHoverTimestamp(input.createdAt, state.timestampFormat) : null
  const reacted = useMessageHasReactions(input.reactionTarget)
  const actionTimestamp = timestampHoverLabel ? (
    <time dateTime={input.createdAt ?? undefined} dir="auto" title={timestampLabel || undefined}
      className={`min-w-0 truncate text-[length:calc(var(--cv-u)*11)] font-medium leading-[1.5] text-[var(--ui-text-placeholder)] ${isUser ? "me-1" : "ms-1"}`}>
      {timestampHoverLabel}
    </time>
  ) : null
  const statusPresentation = deriveChatMessageStatusPresentation({
    role: input.role,
    body: input.body,
    isStreaming: input.isStreaming,
    explicitStatus: input.status,
    explicitLabel: input.statusLabel,
    terminalVerdict: input.terminalVerdict,
    errorMessage: input.errorMessage,
  })
  const readAloudBody = input.messageBody ?? input.body
  const runStatus = readCodevalancheAgentRunStatusCapabilities(input.agentRun?.status)
  const completedRun = !input.agentRun
    || input.agentRun.status === "completed" || input.agentRun.status === "completed_with_warnings"
    || (runStatus?.terminal && runStatus.outcome === "succeeded")
  const successfulAnswer = completedRun && !isUser && !!readAloudBody.trim() && !input.errorMessage
    && input.terminalVerdict !== "blocked" && input.terminalVerdict !== "error"
    && (statusPresentation.status === null || statusPresentation.status === "done")
    && input.workspaceAgentRun?.status !== "failed"
  // Only a freshly delivered app preview. Reopening old messages must not offer to record them.
  const appPreview = successfulAnswer && answerRunId && streamedRunId === answerRunId && !input.isStreaming && !input.hideMessageActions
    && !input.activityWindow?.runLive
    ? findCodevalancheStudioLocalPreviewUrl(readAloudBody) : null
  const shouldShowTitle = false
  const userActionBadgeLabel = isUser ? getUserActionBadgeLabel(input.title) : null
  const coordinationFileDiffs = input.coordinationFileDiffs || []
  const changedFilesCardId = getChangedFilesCardId(input.id)
  const recoveryHunkSnapshotCardId = getRecoveryHunkSnapshotCardId(input.id)
  const recoveryDeepLinks = userActionBadgeLabel
    ? buildRecoveryDeepLinkModel({
        body: input.body,
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        hunkPreviewId: coordinationFileDiffs.length > 0
          ? recoveryHunkSnapshotCardId
          : input.changedFileDiffs.some((file) => file.previewLines.length > 0)
          ? changedFilesCardId
          : null,
      })
    : null
  const isBranching = input.lifecycleAction?.messageId === input.id && input.lifecycleAction.kind === "branch"
  const agentRunDurationMs = input.agentRun?.durationMs
  // A failed run did not "work for" anything. Measured on 0.2.6475,
  // 2026-09-04: "The run failed: ..." with "Worked for 32s" under it, which
  // reads as a success receipt on a failure.
  const completedRunDurationLabel = !isUser && !input.isStreaming && agentRunDurationMs !== null && agentRunDurationMs !== undefined && Number.isFinite(agentRunDurationMs)
    ? input.agentRun?.status === "failed"
      ? studioT("studio.steps.failedAfter", { duration: formatDuration(agentRunDurationMs) })
      : studioT("studio.steps.workedFor", { duration: formatDuration(agentRunDurationMs) })
    : null
  // The line above already says the run failed; a second red pill under it says it again.
  const shownStatusPresentation = completedRunDurationLabel && input.agentRun?.status === "failed" && statusPresentation.status === "error"
    ? NO_STATUS_PRESENTATION
    : statusPresentation
  // Lane ST: the line opens into the turn's steps when the run is a desktop
  // agent run (Codex, Claude Code, ...). A workspace-loop run is its own
  // agentRun AND workspaceAgentRun; it has no step journal to open.
  const stepsRunId = completedRunDurationLabel && input.agentRun?.id && input.workspaceAgentRun?.id !== input.agentRun.id
    ? input.agentRun.id
    : null
  const surfaceId = (input.surfaceId ?? "").trim() || DEFAULT_TRANSCRIPT_SURFACE_ID
  // 13 Oct 2026 (lane A, "like the Codex app"): the steps between the answer's words.
  // The coordinator's chat is its conversation. Delegated task cards and approvals live in Tasks.
  // Its steps stay one click away behind "Worked for …" (or inline again with the Projects setting); an agent's chat keeps them inline.
  const coordinator = useCodevalancheStudioCoordinator(), showCoordinatorSteps = useCodevalancheCoordinatorShowSteps()
  const coordinatorConversation = !!coordinator && !!input.conversationId && coordinator.conversationId === input.conversationId
  const coordinatorOwnTurn = coordinatorConversation && !showCoordinatorSteps
  const showChangeReview = input.showChangeReview !== false
  const activityWindow = isUser ? null : input.activityWindow ?? null
  const interleave = !isUser && (input.interleaveActivity !== false || activityWindow !== null) && !coordinatorOwnTurn
  const turnActivity = useCodevalancheAgentTurnActivity({
    finishedRunId: interleave ? stepsRunId ?? activityWindow?.finishedRunId ?? null : null,
    // Every piece of a live run reads it, not only the one being written.
    liveRunId: interleave && (input.isStreaming || activityWindow?.runLive) ? input.liveActivityRunId ?? null : null,
    body: activityWindow ? activityWindow.answerBody : input.body,
  })
  const windowTimeline = (() => {
    if (!activityWindow || !turnActivity.timeline) return turnActivity.timeline
    const sliced = sliceCodevalancheAgentTurnActivityTimeline(turnActivity.timeline, activityWindow)
    return hasCodevalancheAgentTurnActivity(sliced) ? sliced : null
  })()
  const activity = { ...turnActivity, timeline: windowTimeline }
  // Plan in chat 2.3 (Maintainer, 7 Dec 2026): a finished turn drawn with its steps
  // folds its work under "Worked for 6m 40s · 5 of 5 steps ›".
  // Plan in chat 5.1: in an agent's window the Coordinator's steps are the plan; its own plan is not counted here.
  const coordinatorPlan = useCodevalancheCoordinatorStepsPlan(isUser ? null : input.conversationId)
  const pieceRun = activityWindow?.finishedRunId ? activityWindow.run ?? null : null
  const finishedTurn = activityWindow
    ? pieceRun && pieceRun.durationMs !== null && Number.isFinite(pieceRun.durationMs) && activity.timeline && turnActivity.timeline && !activity.running
      // 4.4: a piece of a turn the person's message split folds under its own line.
      ? describeCodevalancheFinishedTurnPiece({
        timeline: turnActivity.timeline,
        window: activityWindow,
        durationMs: pieceRun.durationMs,
        outcome: readCodevalancheAgentRunStatusOutcome(pieceRun.status),
        steps: coordinatorPlan ? null : pieceRun.tasks ?? null,
        formatDuration,
      })
      : null
    : completedRunDurationLabel && stepsRunId && activity.timeline && !activity.running && agentRunDurationMs !== null && agentRunDurationMs !== undefined
    ? describeCodevalancheFinishedTurn({
      durationLabel: formatDuration(agentRunDurationMs),
      outcome: readCodevalancheAgentRunStatusOutcome(input.agentRun?.status),
      steps: coordinatorPlan ? null : input.agentRun?.tasks ?? null,
    })
    : null
  const awaiting = !isUser && input.isStreaming === true && !input.body.trim() && !activity.timeline && !finishedTurn && attachments.length === 0
    && input.changedFileDiffs.length === 0 && !input.originLabel && !input.forkDividerLabel && !input.errorMessage
    && (shownStatusPresentation.status === null || shownStatusPresentation.status === "thinking" || shownStatusPresentation.status === "responding")
  const renderAnswerBody = (piece: { text: string; start: number; first: boolean; last: boolean; streaming: boolean } | null) => {
    const requestPrompt = input.workspaceAgentRun?.displayPrompt || input.workspaceAgentRun?.prompt || null
    // A quote names its characters in the whole answer, wherever the piece starts.
    const onQuoteSelection = piece && piece.start > 0 && input.onQuoteSelection
      ? (reference: StudioComposerQuoteReference) => input.onQuoteSelection?.({ ...reference, range: { start: reference.range.start + piece.start, end: reference.range.end + piece.start } })
      : input.onQuoteSelection
    // Only the piece that holds the answer's end carries the run's receipt and
    // its provenance: the final section they speak about is in it.
    if (piece && !piece.last) {
      return arcadeMessage(input, piece.text,
        <AssistantMessageBody
          conversationId={input.conversationId}
          messageId={input.id}
          body={piece.text}
          workspaceId={input.workspaceId}
          workspaceRoot={input.workspaceRoot}
          requestPrompt={requestPrompt}
          isStreaming={piece.streaming}
          writtenAt={input.createdAt}
          statusPresentation={piece.first ? shownStatusPresentation : NO_STATUS_PRESENTATION}
          onQuoteSelection={onQuoteSelection}
        />, piece
      )
    }
    return arcadeMessage(input, piece ? piece.text : input.body,
      <AssistantMessageBody
        conversationId={input.conversationId}
        messageId={input.id}
        body={piece ? piece.text : input.body}
        workspaceId={input.workspaceId}
        workspaceRoot={input.workspaceRoot}
        requestPrompt={requestPrompt}
        isStreaming={piece ? piece.streaming : input.isStreaming}
        hasRuntimeGeneratedNormalSuccessReceipt={input.hasRuntimeGeneratedNormalSuccessReceipt}
        runtimeWrittenTranscript={input.runtimeWrittenTranscript}
        writtenAt={input.createdAt}
        statusPresentation={!piece || piece.first ? shownStatusPresentation : NO_STATUS_PRESENTATION}
        onQuoteSelection={onQuoteSelection}
      />, piece
    )
  }
  return (
    <CodevalancheStudioChatMessageView messageId={input.id} ownerInputRunId={input.ownerInputRunId} role={input.role} rootRef={activity.observeRef} streaming={input.isStreaming} awaiting={awaiting}
      anchorId={buildScopedTranscriptAnchorId(surfaceId, input.id)} terminalVerdict={input.terminalVerdict}
      voiceReplyId={input.voiceReplyId}
      runStatus={input.agentRun?.status} runId={input.workspaceAgentRun?.id || input.agentRun?.id} forkDividerLabel={input.forkDividerLabel}
      handoffDivider={handoffMarker ? { ...handoffMarker, label: studioT("studio.handoff.contextHandoff"), stateLabel: describeAgentHandoffState(readAgentHandoffState(input.agentRun?.status)) } : null}>
          {shouldShowTitle ? (
            <p className={["text-platform-caption font-semibold text-[var(--codevalanche-neutral-900)]", isUser ? "text-right" : ""].join(" ")}>
              {input.title}
            </p>
          ) : null}

          {isUser && <ClaudeResumeOrigin conversationId={input.conversationId} id={input.id} />}
          {input.originLabel ? (
            <p
              data-testid="studio-chat-message-origin"
              className={[
                "mb-2 text-platform-caption font-medium text-[var(--cv-fg-muted)]",
                isUser ? "text-right" : "text-left",
              ].join(" ")}
            >
              {input.originHref ? (
                <Link href={input.originHref} className="ui-hover-surface [--cv-surface-hover:transparent] hover:underline">{input.originLabel}</Link>
              ) : input.originLabel}
            </p>
          ) : null}

          {userActionBadgeLabel ? (
            <div className="mb-2 flex justify-end">
              <span className="inline-flex max-w-full items-center rounded-full bg-[var(--cv-surface-raised)] px-2 py-1 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)]">
                {userActionBadgeLabel}
              </span>
            </div>
          ) : null}

          {recoveryDeepLinks ? (
            <RecoveryDeepLinks links={recoveryDeepLinks} />
          ) : null}

          {isUser && userAttachments.length > 0 ? (
            <UserMessageAttachments
              attachments={userAttachments}
              onPreviewAttachment={input.onPreviewAttachment}
            />
          ) : null}

          {annotatedTurn && annotatedTurnImages ? (
            <CodevalancheStudioAnnotatedUserTurnChips
              turn={annotatedTurn}
              images={annotatedTurnImages.byNumber}
              onPreviewAttachment={input.onPreviewAttachment}
            />
          ) : null}

          {figmaContext ? (
            <div data-testid="studio-chat-message-figma-context" className="mt-2 flex justify-end">
              <span className="inline-flex max-w-full items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-1 text-platform-caption text-[var(--cv-fg-secondary)]">
                <CodevalancheFigmaLogo className="size-[var(--cv-icon)] shrink-0" />
                <span className="truncate">{formatCodevalancheFigmaContextLabel(figmaContext, studioT("studio.figma.chip.selectedScreen"))}</span>
              </span>
            </div>
          ) : null}

          {/*
            Lot D — D3 (Q77): the work, then the answer. "Worked for … · N
            steps" sits ABOVE the answer, as Codex puts it: opened, it shows the
            turn's steps with what the agent said between them, in order, and
            the answer below it ends the story. It used to sit under the answer,
            where the agent's words from before the answer would have read after
            it. Same test id; same line for a workspace-loop run.
          */}
          {finishedTurn ? null : completedRunDurationLabel && stepsRunId && activity.timeline ? (
            // 13 Oct 2026 (lane A): the steps are below, between the answer's words.
            <p
              data-testid="studio-chat-message-run-duration"
              className="mb-2 text-platform-caption leading-[1.5] tabular-nums text-[var(--cv-fg-muted)]"
            >
              {completedRunDurationLabel}
            </p>
          ) : completedRunDurationLabel && stepsRunId ? (
            <AgentRunStepsDisclosure
              runId={stepsRunId}
              summary={completedRunDurationLabel}
              testId="studio-chat-message-run-duration"
              className="mb-2"
              hideWhenNothingRecorded={!input.agentRun?.tasks?.length && readCodevalancheAgentRunStatusOutcome(input.agentRun?.status) === "succeeded"}
            />
          ) : completedRunDurationLabel ? (
            <p
              data-testid="studio-chat-message-run-duration"
              className="mb-2 text-platform-caption leading-[1.5] tabular-nums text-[var(--cv-fg-muted)]"
            >
              {completedRunDurationLabel}
            </p>
          ) : null}

          {/* #140: a turn sent with files and no words is its chips alone, as the composer showed it -- no empty bubble. */}
          {edit.editor ?? (isUser && (annotatedTurn ? userBody : userBody.trim() || userAttachments.length === 0) ? (
            edit.inspect ? <div className="contents" onPointerEnter={edit.inspect}>{arcadeMessage(input, userBody, <CodevalancheStudioUserMessageText body={userBody} />)}</div>
              : arcadeMessage(input, userBody, <CodevalancheStudioUserMessageText body={userBody} />)
          ) : isUser ? null : (
            <>
              {/* #200: the pictures the model generated, made before the answer that follows them. */}
              <CodevalancheStudioTurnImages
                images={selectCodevalancheStudioTurnImages(attachments, "generated")}
                onPreviewAttachment={input.onPreviewAttachment}
                testId="studio-turn-generated-images"
                className="mb-3"
              />
              {activity.timeline ? (
                <AgentTurnActivity
                  timeline={activity.timeline}
                  runId={activity.runId}
                  running={activity.running}
                  finished={finishedTurn}
                  renderText={(piece) => renderAnswerBody({ ...piece, streaming: Boolean(input.isStreaming) && piece.tail })}
                />
              ) : renderAnswerBody(null)}
              {input.projectsAttentionBlock ? <CodevalancheStudioProjectsAttentionBlock annotation={input.projectsAttentionBlock}
                discovery={input.projectsAttentionDiscovery} workspaceId={input.workspaceId} conversationId={input.conversationId} surfaceId={input.surfaceId} /> : null}
              {/* #200: a picture the agent wrote in the project is drawn whole; its chip stays below. */}
              <CodevalancheStudioTurnImages
                images={selectCodevalancheStudioTurnImages(attachments, "produced")}
                onPreviewAttachment={input.onPreviewAttachment}
                testId="studio-turn-produced-images"
                className="mt-2"
              />
              {producedFileAttachments.length > 0 ? (
                <ProducedMessageAttachments
                  attachments={producedFileAttachments}
                  onPreviewAttachment={input.onPreviewAttachment}
                  imagesAsChips
                />
              ) : null}
              {showChangeReview && input.workspaceAgentRun ? (
                <AgentRunVerdictLine run={input.workspaceAgentRun} />
              ) : null}
              {input.isStreaming ? null : <CodevalancheStudioRunFailureSignInAction body={input.body} />}
            </>
          ))}

          {!isUser && showChangeReview ? (
            <CodevalancheStudioAgentTurnJournalRow key={`${input.workspaceId}:${input.visualProofRunId ?? ""}`} workspaceId={input.workspaceId} conversationId={input.conversationId} runId={input.visualProofRunId ?? ""} running={input.isStreaming === true} compact={coordinatorConversation}>
            {(hasJournal, turn) => <>
            {answerRunId && appPreview && turn?.status === "complete" && turn.total > 0 && input.workspaceId && input.conversationId
              && browserPaneRecords() && isCodevalancheStudioLocalHttpLink(appPreview)
              ? <RecordAppSuggestion url={appPreview} workspaceId={input.workspaceId} conversationId={input.conversationId} runId={answerRunId} /> : null}
            {input.changedPaths.length > 0 ? <ChangedFilesCard
              hideUndo={hasJournal || input.changedPaths.length > CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS}
              id={changedFilesCardId}
              messageId={input.id}
              changedPaths={input.changedPaths}
              changedFiles={input.changedFiles}
              changedFileDiffs={input.changedFileDiffs}
              workspaceId={input.workspaceId}
              conversationId={input.conversationId}
              runId={input.workspaceAgentRun?.id || input.agentRun?.id || input.id}
              reviewSnapshotId={input.reviewSnapshotId}
              renderReviewEvidence={input.renderReviewEvidence}
              visualDiff={input.workspaceAgentRun?.visualDiff || null}
              collapsed={input.changedFilesCollapsed}
              onToggle={input.onToggleChangedFiles}
              onUndo={input.onUndoChangedFiles}
              onReviewFileDecision={input.onReviewFileDecision}
              onReviewHunkDecision={input.onReviewHunkDecision}
              onApplyHunkChoices={input.onApplyHunkChoices}
              onReviewHunkComment={input.onReviewHunkComment}
              onReviewHunkCommentEdit={input.onReviewHunkCommentEdit}
              onReviewHunkCommentDelete={input.onReviewHunkCommentDelete}
              aiReviewDecisions={input.aiReviewDecisions}
              aiReviewComments={input.aiReviewComments}
            /> : null}</>}
            </CodevalancheStudioAgentTurnJournalRow>
          ) : null}

          {!isUser && !input.isStreaming && !input.hideMessageActions && input.visualProofRunId ? (
            <><CodevalancheStudioPublishedPageCards conversationId={input.conversationId ?? ""} runId={input.visualProofRunId} />
              <CodevalancheVisualProofCard workspaceId={input.workspaceId} conversationId={input.conversationId ?? ""} runId={input.visualProofRunId} /></>
          ) : null}

          {coordinationFileDiffs.length > 0 ? (
            <RecoveryHunkSnapshotCard id={recoveryHunkSnapshotCardId} files={coordinationFileDiffs} />
          ) : null}

          {edit.retry}

          {/*
            No Copy / Branch row for a message that is still being written: an
            empty one left a zero-height message whose only content was this
            hover toolbar (D2, 0.2.7040), and a streaming one with text wore the
            finished-message footer for the whole run ("the project looks done
            but it has been working for 25 min", item 14). Nor for a piece of an
            answer that is not its final one (`hideMessageActions`).
          */}
          {input.isStreaming || input.hideMessageActions || edit.editor ? null : (
          // §5b.2 (5 Dec 2026): the bar reserves no empty band under every message. It
          // sits in a zero-height slot over the gap below and shows on hover or focus,
          // without moving a line; a touch screen keeps it in the flow, visible.
          // With emoji the line is in the flow anyway: emoji first, then the time and buttons (Maintainer, 27 Dec 2026).
          <div className={reacted ? `mt-[var(--cv-space-2)] flex min-w-0 items-center gap-[var(--cv-space-2)] ${isUser ? "justify-end" : "justify-start"}`
            : "relative h-0 [@media(hover:none)]:h-auto"} data-testid="studio-chat-message-actions-slot">
          {reacted && input.reactionTarget ? <CodevalancheStudioMessageReactionChips target={input.reactionTarget} align={isUser ? "end" : "start"} /> : null}
          <div
            data-testid="studio-chat-message-actions"
            onFocusCapture={edit.inspect} onPointerEnter={edit.inspect}
            className={["flex h-[var(--cv-control-sm)] items-center gap-[var(--cv-space-1)] transition-opacity", reacted ? "shrink-0" : "absolute inset-x-0 top-0 z-[1] pe-[var(--cv-mid-run-meta,0px)] [@media(hover:none)]:static [@media(hover:none)]:pe-0",
              // The person's row stays shown beside its emoji: hidden, it would leave a hole at the edge.
              reacted && isUser ? "" : "opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
              isUser ? "justify-end" : reacted ? "justify-start" : "-ms-[var(--cv-chat-actions-inset)] justify-start"].join(" ")}
          >
            {isUser ? actionTimestamp : null}
            {/* Small and quiet (Maintainer, 10 Nov 2026: the icons were too big). */}
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              onClick={() => input.onCopy(input.id, input.messageBody ?? input.body, input.role)}
              className={CHAT_MESSAGE_ACTION_BUTTON_CLASS}
              aria-label={studioT("studio.remaining.copyMessage")}
              title={studioT("studio.remaining.copyMessage")}
            >
              {input.copied ? <Check aria-hidden="true" className={CHAT_MESSAGE_ACTION_ICON_CLASS} /> : <Copy aria-hidden="true" className={CHAT_MESSAGE_ACTION_ICON_CLASS} />}
            </Button>
            {edit.action}
            {successfulAnswer ? <CodevalancheStudioReadAloud
              key={JSON.stringify([input.workspaceId, input.conversationId, input.id])}
              body={readAloudBody}
              writtenAt={input.createdAt}
              runtimeWrittenTranscript={input.runtimeWrittenTranscript}
              hasRuntimeGeneratedNormalSuccessReceipt={input.hasRuntimeGeneratedNormalSuccessReceipt}
              buttonClass={CHAT_MESSAGE_ACTION_BUTTON_CLASS}
              iconClass={CHAT_MESSAGE_ACTION_ICON_CLASS}
            /> : null}
            {!isUser && input.reactionTarget ? <CodevalancheStudioMessageReactionButton
              target={input.reactionTarget}
              excerpt={input.messageBody ?? input.body}
              buttonClass={CHAT_MESSAGE_ACTION_BUTTON_CLASS}
              iconClass={CHAT_MESSAGE_ACTION_ICON_CLASS}
            /> : null}
            {/* No "Save as recipe" here (Maintainer, 10 Nov 2026); recipes are made from "/" or Settings. */}
            {!isUser ? <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              onClick={() => input.onBranch(input.id, input.messageBody ?? input.body, input.workspaceAgentRun || null)}
              disabled={isBranching}
              className={CHAT_MESSAGE_ACTION_BUTTON_CLASS}
              aria-label={studioT("studio.remaining.branchFromMessage")}
              title={isBranching ? studioT("studio.remaining.creatingBranch") : studioT("studio.remaining.branchFromHere")}
            >
              <GitBranch aria-hidden="true" className={`${CHAT_MESSAGE_ACTION_ICON_CLASS}${isBranching ? " animate-pulse" : ""}`} />
            </Button> : null}
            {!isUser ? actionTimestamp : null}
          </div>
          </div>
          )}
        </CodevalancheStudioChatMessageView>
  )
}
