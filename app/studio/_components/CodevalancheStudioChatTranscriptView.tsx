"use client"

import { useCodevalancheStudioProjectSetup } from "./codevalancheStudioProjectKind.ts"
import dynamic from "next/dynamic"
import { SubagentGroupRow } from "./CodevalancheSubagentGroupRow"
import { isCodevalancheRunChangesCardInTranscript, isCodevalancheTranscriptNewBelow } from "./transcript/codevalancheTranscriptChangedFilesPlacement.ts"
import type { ComponentProps } from "react"
import { Fragment, memo, useEffect, useMemo, useState } from "react"
import { collectCodevalancheStudioConversationTouchedFiles, publishCodevalancheStudioConversationTouchedFiles } from "./codevalancheStudioConversationTouchedFiles.ts"
import { ArrowDown, Sparkles } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/screen-states"
import { translateCodevalancheStudio as studioT, useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { PLATFORM_ICON_MD_CLASS } from "@/lib/ui/interaction-styles"
import { ChatMessage } from "./CodevalancheStudioChatTimeline"
import { CodevalancheStudioChatAwayLine } from "./CodevalancheStudioChatAwayLine"
import { ArcadeTranscript, arcadeAnnouncement } from "./CodevalancheArcadeMessageSlot"
import { CodevalancheStudioTranscriptSurface } from "./CodevalancheStudioChatMessageView"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CodevalancheStudioCoordinatorEmpty, shouldShowCoordinatorGreeting } from "./CodevalancheStudioCoordinatorNotices.tsx"
import { CodevalancheStudioConversationVideos } from "./CodevalancheStudioConversationVideo"
import { CodevalancheStudioThreadNotStarted } from "./CodevalancheStudioThreadNotStarted.tsx"
import { CodevalancheStudioCoordinatorActivity } from "./CodevalancheStudioCoordinatorActivity.tsx"
import { CodevalancheStudioCoordinatorWorkedLine } from "./CodevalancheStudioCoordinatorWorkedLine.tsx"
import { CodevalancheStudioTranscriptCollapsedHistory } from "./transcript/CodevalancheStudioTranscriptCollapsedHistory"
import { useCodevalancheTranscriptWindow } from "./transcript/useCodevalancheTranscriptWindow.ts"
import { planTranscriptForkPresentation } from "./transcript/timelineRowModel"
import { CodevalancheStudioDeferredChatTranscriptMount } from "./CodevalancheStudioDeferredChatTranscriptMount"
import { CodevalancheStudioRunStatusAnnouncer } from "./CodevalancheStudioRunStatusAnnouncer"
import { CodevalancheStudioReadAloudPreferences } from "./CodevalancheStudioReadAloud.tsx"
import { CodevalancheStudioMessageReactionsProvider } from "./CodevalancheStudioMessageReactions"
import { CodevalancheVoiceModeLiveBubbles } from "./CodevalancheVoiceModeChat"
import { useCodevalancheVoiceModeLive, useCodevalancheVoiceModeShowsChat } from "./codevalancheVoiceModeLive.ts"
import { selectStudioQueuedRowsNotYetInConversation } from "./codevalancheStudioComposerFollowUpQueueModel"
import { STUDIO_ROUND_ICON_BUTTON_CLASS } from "./codevalancheStudioChatPanelShared"
import { buildChatMessageAttachments, formatLatestAgentRunChatBody } from "./codevalancheStudioChatPanelModel"
import type { renderCodevalancheStudioConversationTurn } from "./codevalancheStudioChatTranscriptRow"
import { CodevalancheStudioTranscriptTurnRows } from "./transcript/CodevalancheStudioTranscriptTurnRows"
import { CodevalancheStudioLostMessageBubbles, CodevalancheStudioMidRunQuietContext, CodevalancheStudioQueuedMessageBubbles } from "./CodevalancheStudioMidRunMessage"
import { useCodevalancheStudioShowsLostMessage } from "./useCodevalancheStudioNewTaskScreen"
import { buildCodevalancheStudioComposerFollowUpNotice } from "./codevalancheStudioComposerFollowUpNoticeModel"
import { buildStudioChatConversationKey } from "./containers/studioConversationChatState"
import { getCodevalancheStudioModelDriverId } from "./codevalancheStudioModelPickerGroups"
import { useCodevalancheChatAttachmentPreviewState } from "./useCodevalancheChatAttachmentPreview"
import type { StudioComposerQuoteReference } from "./codevalancheStudioComposerReferenceModel"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { resolveCodevalancheLiveStepsRunId } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { forgetSettledStudioRequestDrafts, studioRequestDraftScope } from "./codevalancheStudioRequestDrafts"
import { hasCodevalancheUnreadMidRunMessage } from "./codevalancheStudioMidRunMessageModel"

// Only this control subscribes to speech while the reader is away from the end.
function ReturnToLatest({ ownerId, newBelow, onReturn }: { ownerId: string; newBelow: boolean; onReturn: () => void }) {
  const forming = useCodevalancheVoiceModeLive(ownerId)?.forming
  const caption = forming?.text?.trim()
  const label = studioT(newBelow ? "studio.core.seeWhatsNew" : "studio.core.scrollToLatestMessage")
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
      <Button
        variant="unstyled"
        size="unstyled"
        type="button"
        onClick={onReturn}
        aria-label={label}
        data-testid="studio-chat-scroll-to-latest" data-new-below={newBelow ? "true" : undefined}
        className={newBelow || forming
          ? "cv-surface-enter pointer-events-auto inline-flex max-w-[90%] h-[var(--cv-control-md)] items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 text-platform-caption font-medium text-[var(--cv-fg)] shadow-[var(--shadow-lg)] ui-hover-surface"
          : `pointer-events-auto size-[var(--cv-control-md)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-[var(--codevalanche-neutral-700)] shadow-[var(--shadow-lg)] ui-hover-surface ${STUDIO_ROUND_ICON_BUTTON_CLASS}`}
      >
        {forming ? (
          <span aria-hidden="true" data-testid="studio-voice-reader-caption" className="flex min-w-0 items-center gap-2">
            <span className="cv-voice-caret shrink-0" />
            <span className="flex min-w-0 justify-end overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,transparent,black_1rem)] pl-4"><bdi className="shrink-0">{caption ? Array.from(caption).slice(-90).join("") : studioT("studio.remaining.voiceMode.ui.liveMessage")}</bdi></span>
          </span>
        ) : newBelow ? <span>{label}</span> : null}
        <ArrowDown aria-hidden="true" className={`${PLATFORM_ICON_MD_CLASS} shrink-0`} />
      </Button>
    </div>
  )
}

const AgentActivityLedger = dynamic(() => import("./CodevalancheStudioAgentActivityLedger").then((module) => module.AgentActivityLedger), { ssr: false })
const CodevalancheResponseTimeline = dynamic(() => import("./CodevalancheResponseTimeline").then((module) => module.CodevalancheResponseTimeline), { ssr: false })
const CodevalancheStudioLiveTurnImages = dynamic(() => import("./CodevalancheStudioLiveTurnImages").then((module) => module.CodevalancheStudioLiveTurnImages), { ssr: false })

type Props = {
  input: CodevalancheStudioChatPanelProps
  /** The voice and speed from Settings that Read aloud under a reply uses. */
  readAloudVoice: ComponentProps<typeof CodevalancheStudioReadAloudPreferences.Provider>["value"]
  chatTranscriptSurfaceId: string
  collapsedConversationTurns: ComponentProps<typeof CodevalancheStudioTranscriptCollapsedHistory>["turns"]
  conversationEntries: readonly unknown[]
  deferredTranscriptSize: number
  followUpNotice: ReturnType<typeof buildCodevalancheStudioComposerFollowUpNotice>
  handleQuoteSelection: (reference: StudioComposerQuoteReference) => void
  hasVisibleThreadContent: boolean
  isNewConversationDraft: boolean
  latestRunAlreadyInConversation: boolean
  openAttachmentPreview: ReturnType<typeof useCodevalancheChatAttachmentPreviewState>["openAttachmentPreview"]
  pendingPromptAlreadyInConversation: boolean
  renderedConversationTurns: Array<Parameters<typeof renderCodevalancheStudioConversationTurn>[0]["turn"]>
  selectedChatModelDriverId: ReturnType<typeof getCodevalancheStudioModelDriverId> | null
  shouldRenderResponseTimeline: boolean
  shouldShowActivityLedgerInThread: boolean
  studioTranslator: ReturnType<typeof useCodevalancheStudioLocalization>["translator"]
  terminalVerdictAlreadyInTranscript: boolean
  transcriptOriginLabelByEntryId: ReturnType<typeof planTranscriptForkPresentation>["labels"]
  transcriptOriginPresentation: ReturnType<typeof planTranscriptForkPresentation>
  transcriptWindow: ReturnType<typeof useCodevalancheTranscriptWindow>
  visibleConversationTurns: readonly unknown[]
  visibleLocalEntries: readonly unknown[]
}

export const CodevalancheStudioChatTranscriptView = memo(function CodevalancheStudioChatTranscriptView(input_: Props) {
  const {
    input, chatTranscriptSurfaceId, collapsedConversationTurns, conversationEntries,
    deferredTranscriptSize, followUpNotice, handleQuoteSelection,
    hasVisibleThreadContent, isNewConversationDraft: isDraftConversation,
    latestRunAlreadyInConversation, openAttachmentPreview, pendingPromptAlreadyInConversation,
    renderedConversationTurns, selectedChatModelDriverId, shouldRenderResponseTimeline,
    shouldShowActivityLedgerInThread, studioTranslator, terminalVerdictAlreadyInTranscript,
    transcriptOriginLabelByEntryId, transcriptOriginPresentation, transcriptWindow,
    visibleConversationTurns, visibleLocalEntries,
  } = input_
  const requestDraftScope = studioRequestDraftScope(input.composerDraftStorageSubject, input.selectedWorkspace?.id, input.conversationId)
  useEffect(() => {
    if (requestDraftScope) forgetSettledStudioRequestDrafts(requestDraftScope, input.desktopAgentProjection)
  }, [requestDraftScope, input.desktopAgentProjection])
  const childRun = !shouldRenderResponseTimeline && !input.isRunningAgent ? input.desktopAgentProjection : null
  const liveStepsRunId = resolveCodevalancheLiveStepsRunId(input.desktopAgentProjection, input.admittedDesktopRunId)
  // §5b.8 (5 Dec 2026): when the reader has left the tail and something new arrives
  // below, the way back says so ("See what's new ↓"); with nothing new it stays the arrow.
  const tailTurn = renderedConversationTurns[renderedConversationTurns.length - 1]
  const tailSignature = tailTurn ? `${tailTurn.id}:${tailTurn.body.length}` : ""
  const [tailWhenLeft, setTailWhenLeft] = useState<string | null>(null)
  useEffect(() => { setTailWhenLeft(input.showScrollToBottom ? (current) => current ?? tailSignature : null) }, [input.showScrollToBottom, tailSignature])
  const newBelow = isCodevalancheTranscriptNewBelow({ awayFromTail: Boolean(input.showScrollToBottom), tailWhenLeft, tail: tailSignature })
  // 1.1.36, bug 13: the files this conversation's turns changed, for the Changes panel's "This conversation".
  const touchedWorkspaceId = input.selectedWorkspace?.id ?? null
  useEffect(() => {
    if (!touchedWorkspaceId || !input.conversationId) return
    publishCodevalancheStudioConversationTouchedFiles(touchedWorkspaceId, input.conversationId, collectCodevalancheStudioConversationTouchedFiles(conversationEntries), input.historyOlderRemaining)
  }, [touchedWorkspaceId, input.conversationId, conversationEntries, input.historyOlderRemaining])
  const projectKind = useCodevalancheStudioProjectSetup(touchedWorkspaceId)?.kind
  const coordinator = useCodevalancheStudioCoordinator()
  const coordinatorConversation = !!coordinator && coordinator.workspaceId === input.selectedWorkspace?.id
    && coordinator.conversationId === input.conversationId
  // Only the latest successful answer can offer follow-up work.
  const lastResult = !coordinatorConversation && !isDraftConversation
    ? renderedConversationTurns.findLast(turn => turn.role === "assistant" && turn.terminalVerdict) : null
  const suggestedRun = lastResult?.terminalVerdict === "success" ? lastResult.runId : null
  // The greeting goes away with the first message, not when the coordinator later records a goal (Maintainer, 11 Nov 2026).
  const coordinatorBeforeGoal = shouldShowCoordinatorGreeting({ coordinatorConversation: !!coordinatorConversation, goal: coordinator?.summary?.goal, hasMessages: hasVisibleThreadContent })
  // Hands-free: the words being said form at the end of the conversation, where
  // the message they become will be, and the running turn's live status stays
  // UNDER them. Until 10 Nov 2026 they formed under that status while a run was
  // live, and then jumped above it when they were sent (a message steered into
  // the run is part of the conversation): the owner saw his words "now above,
  // now below" the agent's working area.
  const voiceOwnerId = `${input.selectedWorkspace?.id ?? ""}:${input.conversationId}`
  // A new, still empty conversation shows the chat while voice mode runs, so the live bubble has its place.
  const voiceShowsChat = useCodevalancheVoiceModeShowsChat(voiceOwnerId)
  // So does New task while a message that could not start stands in it.
  const showsLostMessage = useCodevalancheStudioShowsLostMessage(input)
  const isNewConversationDraft = isDraftConversation && !voiceShowsChat && !showsLostMessage
  const shownVoiceMessages = useMemo(() => {
    if (!voiceShowsChat) return []
    const rows = renderedConversationTurns.filter(turn => turn.role === "user")
      .map(turn => ({ text: turn.body, createdAt: turn.localEntry?.createdAt ?? turn.createdAt }))
    for (const row of selectStudioQueuedRowsNotYetInConversation(input.queuedPrompts, renderedConversationTurns)) {
      rows.push({ text: row.body, createdAt: row.createdAt })
    }
    if (input.pendingPrompt && input.pendingPromptCreatedAt && !pendingPromptAlreadyInConversation) {
      rows.push({ text: input.pendingPrompt, createdAt: input.pendingPromptCreatedAt })
    }
    return rows
  }, [voiceShowsChat, renderedConversationTurns, input.queuedPrompts, input.pendingPrompt, input.pendingPromptCreatedAt, pendingPromptAlreadyInConversation])
  const voiceBubbles = <CodevalancheVoiceModeLiveBubbles
    ownerId={voiceOwnerId}
    shownUserTexts={shownVoiceMessages} />
  // Messages waiting for the end of the turn: faded bubbles, in order (owner mockup, 24 Oct 2026).
  // 1.1.69.4 (owner, 16 Nov 2026): while a run is live they stand ABOVE its working
  // row, so "Working · …" is always the last line, under the newest owner message.
  // Keep the reserved editor mounted when the queue moves past the live status.
  const ownerWaitingBubbles = <Fragment key={JSON.stringify(["waiting", input.selectedWorkspace?.id ?? input.conversation?.workspaceId ?? null, input.conversationId])}>
    <CodevalancheStudioQueuedMessageBubbles
      input={input}
      chatTranscriptSurfaceId={chatTranscriptSurfaceId}
      openAttachmentPreview={openAttachmentPreview}
      conversationTurns={renderedConversationTurns}
    />
    <CodevalancheStudioLostMessageBubbles
      input={input}
      chatTranscriptSurfaceId={chatTranscriptSurfaceId}
      openAttachmentPreview={openAttachmentPreview}
    />
  </Fragment>
  return (
        <CodevalancheStudioReadAloudPreferences.Provider value={input_.readAloudVoice}>
        <CodevalancheStudioMessageReactionsProvider workspaceId={input.selectedWorkspace?.id ?? input.conversation?.workspaceId ?? null}
          conversationId={isDraftConversation ? null : input.conversationId} liveRunId={liveStepsRunId}>
        <CodevalancheStudioMidRunQuietContext.Provider value={voiceShowsChat}>
        <CodevalancheStudioTranscriptSurface isNewConversationDraft={isNewConversationDraft}
          scrollRef={input.chatScrollRef} onScroll={input.onScroll} onWheel={input.onWheel}
          scrollTail={<>
            {/*
              The screen-reader channel for the run's own lifecycle. Mounted
              unconditionally and OUTSIDE the timeline, because a live region
              that appears together with its first message is silent for that
              message -- and the first message is the one that matters
              ("Approval needed", "Run failed"). It draws nothing.
            */}
            <CodevalancheStudioRunStatusAnnouncer
              projection={arcadeAnnouncement(input.desktopAgentProjection)}
              isRunningAgent={input.isRunningAgent}
              runningStatusLabel={input.runningStatusLabel}
            />
            <div
              ref={input.anchorSpacerRef}
              data-testid="chat-anchor-spacer"
              aria-hidden="true"
              className="pointer-events-none"
            />
          </>} overlay={<>

          {!isNewConversationDraft && input.showScrollToBottom ? (
            <ReturnToLatest ownerId={voiceOwnerId} newBelow={newBelow} onReturn={() => input.onScrollToBottom("smooth")} />
          ) : null}
        </>}>
              {coordinatorBeforeGoal ? <CodevalancheStudioCoordinatorEmpty /> : null}
              {input.showInitialBrief && input.intakeReport && input.selectedWorkspace ? (
                <ChatMessage
                  conversationId={input.conversationId}
                  surfaceId={chatTranscriptSurfaceId}
                  onQuoteSelection={handleQuoteSelection}
                  showChangeReview
                  id="initial-brief"
                  role="user"
                  title={studioT("studio.core.initialBrief")}
                  body={input.intakeReport.brief.value}
                  createdAt={input.selectedWorkspace.createdAt}
                  workspaceId={input.selectedWorkspace.id}
                  workspaceRoot={input.selectedWorkspace.rootDir}
                  onPreviewAttachment={openAttachmentPreview}
                  copied={input.copiedChatMessageId === "initial-brief"}
                  onCopy={input.onCopyChatMessage}
                  onBranch={input.onBranchChatMessage}
                  lifecycleAction={input.lifecycleAction}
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
                />
              ) : !hasVisibleThreadContent && !coordinatorConversation && !voiceShowsChat && !showsLostMessage ? (
                <div className="flex h-full min-h-[var(--cv-size-chat-transcript-view-min-h)] items-center justify-center px-4 text-center">
                  <CodevalancheStudioThreadNotStarted workspaceId={input.selectedWorkspace?.id} conversationId={input.conversationId}><CodevalancheStudioConversationVideos conversationId={input.conversationId}>{input.readOnlyReason ? null : <div>
                    <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--cv-surface-raised)] text-[var(--cv-fg-muted)]">
                      <Sparkles className="h-5 w-5" />
                    </div>
                    <EmptyState variant="inline" className="mt-4 text-platform-body font-semibold text-[var(--codevalanche-neutral-900)]" message={studioT(projectKind ? "studio.projectKind.emptyTitle" : "studio.core.startWithABrief")} />
                    <p className="mt-2 text-platform-caption leading-[1.5] text-[var(--cv-fg-muted)]">
                      {/* Q45: with a project selected, "create or select one" was
                          an instruction the person had already followed. */}
                      {projectKind ? studioT(`studio.projectKind.empty.${projectKind}`) : input.selectedWorkspace
                        ? studioT("studio.core.askTheAgentAnythingAboutThisProject")
                        : studioT("studio.core.createAWorkspaceOrSelectOneThenChatWithTheAgentHere")}
                    </p>
                  </div>}</CodevalancheStudioConversationVideos></CodevalancheStudioThreadNotStarted>
                </div>
              ) : null}
              {/* S6: the legacy source-decision diagnostics (ProjectIntake /
                  ImplementationBrief) are not chat content. No current producer
                  writes them. */}
              {coordinator?.conversationId === input.conversationId ? <CodevalancheStudioCoordinatorActivity /> : null}
              <CodevalancheStudioDeferredChatTranscriptMount
                key={input.conversationId}
                conversationKey={input.conversationId}
                transcriptSize={deferredTranscriptSize}
                runActive={input.isRunningAgent}
                coordinator={coordinatorConversation}
                totalTurns={visibleConversationTurns.length}
                collapsedTurns={collapsedConversationTurns.length}
                windowed={transcriptWindow.window.windowed}
                children={() => (
                  <>
              <CodevalancheStudioTranscriptCollapsedHistory
                turns={collapsedConversationTurns}
                onShowEarlier={transcriptWindow.showEarlier}
                onShowAll={transcriptWindow.showAll}
                historyIncomplete={input.historyIncomplete}
                historyLoading={input.historyLoading}
                historyOlderRemaining={input.historyOlderRemaining}
                onRetryHistory={input.onRetryHistory}
              />
              {/* #170: memoized rows -- a streamed tick renders the live row, not the settled ones. */}
              <ArcadeTranscript workspaceId={input.selectedWorkspace?.id || input.conversation?.workspaceId || ""}
                conversationId={input.conversationId} locale={studioTranslator.locale} turns={renderedConversationTurns}>
              <CodevalancheStudioTranscriptTurnRows
                turns={renderedConversationTurns}
                suggestedRun={coordinatorConversation || isDraftConversation ? undefined : suggestedRun}
                includeFirstPrompt={!input.historyOlderRemaining && !transcriptWindow.window.windowed && !collapsedConversationTurns.length}
                liveStepsRunId={liveStepsRunId}
                input={input}
                conversationKey={buildStudioChatConversationKey(
                  input.selectedWorkspace?.id || input.conversation?.workspaceId || "",
                  input.conversationId,
                )}
                followUpSteerReceipts={followUpNotice?.sent ?? []}
                chatTranscriptSurfaceId={chatTranscriptSurfaceId}
                handleQuoteSelection={handleQuoteSelection}
                openAttachmentPreview={openAttachmentPreview}
                studioTranslator={studioTranslator}
                transcriptOriginLabelByEntryId={transcriptOriginLabelByEntryId}
                transcriptOriginPresentation={transcriptOriginPresentation}
              />
              {/* Plan in chat 5.4: after the Coordinator's last words, how long the mission worked and with how many agents. */}
              {coordinatorConversation ? <CodevalancheStudioCoordinatorWorkedLine running={!!input.isRunningAgent} /> : null}
              {input.latestRun && !latestRunAlreadyInConversation && conversationEntries.length === 0 && visibleLocalEntries.length === 0 ? (
                <ChatMessage
                  conversationId={input.conversationId}
                  surfaceId={chatTranscriptSurfaceId}
                  onQuoteSelection={handleQuoteSelection}
                  showChangeReview
                  id={`latest-run-${input.latestRun.id}`}
                  role="assistant"
                  title={studioT("studio.core.latestAgentRun")}
                  body={formatLatestAgentRunChatBody(input.latestRun)}
                  createdAt={input.latestRun.completedAt}
                  workspaceId={input.selectedWorkspace?.id || input.conversation?.workspaceId || ""}
      workspaceRoot={input.selectedWorkspace?.rootDir ?? null}
                  onPreviewAttachment={openAttachmentPreview}
                  copied={input.copiedChatMessageId === `latest-run-${input.latestRun.id}`}
                  onCopy={input.onCopyChatMessage}
                  onBranch={input.onBranchChatMessage}
                  lifecycleAction={input.lifecycleAction}
                  agentRun={input.latestRun}
                  workspaceAgentRun={input.latestRun}
                  changedPaths={input.latestRun.changedPaths ?? []}
                  changedFiles={[]}
                  changedFileDiffs={input.latestReviewCompare?.files || []}
                  reviewSnapshotId={input.latestReviewCompare?.base.snapshotId || null}
                  changedFilesCollapsed={Boolean(input.collapsedChangedFilesByMessageId[`latest-run-${input.latestRun.id}`])}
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
                />
              ) : null}

            {shouldShowActivityLedgerInThread && input.activityLedger ? (
              <AgentActivityLedger
                report={input.activityLedger}
                conversationId={input.conversationId}
              />
            ) : null}

            {input.pendingPrompt ? (
              <>
                {!pendingPromptAlreadyInConversation ? (
                  <ChatMessage
                    conversationId={input.conversationId}
                    surfaceId={chatTranscriptSurfaceId}
                    onQuoteSelection={handleQuoteSelection}
                    showChangeReview
                    id="pending-agent-prompt"
                    role="user"
                    title={studioT("studio.core.you")}
                    body={input.pendingPrompt}
                    attachments={buildChatMessageAttachments({
                      attachments: input.pendingPromptAttachments.filter((attachment) =>
                        attachment.status === "ready",
                      ),
                      workspaceId: input.selectedWorkspace?.id || input.conversation?.workspaceId || "",
                    })}
                    createdAt={input.pendingPromptCreatedAt}
                    workspaceId={input.selectedWorkspace?.id || input.conversation?.workspaceId || ""}
      workspaceRoot={input.selectedWorkspace?.rootDir ?? null}
                    onPreviewAttachment={openAttachmentPreview}
                    copied={input.copiedChatMessageId === "pending-agent-prompt"}
                    onCopy={input.onCopyChatMessage}
                    onBranch={input.onBranchChatMessage}
                    lifecycleAction={input.lifecycleAction}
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
                  />
                ) : null}
              </>
              ) : null}
              </ArcadeTranscript>
                  </>
                )}
              />
            {/*
              No goal card here any more. There is exactly ONE, fused to the
              composer with the other status banners -- see the goal banner
              below. Rendering the list up in the transcript as well split
              the same goals across two cards at two ends of the screen.
            */}
            {/* #200: the running turn's generated pictures, under its words; the written turn carries them after. */}
            <CodevalancheStudioLiveTurnImages
              runId={liveStepsRunId}
              workspaceId={input.selectedWorkspace?.id ?? null}
              onPreviewAttachment={openAttachmentPreview}
            />
            {input.isRunningAgent ? ownerWaitingBubbles : null}
            {/* The person's words, forming: last in the conversation, above the run's live status, running or not. */}
            {voiceBubbles}
            {childRun?.runId && childRun.childActivities?.length ? (
              <SubagentGroupRow parentEnded part={{
                kind: "children", id: "children:" + childRun.runId, runId: childRun.runId, activities: childRun.childActivities,
              }} />
            ) : null}
            {shouldRenderResponseTimeline ? (
              <CodevalancheResponseTimeline
                key={JSON.stringify([input.selectedWorkspace?.id ?? input.conversation?.workspaceId ?? null, input.conversationId])}
                projection={input.desktopAgentProjection}
                liveStepsRunId={liveStepsRunId}
                runHistory={input.desktopAgentRunHistory}
                revertState={input.desktopAgentRevertState}
                isRunningAgent={input.isRunningAgent}
                runningMode={input.runningMode}
                runningStatusLabel={input.runningStatusLabel}
                runningElapsedMs={input.runningElapsedMs}
                selectedProviderDriverId={selectedChatModelDriverId}
                pendingPromptProviderDriverId={input.pendingPromptProviderDriverId}
                // Items 3/14: the run's ONE live status line, under everything the
                // transcript holds -- never inside a message that steered messages
                // already follow -- for as long as the run is live.
                showLiveStatus={!terminalVerdictAlreadyInTranscript}
                // §5b.2: one card per run -- once its answer in the transcript carries the files, the timeline draws none.
                showChanges={!isCodevalancheRunChangesCardInTranscript(renderedConversationTurns, input.desktopAgentProjection?.runId)}
                runningReviewCompare={input.runningReviewCompare}
                workspaceRevisionNotice={input.workspaceRevisionNotice}
                onCancelDesktopAgentRun={input.onCancelDesktopAgentRun}
                onRecoverDesktopAgentRun={input.onRecoverDesktopAgentRun}
                onSubmitProviderQuestion={input.onSubmitDesktopAgentUserQuestion}
                onAnswerElicitation={input.onAnswerDesktopAgentElicitation}
                onApproveAgentRequest={input.onApproveDesktopAgentApproval}
                onDenyAgentRequest={input.onDenyDesktopAgentApproval}
                onReviewRunningChanges={input.onReviewRunningChanges}
                onRefreshWorkspaceRevisionNotice={input.onRefreshWorkspaceRevisionNotice}
                onDismissWorkspaceRevisionNotice={input.onDismissWorkspaceRevisionNotice}
                backgroundWorkRow={input.backgroundWorkRow}
                onBackgroundWorkAction={input.onBackgroundWorkAction}
                workspaceId={input.selectedWorkspace?.id ?? null}
                conversationId={input.conversationId}
                requestDraftScope={requestDraftScope}
                unreadMidRunMessage={hasCodevalancheUnreadMidRunMessage(followUpNotice?.sent ?? [], input.desktopAgentProjection?.runId ?? liveStepsRunId)}
                midRunMessageWaiting={hasCodevalancheUnreadMidRunMessage(followUpNotice?.sent ?? [], input.desktopAgentProjection?.runId ?? liveStepsRunId, { onItsWay: true })}
              />
            ) : null}
            {input.isRunningAgent ? null : ownerWaitingBubbles}
            {hasVisibleThreadContent ? <CodevalancheStudioConversationVideos conversationId={input.conversationId} /> : null}
            {!coordinatorConversation && !isDraftConversation ? <CodevalancheStudioChatAwayLine input={input} turns={renderedConversationTurns} /> : null}
            </CodevalancheStudioTranscriptSurface>
        </CodevalancheStudioMidRunQuietContext.Provider>
        </CodevalancheStudioMessageReactionsProvider>
        </CodevalancheStudioReadAloudPreferences.Provider>
  )
})
