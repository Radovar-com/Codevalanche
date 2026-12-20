"use client"

import {
  isCodevalancheStudioFailureDisplay,
  isCodevalancheStudioMessage,
  translateCodevalancheStudio as studioT,
  translateCodevalancheStudioDisplayMessage,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization"

import dynamic from "next/dynamic"
import { CodevalancheStudioConversationHeaderView } from "./CodevalancheStudioConversationHeaderView"
import { AgentHandoffHeaderSlot } from "./agentHandoffHeaderSlot"
import { useState, type ReactNode, type RefObject } from "react"
import type { AgentState } from "@/components/ui/status"
import { CodevalancheStudioPaneConversationPicker } from "./CodevalancheStudioPaneConversationPicker"
import type { CodevalancheStudioTaskOrderRow } from "./codevalancheStudioTaskOrder.ts"
import { ErrorBanner } from "@/app/_components/ErrorBanner"
import { describeCodevalancheStudioFailureText } from "./codevalancheStudioFailureMessage"
import { CodevalancheStudioFailureText } from "./CodevalancheStudioFailureText"
import { CodevalancheConversationOptionsMenu } from "@/app/studio/_components/CodevalancheConversationOptionsMenu"
import { StudioProjectContextIndicator } from "@/app/studio/_components/StudioProjectContextIndicator"
import { CodevalancheStudioWorkspaceDurabilityBanner } from "@/app/studio/_components/CodevalancheStudioWorkspaceDurabilityBanner"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type {
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspacePreviewSession,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheDesktopSettingsSection } from "./codevalancheDesktopSettingsPanelModel"
import type { CodevalancheStudioWorkspaceDurabilityStatus } from "./codevalancheStudioWorkspaceDurability"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"

const CodevalancheStudioPinnedActivitySummary = dynamic(
  () => import("./CodevalancheStudioPinnedActivitySummary")
    .then((module) => module.CodevalancheStudioPinnedActivitySummary),
  { ssr: false },
)

export function CodevalancheStudioShellChatHeader(input: {
  selectedWorkspace: CodevalancheWorkspaceManifest
  subject?: { tenantId: string; userId: string }
  selectedConversation: CodevalancheWorkspaceConversationSummary | null
  selectedConversationTitle: string
  conversationSummaries: CodevalancheWorkspaceConversationSummary[]
  projectContext?: { projectId: string; specId: string | null } | null
  conversationTitleInputRef: RefObject<HTMLInputElement | null>
  conversationTitleDraft: string
  isEditingConversationTitle: boolean
  isSavingConversationTitle: boolean
  error: CodevalancheStudioDisplayMessage | null
  workspaceDurability: CodevalancheStudioWorkspaceDurabilityStatus | null
  latestWorkspaceSnapshotId: string | null
  isRestoringSnapshot: boolean
  isPinnedSummaryActive: boolean
  conversationId: string
  report: CodevalancheWorkspaceConversationReport | null
  activityLedgerReport: CodevalancheWorkspaceActivityLedgerReport | null
  conversationTransientStates: Record<string, StudioConversationTransientState>
  previewSession: CodevalancheWorkspacePreviewSession | null
  onTitleDraftChange: (value: string) => void
  onSaveConversationTitle: (nextTitleRaw?: string) => void | Promise<void>
  onCancelConversationTitleEdit: () => void
  onStartConversationTitleEdit: () => void
  onRestoreLatestSnapshot: (snapshotId: string) => void
  onTogglePinnedSummary: () => void
  onOpenChanges: () => void
  onOpenEditorView: () => void
  onOpenOutput: (path: string) => void
  onOpenAutomations: () => void
  onOpenBrowser: () => void
  onStopPreview: () => void
  /**
   * Opens the Settings dialog on a named section. Threaded rather than
   * dispatched as a window event so the Activity overlay's "Manage in Settings"
   * is a normal callback with a normal test, and so a shell that has no Settings
   * dialog simply does not offer the shortcut.
   */
  onOpenSettingsSection?: (section: CodevalancheDesktopSettingsSection) => void
  /**
   * A project's conversation shown in the Coordinator's place: its title is the same picker the task pane
   * has (SPEC-DECISIONS §4), so the way back to the Coordinator is always on screen.
   */
  conversationPicker?: {
    rows: readonly CodevalancheStudioTaskOrderRow[]
    stateOf: (conversationId: string) => AgentState
    onChoose: (conversationId: string) => void
  } | null
}) {
  // 40px, not 48. The title is one 13px line between a 36px window strip and
  // the transcript; a 48px band around it read as a gap the app had forgotten
  // to fill (owner 2026-08-30). `items-center` already centres the row — the
  // complaint then was the height, not the alignment.
  //
  // The height now lives on the OUTER box, with the border inside it, so this
  // header measures 40px in TOTAL — the same 40 the side panel's tab strip
  // measures. It used to be 40 plus the border, which would have left the two
  // bottom borders one pixel apart even after the strip came down from 48.
  //
  // The terminal and side panel toggles left this row (owner, 14 Oct 2026):
  // every pane opens from the pane bar at the window's inline end.
  // The conversation's "···": beside the title, or inside the picker when the title is one.
  const optionsMenu = (onOpenChange?: (open: boolean) => void) => input.selectedConversation ? (
    <CodevalancheConversationOptionsMenu
      workspaceId={input.selectedWorkspace.id}
      workspace={input.selectedWorkspace as CodevalancheWorkspaceSummary}
      conversations={input.conversationSummaries}
      conversation={input.selectedConversation}
      isActive
      // MENIURI-24n (M4): deleting a chat that still runs warns here too, as in the sidebar.
      stillWorking={!input.selectedConversation.archived && ["running", "awaiting_approval"].includes(input.conversationTransientStates[input.selectedConversation.id] ?? "")}
      onOpenChange={onOpenChange}
      triggerLabel={studioT("studio.componentCopy.conversationOptions", { title: input.selectedConversation.title })}
      triggerClassName="size-[var(--cv-control-sm)] rounded-md text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
      align="start"
    />
  ) : null
  const picker = input.conversationPicker && input.selectedConversation ? <ShellChatHeaderPicker title={input.selectedConversationTitle}
    currentId={input.selectedConversation.id} picker={input.conversationPicker} menu={optionsMenu} /> : null
  return (
    <CodevalancheStudioConversationHeaderView title={input.selectedConversationTitle}
      titleSlot={picker ?? undefined}
      titleActions={<>
          {picker ? null : optionsMenu()}
          <StudioProjectContextIndicator projectContext={input.projectContext} />
        </>} controls={<>
          {/* Handoff, one icon just before Activity (owner, 8 Nov 2026). */}
          <AgentHandoffHeaderSlot />
          <CodevalancheStudioPinnedActivitySummary
            key={input.selectedWorkspace.id}
            workspaceId={input.selectedWorkspace.id}
            subject={input.subject}
            conversationId={input.conversationId}
            conversationTitle={input.selectedConversationTitle}
            open={input.isPinnedSummaryActive}
            report={input.report}
            activityLedgerReport={input.activityLedgerReport}
            conversationSummaries={input.conversationSummaries}
            conversationTransientStates={input.conversationTransientStates}
            previewSession={input.previewSession}
            workspaceRoot={input.selectedWorkspace.rootDir}
            onOpenSettingsSection={input.onOpenSettingsSection}
            onStopPreview={input.onStopPreview}
            onOpenChanges={input.onOpenChanges}
            onOpenOutput={input.onOpenOutput}
            onOpenAutomations={input.onOpenAutomations}
            onOpenBrowser={input.onOpenBrowser}
            onOpenChange={(open) => {
              if (open !== input.isPinnedSummaryActive) input.onTogglePinnedSummary()
            }}
          />
        </>}>
      <CodevalancheStudioShellChatBanners
        error={input.error}
        workspaceDurability={input.workspaceDurability}
        latestWorkspaceSnapshotId={input.latestWorkspaceSnapshotId}
        isRestoringSnapshot={input.isRestoringSnapshot}
        onRestoreLatestSnapshot={input.onRestoreLatestSnapshot}
      />
    </CodevalancheStudioConversationHeaderView>
  )
}

/** The chat's error and durability banners; the coordinator header renders the same ones (it replaces this header). */
export function CodevalancheStudioShellChatBanners(input: {
  error: CodevalancheStudioDisplayMessage | null
  workspaceDurability: CodevalancheStudioWorkspaceDurabilityStatus | null
  latestWorkspaceSnapshotId: string | null
  isRestoringSnapshot: boolean
  onRestoreLatestSnapshot: (snapshotId: string) => void
}) {
  return (
    <>
      {input.error ? (
        <ErrorBanner className="mt-2" withIcon>
          {/* #155 (a): a code reads as its sentence, the code on its own line (`queue_pause_failed:…` was shown raw). */}
          {/* #191: a failure the code already worded keeps its Details fold. */}
          {isCodevalancheStudioFailureDisplay(input.error)
            ? <CodevalancheStudioFailureText failure={input.error} />
            : isCodevalancheStudioMessage(input.error)
              ? translateCodevalancheStudioDisplayMessage(input.error)
              : <CodevalancheStudioFailureText failure={describeCodevalancheStudioFailureText(input.error)} />}
        </ErrorBanner>
      ) : null}
      <CodevalancheStudioWorkspaceDurabilityBanner
        status={input.workspaceDurability}
        latestWorkspaceSnapshotId={input.latestWorkspaceSnapshotId}
        isRestoring={input.isRestoringSnapshot}
        onRestoreLatestSnapshot={input.onRestoreLatestSnapshot}
      />
    </>
  )
}

/** The title as the conversation picker; it keeps "···" shown while its menu is open. */
function ShellChatHeaderPicker(input: {
  title: string
  currentId: string
  picker: NonNullable<Parameters<typeof CodevalancheStudioShellChatHeader>[0]["conversationPicker"]>
  menu: (onOpenChange: (open: boolean) => void) => ReactNode
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  return <h1 className="flex min-w-0 font-semibold"><CodevalancheStudioPaneConversationPicker title={input.title} currentId={input.currentId}
    rows={input.picker.rows} stateOf={input.picker.stateOf} onChoose={input.picker.onChoose} menu={input.menu(setMenuOpen)} menuOpen={menuOpen} /></h1>
}
