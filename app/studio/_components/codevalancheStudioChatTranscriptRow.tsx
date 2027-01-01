import type { ReactNode } from "react"
import { describeCodevalancheStudioProjectsContextBody, describeCodevalancheStudioPromptOrigin, isCodevalancheStudioHarnessFallbackEntry, isCodevalancheStudioHarnessTurnEntry } from "./codevalancheStudioPromptOrigin.ts"
import { CodevalancheStudioHarnessTurnLine } from "./CodevalancheStudioHarnessTurnLine"
import { CodevalancheStudioProjectsActionCard } from "./CodevalancheStudioProjectsActionCard"
import type { CodevalancheTranslator } from "@/lib/localization/codevalancheLocaleMessages.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { localizeCodevalancheRunStatusBody } from "@/lib/localization/codevalancheRunStatusCopy"
import { ProjectMessageWake } from "./CodevalancheStudioProjectExchange"
import { ChatMessage, type CodevalancheStudioChatMessageAttachment } from "./CodevalancheStudioChatTimeline"
import { reviewEvidenceFor } from "./ReviewObservationEvidence"
import type { CodevalancheTranscriptRowPanelInput } from "./transcript/transcriptTurnRowMemo"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import type { CodevalancheWorkspaceAgentLoopRun } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheAgentStudioRunHistoryItem } from "@/lib/agent/codevalancheAgentStudioProjection.ts"
import type { StudioComposerQuoteReference } from "./codevalancheStudioComposerReferenceModel"
import {
  resolveCodevalancheStudioComposerSteerReceiptsForTranscriptTurn,
  type CodevalancheStudioComposerSteerReceipt,
} from "./codevalancheStudioComposerFollowUpNoticeModel"
import { buildCodevalancheStudioSteerMessageId } from "./containers/codevalancheStudioSteerSegments.ts"
import { CodevalancheStudioMidRunMessageFrame } from "./CodevalancheStudioMidRunMessage"
import { presentCodevalancheStudioMidRunSteer } from "./codevalancheStudioMidRunMessageModel"
import { isCodevalancheStudioRuntimeWrittenTranscriptEntry } from "./codevalancheStudioLegacyRunStatusCopy"
import { projectCodevalancheStudioPeerMessagePresentation, projectCodevalancheStudioPeerWokenTurnPresentation, projectCodevalancheStudioProjectsOutcomeTurnPresentation, readCodevalancheMissionsEvent } from "./codevalancheStudioPeerMessagePresentation"
import { CodevalancheStudioCoordinatorEventRow, eventTime } from "./CodevalancheStudioCoordinatorEventRow"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute"
import {
  buildChatMessageAttachments,
  isReadableCodevalancheDesktopAssistantConversationEntry,
  projectCodevalancheStudioChangedFileEvidence,
  resolveCodevalancheStudioConversationAssistantRun,
  resolveCodevalancheStudioLocalAssistantRun,
} from "./codevalancheStudioChatPanelModel"
import { codevalancheMessageReactionTarget } from "./codevalancheMessageReactions.ts"
import type { CodevalancheStudioConversationReadModelTurn } from "./containers/codevalancheStudioConversationProjection"
import type { TranscriptForkPresentation } from "./transcript/timelineRowModel"
import { codevalancheTranscriptTurnRenderKey } from "./transcript/transcriptTurnRenderKey"
import { readCodevalancheStudioVoiceReplyId } from "./useCodevalancheStudioVoiceReply"
import { buildScopedTranscriptAnchorId } from "./transcript/markerResolution"
import { UnreadSentMessageActions } from "./UnreadMessageActions"
import { revealCodevalancheStudioSteerContinuation } from "./transcript/revealSteerContinuation.ts"
import { projectStudioAttachmentDelivery } from "./codevalancheStudioAttachmentDelivery"
import { isCodevalancheTranscriptChangedFilesFolded } from "./transcript/codevalancheTranscriptChangedFilesPlacement.ts"
import type { CodevalancheStudioChatRunMetadata } from "./codevalancheStudioChatPanelModel"

/** An intervention the run read and answered, after its live receipt is gone (a reload): no line, only its menu. */
const READ_INTERVENTION = Object.freeze({ phase: "read" as const, faded: false, line: "", action: null, canEdit: false })

type TranscriptRowInput = {
  liveStepsRunId?: string | null
  turn: CodevalancheStudioConversationReadModelTurn
  /** An answer of the agent's stands below this turn in the conversation: a read message says nothing more. */
  answeredBelow?: boolean
  /**
   * §5b.7 (mandate, 5 Dec 2026): the first row of the stretch the run wrote after reading this
   * intervention, when its read signal proved it (`resolveCodevalancheStudioSteerContinuations`).
   */
  continuationTargetId?: string | null
  /** §5b.2: a message of the person's stands below this turn: its changed files fold to one line by default. */
  beforeLatestTurn?: boolean
  /** #170: only the panel fields a row reads; the memoized row list compares exactly these. */
  input: CodevalancheTranscriptRowPanelInput
  /** Scalar conversation metadata hoisted out of the full conversation object so history edits do not invalidate unrelated rows. */
  conversationWorkspaceId?: string | null
  projectsAttentionDiscovery?: NonNullable<CodevalancheStudioChatPanelProps["conversation"]>["projectsAttentionDiscovery"]
  readConversationForReview?: () => CodevalancheStudioChatPanelProps["conversation"]
  /** Per-row run records pre-indexed by the row list so updates to other runs do not invalidate settled rows. */
  rowWorkspaceRun?: CodevalancheWorkspaceAgentLoopRun | null
  rowDesktopRun?: CodevalancheAgentStudioRunHistoryItem | null
  rowAttachmentDeliveryRun?: CodevalancheAgentStudioRunHistoryItem | null
  conversationKey?: string
  followUpSteerReceipts?: readonly CodevalancheStudioComposerSteerReceipt[]
  chatTranscriptSurfaceId: string
  handleQuoteSelection: (reference: StudioComposerQuoteReference) => void
  openAttachmentPreview: (attachment: CodevalancheStudioChatMessageAttachment) => void
  studioTranslator: CodevalancheTranslator
  transcriptOriginLabelByEntryId: ReadonlyMap<string, string>
  transcriptOriginPresentation: TranscriptForkPresentation
}

function buildResolvedRunMetadata(
  workspaceRun: CodevalancheWorkspaceAgentLoopRun | null,
  desktopRun: CodevalancheAgentStudioRunHistoryItem | null,
): {
  agentRun: CodevalancheStudioChatRunMetadata | null
  workspaceRun: CodevalancheWorkspaceAgentLoopRun | null
} {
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

/** Pure row adapter: keep ChatMessage as the keyed React child of the parent map. */
export function renderCodevalancheStudioConversationTurn(options: TranscriptRowInput) {
  const {
    turn, input, chatTranscriptSurfaceId, handleQuoteSelection,
    openAttachmentPreview, studioTranslator, transcriptOriginLabelByEntryId, transcriptOriginPresentation,
  } = options
  // Direct unit-test callers may still pass legacy list/conversation properties on the raw panel object.
  const rawPanel = options.input as Partial<Pick<CodevalancheStudioChatPanelProps, "conversation" | "agentLoopHistory" | "desktopAgentRunHistory">>
  const conversationWorkspaceId = options.conversationWorkspaceId !== undefined
    ? options.conversationWorkspaceId
    : rawPanel.conversation?.workspaceId ?? null
  const projectsAttentionDiscovery = options.projectsAttentionDiscovery !== undefined
    ? options.projectsAttentionDiscovery
    : rawPanel.conversation?.projectsAttentionDiscovery
  const hasPreResolvedRuns = options.rowWorkspaceRun !== undefined || options.rowDesktopRun !== undefined
  const fallbackWorkspaceRuns = rawPanel.agentLoopHistory ?? []
  const fallbackDesktopRunHistory = rawPanel.desktopAgentRunHistory ?? []
  const attachmentDeliveryHistory = options.rowAttachmentDeliveryRun !== undefined
    ? (options.rowAttachmentDeliveryRun ? [options.rowAttachmentDeliveryRun] : [])
    : fallbackDesktopRunHistory
  const reviewReport = conversationWorkspaceId
    ? {
        workspaceId: conversationWorkspaceId,
        get entries() {
          return options.readConversationForReview?.()?.entries ?? rawPanel.conversation?.entries ?? []
        },
      }
    : null
  const rowKey = codevalancheTranscriptTurnRenderKey(turn)
  const steerReceipts = resolveCodevalancheStudioComposerSteerReceiptsForTranscriptTurn({
    conversationKey: options.conversationKey ?? "",
    role: turn.role,
    transcriptMessageIds: [
      turn.id,
      turn.localEntryId,
      turn.serverEntryId,
      turn.localEntry?.id,
      turn.serverEntry?.id,
    ],
    receipts: options.followUpSteerReceipts ?? [],
  })
  // A message sent while the agent worked is the conversation's own bubble,
  // faded until the agent reads it, with one quiet line under it (owner
  // mockup, 24 Oct 2026). RETIRED HERE: the list of technical receipts.
  // §5b.7: "See what followed" -- one click to the first row of what the run did after reading it.
  const continuationTargetId = turn.role === "user" ? options.continuationTargetId ?? null : null
  const continuationMenu = continuationTargetId ? [{
    id: "see-what-followed",
    label: studioT("studio.midRun.seeWhatFollowed"),
    // COR-V: the destination may lie outside the mounted window -- open it there first, then land on that row.
    run: () => {
      if (typeof document === "undefined") return
      revealCodevalancheStudioSteerContinuation({ root: document, surfaceId: chatTranscriptSurfaceId, conversationKey: input.conversationId, targetId: continuationTargetId })
    },
  }] : undefined
  const withSteerReceipts = (message: ReactNode): ReactNode => {
    if (steerReceipts.length === 0) {
      if (!continuationMenu || !message) return message
      return (
        <CodevalancheStudioMidRunMessageFrame key={rowKey} testId="studio-chat-message-with-continuation" presentation={READ_INTERVENTION} menu={continuationMenu} continuationTargetId={continuationTargetId}>
          {message}
        </CodevalancheStudioMidRunMessageFrame>
      )
    }
    const receipt = steerReceipts[steerReceipts.length - 1]!
    const { discard } = receipt
    const menu = discard ? [...(continuationMenu ?? []), { id: "delete", label: studioT("studio.midRun.delete"), run: discard }] : continuationMenu
    return (
      <CodevalancheStudioMidRunMessageFrame
        key={rowKey}
        testId="studio-chat-message-with-steer-receipt"
        transcriptMessageId={buildCodevalancheStudioSteerMessageId(receipt.runId, receipt.messageId)}
        presentation={presentCodevalancheStudioMidRunSteer(receipt, options.answeredBelow === true)}
        onAction={receipt.retry}
        waitingActions={receipt.state === "steering"
          ? <UnreadSentMessageActions message={{ runId: receipt.runId, messageId: receipt.messageId, body: turn.body }} /> : null}
        menu={menu}
        continuationTargetId={continuationTargetId}
      >
        {message}
      </CodevalancheStudioMidRunMessageFrame>
    )
  }
  // Item 2 / item 14: one piece of an answer that steered messages split. The
  // run's "Worked for" line opens its first piece; its files, verdict and the
  // copy/branch footer close its last one, and only once the run has ended.
  const segment = turn.steerSegment ?? null
  const firstPiece = !segment || segment.index === 0
  const lastPiece = !segment || segment.index === segment.count - 1
  const hideMessageActions = Boolean(segment && (!lastPiece || segment.runLive))
  // The footer of the last piece copies and branches the whole answer.
  const messageBody = segment && lastPiece ? localizeCodevalancheRunStatusBody(segment.answerBody, studioTranslator) : undefined
  // Maintainer, 5 Dec 2026: a piece draws its own stretch of the run's steps, so a steered message sits between them in time order.
  const activityWindowFor = (run: { agentRun?: { id: string; durationMs?: number | null; status?: string; tasks?: CodevalancheStudioChatRunMetadata["tasks"] } | null; workspaceRun?: { id: string } | null }) =>
    segment && turn.role === "assistant" && segment.start !== undefined && segment.end !== undefined ? {
      start: segment.start, end: segment.end,
      afterSteer: segment.afterSteer ?? null, beforeSteer: segment.beforeSteer ?? null,
      answerBody: segment.answerBody, runLive: segment.runLive,
      finishedRunId: !segment.runLive && run.agentRun?.id && run.workspaceRun?.id !== run.agentRun.id ? run.agentRun.id : null,
      // Plan in chat 4.4: every piece folds under its own line, so each knows the whole run's time, end and plan.
      run: run.agentRun ? { durationMs: run.agentRun.durationMs ?? null, status: run.agentRun.status ?? null, tasks: run.agentRun.tasks ?? null } : null,
    } : null
  // A piece shows its own words; every other fact is still its entry's.
  const entry = segment && turn.serverEntry ? { ...turn.serverEntry, body: turn.body } : turn.serverEntry
  if (entry) {
    if (entry.projectsAction) return <CodevalancheStudioProjectsActionCard key={rowKey} action={entry.projectsAction}
      workspaceId={input.selectedWorkspace?.id || conversationWorkspaceId || ""}
      transcriptAnchorId={buildScopedTranscriptAnchorId(chatTranscriptSurfaceId, entry.id)} timestamp={eventTime(entry.createdAt, false) ?? undefined} />
    // A status Projects v2 wrote in the coordinator's chat is one event line, never a message (SPEC-SINCRONIZARE).
    const missionsEvent = firstPiece ? readCodevalancheMissionsEvent(entry.id, entry.body) : null
    if (missionsEvent) return withSteerReceipts(<CodevalancheStudioCoordinatorEventRow key={rowKey} event={missionsEvent} createdAt={entry.createdAt} />)
    const peerReceived = projectCodevalancheStudioPeerMessagePresentation(entry.id, entry.body)
    const peerMessage: { originLabel: string; body: string; peerConversationId?: string } | null = peerReceived
      ?? (firstPiece ? projectCodevalancheStudioPeerWokenTurnPresentation(turn.role, entry.body)
        ?? projectCodevalancheStudioProjectsOutcomeTurnPresentation(turn.role, entry.body) : null)
    const peerWorkspaceId = input.selectedWorkspace?.id || conversationWorkspaceId || ""
    const peerHref = peerMessage?.peerConversationId && peerWorkspaceId
      ? buildCodevalancheStudioFileRoute({ workspaceId: peerWorkspaceId, conversationId: peerMessage.peerConversationId }) : null
    // The received message already names its sender. The app's wake envelope
    // adds no transcript content; its pending delivery receipt still belongs here.
    if (isCodevalancheStudioHarnessFallbackEntry(entry)
      || (firstPiece && peerMessage && projectCodevalancheStudioPeerWokenTurnPresentation(turn.role, entry.body))) {
      return withSteerReceipts(entry.relatedId && turn.role === "user"
        ? <ProjectMessageWake key={rowKey} runId={entry.relatedId} conversationId={input.conversationId} /> : null)
    }
    // SOL-24n 0021: Claude Code's own turn is its notice on one line, never the person's bubble.
    if (isCodevalancheStudioHarnessTurnEntry(entry)) {
      return withSteerReceipts(firstPiece ? <CodevalancheStudioHarnessTurnLine key={rowKey} body={entry.body} createdAt={entry.createdAt} /> : null)
    }
    const relatedRun = hasPreResolvedRuns
      ? buildResolvedRunMetadata(options.rowWorkspaceRun ?? null, options.rowDesktopRun ?? null)
      : resolveCodevalancheStudioConversationAssistantRun({
          entry,
          workspaceRuns: fallbackWorkspaceRuns,
          desktopRunHistory: fallbackDesktopRunHistory,
        })
    const attachmentWorkspaceId = input.selectedWorkspace?.id || conversationWorkspaceId || ""
    const attachments = lastPiece ? buildChatMessageAttachments({
      attachments: entry.kind === "user" && relatedRun.workspaceRun?.attachments?.length
        ? relatedRun.workspaceRun.attachments
        : entry.attachments || [],
      workspaceId: attachmentWorkspaceId,
    }) : []
    const changedFileEvidence = projectCodevalancheStudioChangedFileEvidence({
      readableAssistant: entry.kind !== "user" &&
        isReadableCodevalancheDesktopAssistantConversationEntry(entry.body),
      relatedRunId: relatedRun.workspaceRun?.id || null,
      latestReviewRunId: input.latestReviewRunId,
      entryChangedPaths: entry.changedPaths ?? [],
      entryChangedFiles: entry.changedFiles ?? [],
      entryChangedFileDiffs: entry.changedFileDiffs ?? [],
      latestRunChangedPaths: relatedRun.workspaceRun?.changedPaths || [],
      latestReviewFileDiffs: input.latestReviewCompare?.files || [],
      latestReviewSnapshotId: input.latestReviewCompare?.base.snapshotId || null,
    })
    return withSteerReceipts(
      <ChatMessage
        conversationId={input.conversationId}
        visualProofRunId={lastPiece && turn.role === "assistant" ? entry.relatedId : null}
        surfaceId={chatTranscriptSurfaceId}
        onQuoteSelection={handleQuoteSelection}
        showChangeReview
        key={rowKey}
        id={segment ? turn.id : entry.id}
        reactionTarget={codevalancheMessageReactionTarget({ role: turn.role, id: entry.id, runId: entry.relatedId })}
        voiceReplyId={readCodevalancheStudioVoiceReplyId(turn)}
        role={turn.role}
        title={entry.title}
        ownerInputRunId={entry.kind === "user" ? entry.relatedId : undefined}
        body={peerMessage?.body ?? describeCodevalancheStudioProjectsContextBody(entry.body, entry.promptOrigin) ?? (turn.role === "assistant" ? localizeCodevalancheRunStatusBody(entry.body, studioTranslator) : entry.body)}
        projectsAttentionBlock={entry.projectsAttentionBlock}
        projectsAttentionDiscovery={projectsAttentionDiscovery}
        originLabel={firstPiece ? peerMessage?.originLabel ?? transcriptOriginLabelByEntryId.get(entry.id) ?? describeCodevalancheStudioPromptOrigin(turn.role, entry.title, entry.promptOrigin) : null}
        originHref={firstPiece ? peerHref : null}
        fromAgent={firstPiece && peerReceived?.direction === "received" ? { conversationId: peerReceived.peerConversationId, title: peerReceived.peerTitle } : null}
        toAgent={firstPiece && peerReceived?.direction === "sent" ? { conversationId: peerReceived.peerConversationId, title: peerReceived.peerTitle } : null}
        // #86: a Studio annotation row (no run of its own) keeps its label after a reload; a run's turn shows its verdict.
        statusLabel={entry.relatedId ? null : entry.id.startsWith("desktop-rate-limit-reached-") ? studioTranslator.t("studio.subscriptions.pace.exhausted") : typeof entry.statusLabel === "string" ? entry.statusLabel : null}
        forkDividerLabel={describeTranscriptForkDivider(transcriptOriginPresentation.dividers.get(entry.id))}
        hasRuntimeGeneratedNormalSuccessReceipt={lastPiece && entry.hasRuntimeGeneratedNormalSuccessReceipt === true}
        hideMessageActions={hideMessageActions} messageBody={messageBody}
        // 13 Oct 2026 (lane A): a whole answer draws its run's steps between its words; a steered piece does not.
        interleaveActivity={!segment}
        activityWindow={activityWindowFor(relatedRun)}
        // Provenance for the legacy status re-render, and only
        // for the PERSISTED transcript row, whose `relatedId` IS
        // the runId that wrote it. "Agent row with a relatedId"
        // is three families wider than that, and one of them is
        // built by live Romanian-writing code — see the predicate.
        runtimeWrittenTranscript={isCodevalancheStudioRuntimeWrittenTranscriptEntry(entry)}
        terminalVerdict={turn.terminalVerdict}
        attachments={entry.kind === "user" ? projectStudioAttachmentDelivery(attachments, {
          runId: relatedRun.agentRun?.id ?? entry.relatedId,
          workspaceId: attachmentWorkspaceId,
          conversationId: input.conversationId,
        }, attachmentDeliveryHistory) : attachments}
        createdAt={entry.createdAt}
        workspaceId={input.selectedWorkspace?.id || conversationWorkspaceId || ""}
      workspaceRoot={input.selectedWorkspace?.rootDir ?? null}
        onPreviewAttachment={openAttachmentPreview}
        copied={input.copiedChatMessageId === entry.id}
        onCopy={input.onCopyChatMessage}
        onBranch={input.onBranchChatMessage}
        lifecycleAction={input.lifecycleAction}
        agentRun={firstPiece ? relatedRun.agentRun : null}
        workspaceAgentRun={lastPiece ? relatedRun.workspaceRun : null}
        changedPaths={lastPiece ? changedFileEvidence.changedPaths : []}
        changedFiles={lastPiece ? changedFileEvidence.changedFiles : []}
        changedFileDiffs={lastPiece ? changedFileEvidence.changedFileDiffs : []}
        reviewSnapshotId={changedFileEvidence.reviewSnapshotId}
        renderReviewEvidence={lastPiece && changedFileEvidence.changedPaths.length
          ? reviewEvidenceFor(attachmentWorkspaceId, input.conversationId, reviewReport, entry) : undefined}
        coordinationFileDiffs={lastPiece ? entry.coordinationFileDiffs : undefined}
        changedFilesCollapsed={isCodevalancheTranscriptChangedFilesFolded({ toggled: Boolean(input.collapsedChangedFilesByMessageId[entry.id]), beforeLatestTurn: options.beforeLatestTurn === true })}
        onToggleChangedFiles={input.onToggleChangedFiles}
        onUndoChangedFiles={input.onUndoChangedFiles}
        onReviewFileDecision={input.onReviewFileDecision}
        onReviewHunkDecision={input.onReviewHunkDecision}
        onApplyHunkChoices={input.onApplyHunkChoices}
        onReviewHunkComment={input.onReviewHunkComment}
        onReviewHunkCommentEdit={input.onReviewHunkCommentEdit}
        onReviewHunkCommentDelete={input.onReviewHunkCommentDelete}
        aiReviewDecisions={input.aiReviewDecisions}
        aiReviewComments={entry.origin && entry.origin.taskId !== input.conversationId ? {} : input.aiReviewComments}
      />,
    )
  }

  const localEntry = segment && turn.localEntry ? { ...turn.localEntry, body: turn.body } : turn.localEntry
  if (!localEntry) return null
  if (projectCodevalancheStudioPeerWokenTurnPresentation(localEntry.role, localEntry.body)) return withSteerReceipts(localEntry.runId
    ? <ProjectMessageWake key={rowKey} runId={localEntry.runId} conversationId={input.conversationId} /> : null)
  const relatedRun = hasPreResolvedRuns
    ? buildResolvedRunMetadata(options.rowWorkspaceRun ?? null, options.rowDesktopRun ?? null)
    : resolveCodevalancheStudioLocalAssistantRun({
        localEntry,
        workspaceRuns: fallbackWorkspaceRuns,
        desktopRunHistory: fallbackDesktopRunHistory,
      })
  const attachmentWorkspaceId = input.selectedWorkspace?.id || conversationWorkspaceId || ""
  return withSteerReceipts(
    <ChatMessage
      conversationId={input.conversationId}
      visualProofRunId={lastPiece && localEntry.role === "assistant" ? localEntry.runId : null}
      surfaceId={chatTranscriptSurfaceId}
      onQuoteSelection={handleQuoteSelection}
      showChangeReview
      key={rowKey}
      id={segment ? turn.id : localEntry.id}
      reactionTarget={codevalancheMessageReactionTarget(localEntry)}
      voiceReplyId={readCodevalancheStudioVoiceReplyId(turn)}
      role={localEntry.role}
      ownerInputRunId={localEntry.role === "user" ? localEntry.runId : undefined}
      title={localEntry.title}
      originLabel={describeCodevalancheStudioPromptOrigin(localEntry.role, localEntry.title)}
      body={localEntry.role === "assistant" ? localizeCodevalancheRunStatusBody(localEntry.body, studioTranslator) : localEntry.body}
      isStreaming={segment ? segment.open : localEntry.status === "thinking" || localEntry.status === "responding" || localEntry.status === "running_tool"}
      hideMessageActions={hideMessageActions} messageBody={messageBody}
      // 13 Oct 2026 (lane A): the running turn's steps, between the words it has written so far.
      interleaveActivity={!segment}
      liveActivityRunId={localEntry.role === "assistant" && localEntry.runId === options.liveStepsRunId ? localEntry.runId : null}
      activityWindow={activityWindowFor(relatedRun)}
      status={turn.liveStatus}
      statusLabel={localEntry.id.startsWith("desktop-rate-limit-reached-") ? studioTranslator.t("studio.subscriptions.pace.exhausted") : localEntry.statusLabel ?? null}
      terminalVerdict={turn.terminalVerdict}
      errorMessage={localEntry.errorMessage ?? null}
      attachments={localEntry.role === "user"
        ? projectStudioAttachmentDelivery(buildChatMessageAttachments({
          // The temporary prompt keeps the same ready previews as its former standalone bubble.
          attachments: localEntry.id === "pending-agent-prompt"
            ? input.pendingPromptAttachments.filter((attachment) => attachment.status === "ready")
            : localEntry.attachments || [],
          workspaceId: attachmentWorkspaceId,
        }), {
          runId: localEntry.runId,
          workspaceId: attachmentWorkspaceId,
          conversationId: input.conversationId,
        }, attachmentDeliveryHistory)
        : []}
      createdAt={localEntry.createdAt}
      workspaceId={input.selectedWorkspace?.id || conversationWorkspaceId || ""}
      workspaceRoot={input.selectedWorkspace?.rootDir ?? null}
      onPreviewAttachment={openAttachmentPreview}
      copied={input.copiedChatMessageId === localEntry.id}
      onCopy={input.onCopyChatMessage}
      onBranch={input.onBranchChatMessage}
      lifecycleAction={input.lifecycleAction}
      agentRun={firstPiece ? relatedRun.agentRun : null}
      workspaceAgentRun={lastPiece ? relatedRun.workspaceRun : null}
      changedPaths={[]}
      changedFiles={[]}
      changedFileDiffs={[]}
      changedFilesCollapsed={false}
      onToggleChangedFiles={input.onToggleChangedFiles}
      onUndoChangedFiles={input.onUndoChangedFiles}
      onReviewFileDecision={input.onReviewFileDecision}
      onReviewHunkDecision={input.onReviewHunkDecision}
      onApplyHunkChoices={input.onApplyHunkChoices}
      onReviewHunkComment={input.onReviewHunkComment}
      onReviewHunkCommentEdit={input.onReviewHunkCommentEdit}
      onReviewHunkCommentDelete={input.onReviewHunkCommentDelete}
      aiReviewDecisions={input.aiReviewDecisions}
      aiReviewComments={input.aiReviewComments}
    />,
  )
}

/** The one line a forked conversation carries where its copied messages begin (Q28). */
function describeTranscriptForkDivider(divider: { readonly sourceTitle: string | null } | undefined): string | null {
  if (!divider) return null
  return divider.sourceTitle
    ? studioT("studio.transcript.forkedFrom", { title: divider.sourceTitle })
    : studioT("studio.transcript.forkedFromAnotherConversation")
}
