"use client"

import { CodevalancheStudioSideChatFrame } from "./CodevalancheStudioSideChatFrame"

import { useRef, useState } from "react"

import { SimpleTooltip, TooltipProvider } from "@/components/ui/tooltip"
import { Button } from "@/components/ui/button"
import { LoadingState, ErrorState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheDateTime } from "@/lib/localization/codevalancheTimeFormat.ts"
import { getCodevalancheTimePresentation } from "@/lib/localization/codevalancheLocalePresentationRef.ts"
import { AgentChatContainer } from "@/app/studio/_components/containers/AgentChatContainer"
import { CodevalancheStudioCompanionSuppressedContext } from "@/app/studio/_components/codevalancheStudioCompanionSuppression"
import type { CodevalancheStudioSideChatController } from "@/app/studio/_components/containers/useCodevalancheStudioSideChat"
import type { StudioComposerDraftStorageSubject } from "@/app/studio/_components/containers/studioComposerDraftStorage.ts"
import type { CodevalancheWorkspaceIntakeReport } from "@/lib/codevalanche/workspace/workspaceIntake.ts"
import type {
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspacePreviewSession,
  CodevalancheWorkspaceStudioModelPreference,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheStudioDisplayMessage } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceConversationEntry } from "@/lib/codevalanche/workspace/schemas/delivery.ts"
import { displayCodevalancheStudioConversationTitle, displayCodevalancheStudioSideChatTitle } from "@/app/studio/_components/codevalancheStudioConversationTitleDisplay"
import { buildCodevalancheStudioSideChatAnswerForMain, buildCodevalancheStudioSideChatMainUpdate, latestSideChatAnswer } from "@/app/studio/_components/codevalancheStudioSideChatBridge"
import { useAppIconBadgeCurrentConversation } from "@/app/studio/_components/CodevalancheAppIconBadge"
import type { CodevalancheSideChatParentModel } from "./codevalancheStudioSideChatModelRecovery"

/** The conversation rows the panel reads: the side chat's own record and its source's. */
type SideChatPanelConversation = {
  readonly id: string
  readonly title: string
  /** A project's Coordinator: shown by its name, not its stored placeholder title. */
  readonly coordinatorIntent?: unknown
  readonly sideChat?: boolean
  readonly forkedFromConversationId?: string | null
  readonly forkedAt?: string | null
}

/**
 * The Side chat pane's body: the side chat tab on screen.
 *
 * It mounts a real AgentChatContainer bound to a dedicated conversation, so
 * the side chat has the same composer, model picker, approvals and run
 * lifecycle as the main chat - it is a second conversation, not a mock.
 * The nested container renders no panes of its own. Its run states reach the
 * shell like the main chat's, so a reply that lands while the tab is not on
 * screen marks the Side chat button.
 */
export function CodevalancheStudioSideChatPanel(input: {
  composerDraftStorageSubject: StudioComposerDraftStorageSubject
  controller: CodevalancheStudioSideChatController
  workspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspace: CodevalancheWorkspaceManifest
  previewSession: CodevalancheWorkspacePreviewSession | null
  workspaceModelPreference: CodevalancheWorkspaceStudioModelPreference | null
  intakeReport: CodevalancheWorkspaceIntakeReport | null
  latestWorkspaceSnapshotId: string | null
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  onConversationRunStateChange?: (conversationId: string, state: "running" | "completed" | "idle") => void
  /** The project's conversations: the side chat's record names its source (`forkedFromConversationId`). */
  conversations?: readonly SideChatPanelConversation[]
  /** The main conversation's transcript on screen, for "Read what's new in main". */
  mainEntries?: readonly CodevalancheWorkspaceConversationEntry[]
  parentModelSelection?: CodevalancheSideChatParentModel
  /** Puts text in the main conversation's composer (never sends it). */
  onAddToMainComposer?: (text: string) => void
}) {
  const { controller } = input
  // The side chat's own composer, as its container hands it over (text in, never sent).
  const addToSideComposerRef = useRef<((text: string) => void) | null>(null)
  const [bridgeNotice, setBridgeNotice] = useState<{
    workspace: string
    conversation: string
    missing: "update" | "answer"
  } | null>(null)
  // The tab on screen is read like the conversation beside it: its own reply leaves no badge behind.
  useAppIconBadgeCurrentConversation(input.selectedWorkspace.id, controller.conversationId, "side-chat")
  const record = input.conversations?.find((conversation) => conversation.id === controller.conversationId)
    ?? (controller.conversationId ? controller.records[controller.conversationId] : undefined) ?? null
  const source = record?.forkedFromConversationId
    ? input.conversations?.find((conversation) => conversation.id === record.forkedFromConversationId) ?? null
    : null
  // Only a side chat copied from a conversation has a main one to talk to; an older, empty one keeps today's pane.
  const copied = Boolean(record?.sideChat && record.forkedFromConversationId)
  const sourceTitle = source ? codevalancheStudioSideChatSourceTitle(source) : ""

  const mainUpdate = () => buildCodevalancheStudioSideChatMainUpdate({
    mainTitle: sourceTitle, entries: input.mainEntries ?? [], since: record?.forkedAt ?? null,
  })
  const sideAnswer = () => buildCodevalancheStudioSideChatAnswerForMain({
    sideChatConversationId: controller.conversationId,
    sideChatTitle: record ? displayCodevalancheStudioSideChatTitle(record.title) : studioT("studio.panes.sideChat"),
    entries: controller.report?.entries ?? [],
  })
  // Discard stale advice before painting a different tab or a newly available turn.
  if (bridgeNotice && (
    bridgeNotice.workspace !== input.selectedWorkspace.id || bridgeNotice.conversation !== controller.conversationId ||
    (bridgeNotice.missing === "update" ? !copied || !source || !input.mainEntries || mainUpdate() : !input.onAddToMainComposer || sideAnswer())
  )) setBridgeNotice(null)

  if (!controller.conversationId) {
    return <CodevalancheStudioSideChatPending error={controller.error} onRetry={controller.activate} />
  }
  const conversation = controller.conversationId

  return (
    <CodevalancheStudioSideChatFrame testId="codevalanche-studio-side-chat">
      {controller.error ? <ErrorState presentation="panel" message={controller.error} retryLabel={studioT("studio.core.retry")} onRetry={controller.activate} /> : null}
      {copied || input.onAddToMainComposer ? (
        <CodevalancheStudioSideChatBridgeControls
          answerMissing={Boolean(input.onAddToMainComposer) && !latestSideChatAnswer(controller.report?.entries ?? [], conversation)}
          sourceTitle={copied ? sourceTitle : ""}
          forkedAt={copied ? record?.forkedAt ?? null : null}
          notice={!bridgeNotice ? null : bridgeNotice.missing === "answer"
            ? studioT("studio.panes.sideChat.nothingToSend") : studioT("studio.panes.sideChat.mainUpdateNone")}
          onReadMain={copied && source && input.mainEntries ? () => {
            const text = mainUpdate()
            if (!text) { setBridgeNotice({ workspace: input.selectedWorkspace.id, conversation, missing: "update" }); return }
            setBridgeNotice(null)
            addToSideComposerRef.current?.(text)
          } : undefined}
          onSendToMain={input.onAddToMainComposer ? () => {
            const text = sideAnswer()
            if (!text) { setBridgeNotice({ workspace: input.selectedWorkspace.id, conversation, missing: "answer" }); return }
            setBridgeNotice(null)
            input.onAddToMainComposer?.(text)
          } : undefined} />
      ) : null}
      {/* The main chat already draws the companion: the side chat draws none. */}
      <CodevalancheStudioCompanionSuppressedContext.Provider value>
      <AgentChatContainer
        key={`side-chat:${input.selectedWorkspace.id}:${controller.conversationId}`}
        composerDraftStorageSubject={input.composerDraftStorageSubject}
        workspaces={input.workspaces}
        selectedWorkspace={input.selectedWorkspace}
        previewSession={input.previewSession}
        workspaceModelPreference={input.workspaceModelPreference}
        selectedPath={null}
        conversationId={controller.conversationId}
        intakeReport={input.intakeReport}
        conversation={controller.report}
        sideChatModelSource={{ parent: copied && input.parentModelSelection?.conversationId === record?.forkedFromConversationId ? input.parentModelSelection ?? null : null }}
        onProjectsAttentionMaterialized={controller.refresh}
        agentLoopHistory={controller.agentLoopHistory}
        historyIncomplete={controller.history?.status === "incomplete"} historyOlderRemaining={controller.history?.olderRemaining}
        historyLoading={controller.history?.status === "loading"} onRetryHistory={controller.history?.retry}
        onRequestOlderHistory={controller.history?.requestOlder} onRequestWholeHistory={controller.history?.requestWhole}
        activityLedger={null}
        latestReviewCompare={null}
        latestReviewRunId={null}
        latestWorkspaceSnapshotId={input.latestWorkspaceSnapshotId}
        setError={input.setError}
        onConversationRunStateChange={(conversationId, state) => {
          input.onConversationRunStateChange?.(conversationId, state)
          // "Send to main" reads this report: a finished reply has to be in it.
          if (state !== "running") controller.refresh()
        }}
        onProjectsActionChanged={controller.refresh}
      >
        {({ onAddTerminalSelectionToChat }) => {
          addToSideComposerRef.current = onAddTerminalSelectionToChat
          return null
        }}
      </AgentChatContainer>
      </CodevalancheStudioCompanionSuppressedContext.Provider>
    </CodevalancheStudioSideChatFrame>
  )
}

export function CodevalancheStudioSideChatBridgeControls(input: {
  sourceTitle: string
  forkedAt: string | null
  notice: string | null
  onReadMain?: () => void
  answerMissing?: boolean
  onSendToMain?: () => void
}) {
  const hasCopyNote = Boolean(input.sourceTitle || input.forkedAt)
  return <div data-testid="codevalanche-studio-side-chat-copy" className="mx-3 mt-2 flex flex-col gap-1">
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2">
      {hasCopyNote ? (
        <p className="min-w-0 grow basis-72 max-h-[var(--cv-size-wrapped-note-max-h)] overflow-y-auto [overflow-wrap:anywhere] text-platform-caption text-[var(--cv-fg-secondary)]">
          {codevalancheStudioSideChatCopyNote({ sourceTitle: input.sourceTitle, forkedAt: input.forkedAt })}
        </p>
      ) : (
        <p className="min-w-0 flex-1 text-platform-caption text-[var(--cv-fg-muted)]">
          {studioT("studio.panes.sideChat")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {input.onReadMain ? <Button type="button" size="xs" variant="outline" data-testid="codevalanche-studio-side-chat-read-main"
          onClick={input.onReadMain}>{studioT("studio.panes.sideChat.readMain")}</Button> : null}
        {input.onSendToMain ? (
          <TooltipProvider>
            <SimpleTooltip label={studioT("studio.panes.sideChat.nothingToSend")} suppressed={!input.answerMissing || !!input.notice}
              contentClassName="data-[state=closed]:hidden" side="bottom">
              <Button type="button" size="xs" variant="outline" data-testid="codevalanche-studio-side-chat-send-main"
                onClick={input.onSendToMain}>{studioT("studio.panes.sideChat.sendToMain")}</Button>
            </SimpleTooltip>
          </TooltipProvider>
        ) : null}
      </div>
    </div>
    {input.notice ? <p role="status" className="px-1 text-platform-caption text-[var(--cv-fg-muted)]">{input.notice}</p> : null}
  </div>
}

export function CodevalancheStudioSideChatPending({ error, onRetry }: { error?: string | null; onRetry: () => void }) {
  return error
    ? <ErrorState presentation="panel" message={error} retryLabel={studioT("studio.core.retry")} onRetry={() => {
        // Retry disappears while reading. Return the keyboard to this pane's selected tab before the request.
        const pane = document.activeElement?.closest("[data-screen-error]")?.closest('[data-codevalanche-pane="chat"]')
        pane?.querySelector<HTMLElement>('.cv-studio-panel-header [role="tab"][aria-selected="true"]')?.focus({ preventScroll: true })
        onRetry()
      }} testId="codevalanche-studio-side-chat-error" />
    : <LoadingState label={studioT("studio.sideChat.opening")} testId="codevalanche-studio-side-chat-loading" className="flex-1 px-6 py-6" />
}

/** The name a copy shows for its source: a project's Coordinator by that name, never its stored placeholder title. */
export function codevalancheStudioSideChatSourceTitle(source: { title: string; coordinatorIntent?: unknown }): string {
  return source.coordinatorIntent ? studioT("studio.projects.configuration.coordinator") : displayCodevalancheStudioConversationTitle(source.title)
}

/**
 * The copy note (Maintainer, 13 Nov 2026): what it is a copy of, and up to when
 * (the copy's time, in the reader's date and time format).
 */
export function codevalancheStudioSideChatCopyNote(input: { sourceTitle: string; forkedAt: string | null }): string {
  const title = input.sourceTitle || studioT("studio.core.newConversation")
  const date = input.forkedAt ? new Date(input.forkedAt) : null
  const time = date && Number.isFinite(date.getTime()) ? formatCodevalancheDateTime(date, getCodevalancheTimePresentation()) : ""
  return time ? studioT("studio.panes.sideChat.copyNoteUpTo", { title, time }) : studioT("studio.panes.sideChat.copyNote", { title })
}
