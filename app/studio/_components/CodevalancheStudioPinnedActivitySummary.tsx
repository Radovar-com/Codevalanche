"use client"
import { placeCodevalancheActivityMenuFrom } from "./codevalancheStudioActivityMenuPlacement.ts"
import { CodevalancheStudioConversationPullRequestBar } from "./CodevalancheStudioConversationPullRequestBar"
import { PersistentDialogSurface } from "@/components/ui/dialog"
import { CODEVALANCHE_ACTIVITY_OVERLAY_PORTAL_SELECTOR } from "./codevalancheStudioActivityOverlayDismiss"
import { cancelCodevalancheActivityEdit } from "./codevalancheStudioActivityEditAuthority"

import { LoadingState } from "@/components/ui/screen-states"

import { Button } from "@/components/ui/button"
import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import {
  translateCodevalancheStudioDisplayMessage,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization"

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import {
  ArrowUpRight,
  Clock,
  FileDiff,
  FolderOpen,
  GitHubBrand,
  ListChecks,
  MonitorUp,
  Filter,
  Settings,
  Square,
  Globe,
  UsersRound,
} from "@/components/ui/icons"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type {
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspacePreviewSession,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient.ts"
import {
  fetchCodevalancheStudioAutomations,
  observeCodevalancheStudioAutomationList,
  type CodevalancheStudioAutomationListItem,
} from "./codevalancheStudioAutomationsData"
import {
  buildCodevalancheStudioEnvironmentActivityRows,
  buildCodevalancheStudioEnvironmentOutputRows,
  buildCodevalancheStudioKnownLocalServers,
} from "./codevalancheStudioEnvironmentActivityModel"
import { CodevalancheStudioPanelToggleButton } from "./CodevalancheStudioPanelToggleButton"
import { CodevalancheStudioActivityContextSections } from "./CodevalancheStudioActivityContextSections"
import { CodevalancheStudioActivityMachineLoadSection } from "./CodevalancheStudioActivityMachineLoadSection"
import { CodevalancheStudioActivityRow as EnvironmentRow } from "./CodevalancheStudioActivityRow.tsx"
import { CodevalancheStudioActivityEnvironmentRows as EnvironmentRows } from "./CodevalancheStudioActivityEnvironmentRows.tsx"
import { CodevalancheStudioActivityInbox } from "./CodevalancheStudioActivityInbox"
import {
  CODEVALANCHE_STUDIO_ACTIVITY_PANEL_MAX_WIDTH_PX,
  resolveCodevalancheStudioActivityPanelLayout,
  type CodevalancheStudioActivityPanelLayout,
} from "./codevalancheStudioActivityPanelLayout"
import {
  ActivityUnavailableRow,
  CodevalancheStudioActivityGitSection,
  CodevalancheStudioActivityPullRequestSection,
} from "./CodevalancheStudioActivityGitSection"
import { buildCodevalancheStudioPinnedActivitySections } from "./codevalancheStudioPinnedActivitySummaryModel"
import { useCodevalancheActivityOverlayAutoOpen } from "./codevalancheStudioActivityOverlayAutoOpen"
import type { CodevalancheStudioActivityLedgerUnread } from "./codevalancheStudioShellProps"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState"
import { useCodevalancheStudioActivitySettings } from "./codevalancheStudioActivitySettings"
import { useCodevalancheOverlayMenuPresence } from './codevalancheStudioOverlayMenuPresence.ts'
import { CodevalancheStudioActivitySnapshotProvider, CodevalancheStudioActivityStaleRow, useCodevalancheStudioActivitySnapshot } from './codevalancheStudioActivitySnapshot.tsx'
import { CodevalancheStudioActivityLabeledSection as LabeledSection } from "./CodevalancheStudioActivitySectionFrame"
import {
  CodevalancheStudioActivityOutputsSection,
  CodevalancheStudioActivitySourcesSection,
  CodevalancheStudioActivitySubagentsSection,
  useCodevalancheStudioActivityConversation,
  type CodevalancheActivityOutput,
} from "./CodevalancheStudioActivityConversationSections.tsx"
import { openCodevalancheStudioLocalLink } from "./codevalancheStudioLocalLinkOpen"
import { isCodevalancheAppOwnFolder } from "./codevalancheStudioAppOwnFolder"
import { isCodevalancheStudioLocalHttpLink } from "./codevalancheStudioBrowserOpenRequest"
import { openCodevalancheStudioExternalUrl } from "./codevalancheStudioExternalLinkOpen"
import { publishCodevalancheTranscriptRevealRequest } from "./transcript/revealRequest"
import type { CodevalancheDesktopSettingsSection } from "./codevalancheDesktopSettingsPanelModel"
import {
  getCodevalancheActivityInboxModuleCopy,
} from "@/lib/ui/activity-inbox-copy.ts"
import { codevalancheActivityInboxModuleOccupies } from "@/lib/ui/activity-inbox-occupancy.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  CODEVALANCHE_ACTIVITY_INBOX_MODULES,
  isCodevalancheActivityInboxModuleVisible,
  type CodevalancheActivityInboxModuleId,
  type CodevalancheActivityInboxPreferences,
} from "@/lib/ui/activity-inbox-preferences.ts"
import {
  buildCodevalancheActivityStatusItems,
  computerUseControlTierLabel,
  computerUseStatusChipClass,
  computerUseStatusLabel,
  localServerAddress,
  openRepositoryUrl,
  readComputerUsePipBridge,
  readWorkspaceRevealBridge,
  type CodevalancheStudioComputerUseCard,
  isActivitySession,
} from "./codevalancheStudioActivityHelpers"
import { readComputerPipResult } from "../../../lib/generated/contracts/computer-display-results.ts"
import { readActivityReceipt } from "../../../lib/generated/contracts/computer-decision-display.ts"
import { readComputerActivity } from "../../../lib/generated/contracts/workspace-routes/computer-activity.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

const NO_ENTRIES: CodevalancheWorkspaceConversationReport["entries"] = []

export function CodevalancheStudioPinnedActivitySummary(input: {
  workspaceId: string
  workspaceRoot: string
  subject?: { tenantId: string; userId: string }
  conversationId: string
  /** The conversation's title, for the Commit & PR branch and pull request it names. */
  conversationTitle?: string
  open: boolean
  report: CodevalancheWorkspaceConversationReport | null
  activityLedgerReport: CodevalancheWorkspaceActivityLedgerReport | null
  activityLedgerUnread?: CodevalancheStudioActivityLedgerUnread | null
  conversationSummaries: CodevalancheWorkspaceConversationSummary[]
  conversationTransientStates: Record<string, StudioConversationTransientState>
  previewSession: CodevalancheWorkspacePreviewSession | null
  /** Opens the Settings dialog on a named section. Null on surfaces without one. */
  onOpenSettingsSection?: (section: CodevalancheDesktopSettingsSection) => void
  onStopPreview: () => void
  onOpenChanges: () => void
  onOpenOutput: (path: string) => void
  onOpenAutomations: () => void
  onOpenBrowser: () => void
  onOpenChange: (open: boolean) => void
}) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const panelSectionsRef = useRef<HTMLButtonElement | null>(null)
  useCodevalancheActivityPanelReturnFocus(input.open, rootRef, panelRef)
  // Where the overlay starts and how tall it may grow. Measured from the
  // toggle's own rect instead of hardcoded: the desktop shell renders a 36px
  // titlebar above the chat header and the web shell does not, so any fixed
  // offset is wrong in one of the two runtimes. Anchoring below the toggle
  // also keeps the button from floating over the panel's content, and keeps
  // the panel out from under the native window controls.
  const [panelViewport, setPanelViewport] = useState<CodevalancheStudioActivityPanelLayout | null>(null)
  const { preferences, preferencesRead, setModuleVisible } = useCodevalancheStudioActivitySettings()
  const activityRead = useCodevalancheStudioActivitySnapshot({ workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, enabled: input.open })
  const environment = activityRead.snapshot?.activity ?? null
  const environmentUnavailable = activityRead.freshness === "unavailable"
  const [automations, setAutomations] = useState<CodevalancheStudioAutomationListItem[]>([])
  const [workspaceRevealAvailable, setWorkspaceRevealAvailable] = useState(false)
  const [computerUseSession, setComputerUseSession] = useState<CodevalancheStudioComputerUseCard | null>(null)
  const [computerUsePipVisible, setComputerUsePipVisible] = useState(false)
  const [computerUseDecisionPending, setComputerUseDecisionPending] = useState(false)
  const [actionError, setActionError] = useState<CodevalancheStudioDisplayMessage | null>(null)

  // Q40: the Settings switch opens the overlay once per app session, at the
  // first project load. A project switch remounts this component; it must not
  // reopen the overlay over the conversation. See
  // codevalancheStudioActivityOverlayAutoOpen.ts.
  useCodevalancheActivityOverlayAutoOpen({
    open: input.open,
    panelDefaultOpen: preferences.panelDefaultOpen,
    preferencesRead,
    onOpenChange: input.onOpenChange,
  })

  // Layout effect so the first open frame already paints at the measured
  // anchor instead of flashing at the fallback position.
  useLayoutEffect(() => {
    if (!input.open) return
    const root = rootRef.current
    const paneHeader = root?.closest("[data-conversation-header]")
    const measure = () => {
      // Anchor on the whole icon row, not on this component's own wrapper.
      // `rootRef` wraps only the Activity button, which is the FIRST of the
      // three header icons, so aligning to it left the panel short of the last
      // one — the side-panel toggle — by the width of the two icons after it.
      // The row is what the eye reads as the right edge of that header, and it
      // is what the panel has to line up with (owner 2026-08-31).
      const rect = (root?.parentElement ?? root)?.getBoundingClientRect()
      if (!rect) return
      setPanelViewport(resolveCodevalancheStudioActivityPanelLayout({
        anchor: rect,
        viewport: { height: window.innerHeight, width: window.innerWidth },
        paneWidth: paneHeader?.getBoundingClientRect().width,
      }))
    }
    measure()
    window.addEventListener("resize", measure)
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(measure)
    if (root?.parentElement) resizeObserver?.observe(root.parentElement)
    if (paneHeader) resizeObserver?.observe(paneHeader)
    return () => {
      window.removeEventListener("resize", measure)
      resizeObserver?.disconnect()
    }
  }, [input.open])

  useEffect(() => {
    if (!input.open) return
    setWorkspaceRevealAvailable(Boolean(readWorkspaceRevealBridge()))
  }, [input.open, input.onOpenChange])

  useEffect(() => {
    if (!input.open) return
    return observeCodevalancheStudioAutomationList(async signal => {
      const automationsResult = await fetchCodevalancheStudioAutomations({
        workspaceRoot: input.workspaceRoot, workspaceId: input.workspaceId, signal,
      }).catch(() => null)
      if (signal.aborted) return
      getStateNotificationClient().reportRead("automation-health", Boolean(automationsResult?.ok))
      if (automationsResult?.ok) setAutomations(automationsResult.items)
    }, () => 5_000)
  }, [input.open, input.workspaceId, input.workspaceRoot])

  useEffect(() => {
    if (!input.open) return
    let cancelled = false
    const controller = new AbortController()
    const load = async () => {
      const response = await requestCodevalancheRoute(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/activity/computer-use", input.workspaceId),
        { cache: "no-store", signal: controller.signal },
      ).catch(() => null)
      if (!response?.ok || cancelled) return
      const row = readComputerActivity(await response.json(), isActivitySession)
      if (!cancelled && row !== undefined) setComputerUseSession(row)
    }
    const cancelPoll = startVisibleCompletionScheduledBrowserPoll(load, 5_000)
    return () => {
      cancelled = true
      controller.abort()
      cancelPoll()
    }
  }, [input.open, input.workspaceId])

  const localServers = buildCodevalancheStudioKnownLocalServers(input.previewSession)
  const rows = environment
    ? buildCodevalancheStudioEnvironmentActivityRows({
        snapshot: environment,
        localServerCount: localServers.length
      })
    : []
  const conversation = useCodevalancheStudioActivityConversation({
    workspaceId: input.workspaceId, conversationId: input.conversationId, subject: input.subject, open: input.open,
    entries: input.report?.entries ?? NO_ENTRIES, repository: environment?.repository?.nameWithOwner ?? null,
  })
  // One Outputs list (22 Oct 2026): the local server it started, then the files it wrote.
  const outputs: CodevalancheActivityOutput[] = [
    ...(input.previewSession?.status === "running" && input.previewSession.url
      ? [{ kind: "server" as const, key: "server:preview", url: input.previewSession.url, label: localServerAddress(input.previewSession.url) }] : []),
    ...buildCodevalancheStudioEnvironmentOutputRows(input.report)
      .map((output) => ({ kind: "file" as const, key: `file:${output.path}`, path: output.path, label: output.name })),
  ]
  const codevalancheSections = buildCodevalancheStudioPinnedActivitySections(input.activityLedgerReport)
  const codevalancheBackground = codevalancheSections.find((section) => section.id === "background_processes")
  const { attentionItems, runningItems } = buildCodevalancheActivityStatusItems({
    conversationSummaries: input.conversationSummaries,
    conversationTransientStates: input.conversationTransientStates,
    activityLedgerReport: input.activityLedgerReport,
    activityLedgerUnread: input.activityLedgerUnread,
  })

  // Every optional module answers the same question through the same function:
  // is it switched on, is the thing it describes readable yet, and does it have
  // anything to show. `capable` is deliberately false while a fetch is in
  // flight — a module must not reserve a section for an answer nobody has.
  const moduleOccupies = (
    moduleId: CodevalancheActivityInboxModuleId,
    evidence: { capable: boolean; hasContent: boolean },
  ) => codevalancheActivityInboxModuleOccupies(moduleId, {
    enabled: isCodevalancheActivityInboxModuleVisible(preferences, moduleId),
    ...evidence,
  })

  const closeAfter = (action: () => void) => {
    action()
    input.onOpenChange(false)
  }
  const controlComputerUsePip = async (action: "show" | "hide" | "focus") => {
    if (!computerUseSession) return
    setActionError(null)
    const bridge = readComputerUsePipBridge()
    if (!bridge) {
      setActionError(createCodevalancheStudioMessage("studio.core.computerUsePictureInPictureIsAvailableOnlyInCodevalancheDesktop"))
      return
    }
    const result = readComputerPipResult(await bridge.computerUsePip(
      input.workspaceId,
      action,
      computerUseSession.url,
      computerUseSession.sessionId,
      computerUseSession.updatedAt,
    ).catch(() => null))
    if (!result?.ok) {
      setComputerUsePipVisible(false)
      setActionError(result?.error === "computer_use_pip_session_stale"
        ? createCodevalancheStudioMessage("studio.core.computerUsePictureInPictureSessionEnded")
        : createCodevalancheStudioMessage("studio.core.computerUsePictureInPictureCouldNotControl"))
      return
    }
    setComputerUsePipVisible(result.visible)
  }

  const decideComputerUse = async (
    action: "allow_once" | "allow_always" | "deny",
  ) => {
    const nonce = computerUseSession?.pendingDecision?.nonce
    if (!nonce || computerUseDecisionPending) return
    setComputerUseDecisionPending(true)
    setActionError(null)
    try {
      const response = await requestCodevalancheRoute(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/activity/computer-use", input.workspaceId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, nonce }),
        },
      )
      const payload = readActivityReceipt(await response.json(), isActivitySession)
      if (!response.ok || payload.ok !== true) {
        setActionError(createCodevalancheStudioMessage(!payload.ok && payload.error === "computer_use_decision_stale" ? "studio.core.computerUseDecisionStale"
          : !payload.ok && payload.error === "computer_use_authority_unavailable" ? "studio.core.computerUseNotReady" : "studio.core.codevalancheCouldNotApplyComputerUseDecision"))
        return
      }
      if (payload.session) setComputerUseSession(payload.session)
    } catch {
      setActionError(createCodevalancheStudioMessage("studio.core.codevalancheCouldNotApplyComputerUseDecision"))
    } finally {
      setComputerUseDecisionPending(false)
    }
  }

  const stopComputerUse = async () => {
    if (!computerUseSession || computerUseDecisionPending) return
    setComputerUseDecisionPending(true)
    setActionError(null)
    try {
      const response = await requestCodevalancheRoute(
        codevalancheRoutePath("/api/codevalanche/workspaces/:param/activity/computer-use", input.workspaceId),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "stop", sessionId: computerUseSession.sessionId }),
        },
      )
      const payload = readActivityReceipt(await response.json(), isActivitySession)
      if (!response.ok || payload.ok !== true) {
        setActionError(createCodevalancheStudioMessage("studio.core.codevalancheCouldNotStopComputerUse"))
        return
      }
      setComputerUsePipVisible(false)
      setComputerUseSession((current) => current?.source === "native"
        ? { ...current, status: "stopped", pendingDecision: null }
        : current)
    } catch {
      setActionError(createCodevalancheStudioMessage("studio.core.codevalancheCouldNotStopComputerUse"))
    } finally {
      setComputerUseDecisionPending(false)
    }
  }

  const revealWorkspace = async () => {
    setActionError(null)
    const bridge = readWorkspaceRevealBridge()
    if (!bridge) return
    const result = await bridge.revealWorkspace(input.workspaceRoot).catch(() => null)
    if (result?.ok === true) input.onOpenChange(false)
    else setActionError(createCodevalancheStudioMessage("studio.core.codevalancheCouldNotRevealThisWorkspaceFolder"))
  }

  return (
    <CodevalancheStudioActivitySnapshotProvider value={activityRead}>
    <div ref={rootRef} className="relative">
      <CodevalancheStudioActivityPanelToggle open={input.open} onOpenChange={input.onOpenChange} />
      <CodevalancheStudioActivityPanelSurface
        open={input.open}
        onClose={() => input.onOpenChange(false)}
        rootRef={rootRef}
        panelRef={panelRef}
        panelViewport={panelViewport}
        menuRef={panelSectionsRef}
        preferences={preferences}
        onModuleChange={setModuleVisible}
        onManageInSettings={input.onOpenSettingsSection
          ? () => closeAfter(() => input.onOpenSettingsSection?.("activityInbox"))
          : null}
        status={attentionItems.length > 0 || computerUseSession?.status === "waiting_app_approval" || computerUseSession?.status === "waiting_action_confirmation"
          ? "attention"
          : runningItems.length > 0 || computerUseSession?.status === "acting" || computerUseSession?.status === "active" || input.previewSession?.status === "running"
            ? "running" : undefined}
      >
            {/* 22 Oct 2026 (owner, like Codex): pull requests first -- the branch's own
                and every one this conversation opened or named, each a click from GitHub. */}
            <CodevalancheStudioActivityPullRequestSection
              workspaceId={input.workspaceId}
              conversationId={input.conversationId}
              enabled={input.open}
              visible={isCodevalancheActivityInboxModuleVisible(preferences, "pull_request")}
              conversationPullRequests={conversation.pullRequests}
            />

            <LabeledSection label={studioT("studio.core.environment")}>

              <EnvironmentRow
                icon={<FolderOpen aria-hidden className="size-[var(--cv-icon)]" />}
                label={workspaceFolderName(input.workspaceRoot)}
                title={input.workspaceRoot}
                actionOnHover
                action={workspaceRevealAvailable ? <Button variant="ghost" size="icon-sm"
                  aria-label={studioT("studio.remaining.revealInFolder")}
                  onClick={() => void revealWorkspace()}><ArrowUpRight aria-hidden className="size-[var(--cv-icon)]" /></Button> : undefined}
              />

            {environment ? (
              <EnvironmentRows
                rows={rows.filter((row) => row.id === "changes")}
                snapshot={environment}
                localServers={localServers}
                onStopPreview={input.onStopPreview}
                onOpenChanges={() => closeAfter(input.onOpenChanges)}
                parentOpen={input.open}
              />
            ) : environmentUnavailable ? (
              <ActivityUnavailableRow
                icon={<FileDiff aria-hidden className="size-[var(--cv-icon)]" />}
                label={studioT("studio.git.environmentUnavailable")}
                onRetry={() => void activityRead.refresh()}
              />
            ) : (
              <LoadingState label={studioT("studio.core.loadingEnvironment")} rows={1} testId="activity-environment-loading" />
            )}

            <CodevalancheStudioActivityStaleRow read={activityRead} />
            <CodevalancheStudioActivityGitSection workspaceId={input.workspaceId} enabled={input.open} />
            {/* 1.1.73.11 (owner, 23 Nov 2026): Commit & PR lives here, as an Activity row, not in the chat header. */}
            {input.conversationTitle !== undefined ? <CodevalancheStudioConversationPullRequestBar
              enabled={input.open}
              workspaceId={input.workspaceId}
              conversationId={input.conversationId}
              conversationTitle={input.conversationTitle}
              transientState={input.conversationTransientStates[input.conversationId] ?? null}
            /> : null}

            {environment ? (
              <EnvironmentRows
                rows={rows.filter((row) => row.id === "local_servers" && localServers.length > 0)}
                snapshot={environment}
                localServers={localServers}
                onStopPreview={input.onStopPreview}
                onOpenChanges={() => closeAfter(input.onOpenChanges)}
                parentOpen={input.open}
              />
            ) : null}

            </LabeledSection>

            <CodevalancheStudioActivityRepositorySection
              repository={environment?.repository ?? null}
              visible={isCodevalancheActivityInboxModuleVisible(preferences, "repository")}
              onOpen={url => void openRepositoryUrl(url).then((ok) => {
                if (ok) input.onOpenChange(false)
                else setActionError(createCodevalancheStudioMessage("studio.core.codevalancheCouldNotOpenTheRepository"))
              })}
            />

            {moduleOccupies("codevalanche_outputs", {
              capable: true,
              hasContent: outputs.length > 0,
            }) ? (
              <CodevalancheStudioActivityOutputsSection
                outputs={outputs}
                onOpenServer={(url) => closeAfter(() => void openCodevalancheStudioLocalLink({ url, workspaceId: input.workspaceId }))}
                onOpenFile={(path) => closeAfter(() => input.onOpenOutput(path))}
              />
            ) : null}
            <CodevalancheStudioActivitySubagentsSection
              summary={conversation.subagents}
              onReveal={conversation.conversationKey && conversation.subagentMessageId ? () => closeAfter(() => publishCodevalancheTranscriptRevealRequest({
                conversationKey: conversation.conversationKey!, messageId: conversation.subagentMessageId!,
              })) : null}
            />
            <CodevalancheStudioActivitySourcesSection
              sources={conversation.sources}
              onOpenFile={(path) => closeAfter(() => input.onOpenOutput(path))}
              onOpenLink={(url) => closeAfter(() => isCodevalancheStudioLocalHttpLink(url)
                ? void openCodevalancheStudioLocalLink({ url, workspaceId: input.workspaceId })
                : openCodevalancheStudioExternalUrl(url))}
            />
            {automations.length > 0 ? (
              <LabeledSection label={studioT("studio.sidebar.automations")}>
                {automations.map((item) => (
                  <EnvironmentRow
                    key={item.automation.id}
                    icon={<Clock aria-hidden className="size-[var(--cv-icon)]" />}
                    label={item.automation.name}
                    trailing={item.automation.enabled ? item.scheduleLabel : studioT("studio.activity.automationPaused")}
                    onClick={() => closeAfter(input.onOpenAutomations)}
                    chevron
                  />
                ))}
              </LabeledSection>
            ) : null}

            <CodevalancheStudioActivityInbox
              open={input.open}
              currentWorkspaceId={input.workspaceId}
              currentConversationId={input.conversationId}
              emptyListFocusRef={panelSectionsRef}
              onClose={() => input.onOpenChange(false)}
            />

            {/* Editor is capability-gated, not content-gated: opening the editor
                view is a real thing to do. What it may not do is claim a section
                before the workspace environment has been read, which is the state
                it used to render in. */}


            <CodevalancheStudioActivityContextSections
              workspaceId={input.workspaceId}
              conversationId={input.conversationId}
              open={input.open}
              preferences={preferences}
            />

            <CodevalancheActivityExtensions
              workspaceId={input.workspaceId}
              preferences={preferences}
              background={codevalancheBackground?.entries ?? []}
              previewSession={input.previewSession}
              computerUseSession={computerUseSession}
              computerUsePipVisible={computerUsePipVisible}
              computerUseDecisionPending={computerUseDecisionPending}
              onComputerUsePip={(action) => void controlComputerUsePip(action)}
              onComputerUseDecision={(action) => void decideComputerUse(action)}
              onStopComputerUse={() => void stopComputerUse()}
              onStopPreview={input.onStopPreview}
              onOpenOutput={(path) => closeAfter(() => input.onOpenOutput(path))}
              attentionItems={attentionItems}
              runningItems={runningItems}
              onOpenBrowser={() => closeAfter(input.onOpenBrowser)}
            />

            <CodevalancheStudioActivityMachineLoadSection
              open={input.open}
              visible={isCodevalancheActivityInboxModuleVisible(preferences, "machine_load")}
            />

            {actionError ? (
              <p role="alert" className="mx-1 mt-1.5 rounded-[var(--cv-radius-control)] border border-[color-mix(in_srgb,var(--cv-danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--cv-danger)_10%,transparent)] px-2.5 py-1.5 text-platform-caption leading-[1.35] text-[var(--cv-danger)]">
                {translateCodevalancheStudioDisplayMessage(actionError)}
              </p>
            ) : null}
      </CodevalancheStudioActivityPanelSurface>
    </div>
    </CodevalancheStudioActivitySnapshotProvider>
  )
}

export function CodevalancheStudioActivityRepositorySection(input: {
  repository: { nameWithOwner: string; url: string } | null
  visible: boolean
  onOpen: (url: string) => void
}) {
  const { repository } = input
  if (!repository || !codevalancheActivityInboxModuleOccupies("repository", {
    enabled: input.visible, capable: true, hasContent: true,
  })) return null
  return <LabeledSection label={getCodevalancheActivityInboxModuleCopy("repository").label}>
    <EnvironmentRow icon={<GitHubBrand aria-hidden className="size-[var(--cv-icon)]" />}
      label={repository.nameWithOwner} title={repository.nameWithOwner} external
      onClick={() => input.onOpen(repository.url)} />
  </LabeledSection>
}

export function useCodevalancheActivityPanelReturnFocus(
  open: boolean,
  rootRef: RefObject<HTMLDivElement | null>,
  panelRef: RefObject<HTMLDivElement | null>,
) {
  // 1.1.0: closing the overlay hands focus back to its toggle, also when it
  // was open at start and so has no opener for the shared surface to return to.
  const wasOpenRef = useRef(open)
  useEffect(() => {
    const closed = wasOpenRef.current && !open
    wasOpenRef.current = open
    if (!closed) return
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement
      if (active && active !== document.body && !panelRef.current?.contains(active)) return
      rootRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [open, panelRef, rootRef])
}

export function CodevalancheStudioActivityPanelToggle(input: {
  open: boolean
  controls?: string
  onOpenChange: (open: boolean) => void
}) {
  return (
    <div className={input.open ? "relative z-[60]" : undefined}>
      <CodevalancheStudioPanelToggleButton
        label={input.open ? studioT("studio.core.closeActivity") : studioT("studio.core.openActivity")}
        selected={input.open}
        expanded={input.open}
        controls={input.controls ?? "codevalanche-studio-activity-summary"}
        // A click opens or closes the overlay and changes nothing else: the
        // "open when Codevalanche starts" choice belongs to Settings (Q40).
        onClick={() => input.onOpenChange(!input.open)}
      >
        <ListChecks className="size-[var(--cv-icon)]" />
      </CodevalancheStudioPanelToggleButton>
    </div>
  )
}

export function CodevalancheStudioActivityPanelSurface(input: {
  id?: string
  open: boolean
  onClose: () => void
  rootRef: RefObject<HTMLDivElement | null>
  panelRef: RefObject<HTMLDivElement | null>
  panelViewport: CodevalancheStudioActivityPanelLayout | null
  menuRef: RefObject<HTMLButtonElement | null>
  preferences: CodevalancheActivityInboxPreferences
  onModuleChange: (moduleId: CodevalancheActivityInboxModuleId, visible: boolean) => void
  onManageInSettings: (() => void) | null
  status?: "attention" | "running"
  children: ReactNode
}) {
  const { panelViewport, rootRef } = input
  return (
    <PersistentDialogSurface open={input.open} modal={false} onClose={input.onClose}
      onEscapeKeyDown={event => {
        if (document.querySelector(CODEVALANCHE_ACTIVITY_OVERLAY_PORTAL_SELECTOR)) {
          event.preventDefault()
          return
        }
        // Cancel a pin rename before dismissing the panel moves focus and commits on blur.
        const focused = document.activeElement
        if (input.panelRef.current?.contains(focused)) cancelCodevalancheActivityEdit(focused)
      }}
      onInteractOutside={event => {
        const target = event.detail.originalEvent.target
        if (target instanceof Element && (rootRef.current?.contains(target) || target.closest("[data-codevalanche-activity-popover], [data-codevalanche-activity-portal]"))) event.preventDefault()
      }}>
      <div
        ref={input.panelRef}
        id={input.id ?? "codevalanche-studio-activity-summary"}
        data-codevalanche-activity-panel
        role="region"
        aria-label={studioT("studio.core.activity")}
        aria-hidden={!input.open}
        inert={!input.open}
        // Content-hugging with a viewport cap: short content makes a short
        // panel, long content scrolls inside instead of covering the window.
        style={{
          top: panelViewport?.top ?? 92,
          right: panelViewport?.right ?? 12,
          maxHeight: panelViewport?.maxHeight ?? "72dvh",
          width: panelViewport?.maxWidth ?? CODEVALANCHE_STUDIO_ACTIVITY_PANEL_MAX_WIDTH_PX,
        }}
        className={[
          "fixed z-50 flex max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-border-subtle)_72%,var(--cv-fg-muted)_28%)] bg-[var(--cv-surface)] shadow-[var(--shadow-lg)] transition-[transform,opacity] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
          input.open ? "translate-x-0 opacity-100" : "pointer-events-none translate-x-full opacity-0",
        ].join(" ")}
      >
        <header className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface)_92%,var(--cv-fg)_2%)] px-3.5">
          <h2 className="inline-flex items-center gap-2 text-platform-body font-semibold tracking-[-0.015em]">
            {studioT("studio.core.activity")}
            {input.status === "attention" ? (
              <span aria-hidden className="size-1.5 rounded-full bg-[var(--cv-warning)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--cv-warning)_24%,transparent)]" />
            ) : input.status === "running" ? (
              <span aria-hidden className="size-1.5 rounded-full bg-[var(--cv-success)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--cv-success)_22%,transparent)]" />
            ) : null}
          </h2>
          <ActivitySettingsMenu
            panelOpen={input.open}
            triggerRef={input.menuRef}
            preferences={input.preferences}
            onChange={input.onModuleChange}
            onManageInSettings={input.onManageInSettings}
          />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5 [scrollbar-width:thin] [&>section:first-of-type]:mt-0 [&>section:first-of-type]:border-t-0 [&>section:first-of-type]:pt-0">
          {input.children}
        </div>
      </div>
    </PersistentDialogSurface>
  )
}

/**
 * The overlay's quick menu: the same optional modules, still one click away.
 *
 * The rows are DERIVED from the module registry rather than listed here, so the
 * quick menu and the Activity Inbox Settings section cannot disagree about which
 * modules exist, what they are called, or which of them is on. "Manage in
 * Settings" is added beside them, not instead of them — the quick toggle is the
 * faster path and stays.
 */
function ActivitySettingsMenu(input: {
  panelOpen: boolean
  triggerRef: RefObject<HTMLButtonElement | null>
  preferences: CodevalancheActivityInboxPreferences
  onChange: (moduleId: CodevalancheActivityInboxModuleId, visible: boolean) => void
  onManageInSettings: (() => void) | null
}) {
  const presence = useCodevalancheOverlayMenuPresence(input.panelOpen)
  const [place, setPlace] = useState<{ side: "left" | "right" | "bottom"; sideOffset: number }>({ side: "bottom", sideOffset: 4 })
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setPlace(placeCodevalancheActivityMenuFrom(input.triggerRef.current, 176))
    presence.onOpenChange(nextOpen)
  }
  return (
    <DropdownMenu open={presence.open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger
        ref={input.triggerRef}
        aria-label={studioT("studio.activity.inbox.panelSections")}
        title={studioT("studio.activity.inbox.panelSections")}
        className="inline-flex size-6 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--ui-text-placeholder)] ui-hover-surface hover:text-[var(--cv-fg-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--ui-ring-focus)]"
      >
        <Filter aria-hidden className="size-[var(--cv-icon)]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side={place.side} align={place.side === "bottom" ? "end" : "start"} sideOffset={place.sideOffset} collisionPadding={8} className="w-44 max-w-[calc(100vw-1rem)] rounded-[var(--cv-radius-panel)] p-1" data-codevalanche-activity-portal>
        <DropdownMenuLabel className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[var(--cv-fg-muted)]">{studioT("studio.activity.inbox.panelSections")}</DropdownMenuLabel>
        {CODEVALANCHE_ACTIVITY_INBOX_MODULES.map((module) => (
          <DropdownMenuCheckboxItem
            key={module.id}
            className="min-h-[26px] rounded-[var(--cv-radius-control)] py-1 text-platform-caption"
            checked={isCodevalancheActivityInboxModuleVisible(input.preferences, module.id)}
            onCheckedChange={(checked) => input.onChange(module.id, checked === true)}
          >
            {getCodevalancheActivityInboxModuleCopy(module.id).label}
          </DropdownMenuCheckboxItem>
        ))}
        {input.onManageInSettings ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="min-h-[26px] rounded-[var(--cv-radius-control)] py-1 text-platform-caption"
              title={studioT("studio.activity.inbox.manageInSettingsDescription")}
              onSelect={input.onManageInSettings}
            >
              <Settings aria-hidden className="mr-2 size-[var(--cv-icon)]" />
              {studioT("studio.activity.inbox.manageInSettings")}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function CodevalancheActivityExtensions(input: {
  workspaceId: string
  preferences: CodevalancheActivityInboxPreferences
  background: CodevalancheWorkspaceActivityLedgerReport["entries"]
  previewSession: CodevalancheWorkspacePreviewSession | null
  computerUseSession: CodevalancheStudioComputerUseCard | null
  computerUsePipVisible: boolean
  computerUseDecisionPending: boolean
  onComputerUsePip: (action: "show" | "hide" | "focus") => void
  onComputerUseDecision: (action: "allow_once" | "allow_always" | "deny") => void
  onStopComputerUse: () => void
  onStopPreview: () => void
  onOpenOutput: (path: string) => void
  attentionItems: Array<{ id: string; label: string; detail: string }>
  runningItems: Array<{ id: string; label: string; detail: string }>
  onOpenBrowser: () => void
}) {
  const hasBrowser = input.previewSession?.status === "running"
  const hasBackground = input.background.length > 0 || hasBrowser
  // Same rule, same function. These modules already gated on content; routing
  // them through the model means there is ONE definition of "may occupy space"
  // rather than several hand-written `&&`s that agree only by luck.
  const occupies = (
    moduleId: CodevalancheActivityInboxModuleId,
    evidence: { capable: boolean; hasContent: boolean },
  ) => codevalancheActivityInboxModuleOccupies(moduleId, {
    enabled: isCodevalancheActivityInboxModuleVisible(input.preferences, moduleId),
    ...evidence,
  })
  return (
    <>
      {/* Attention and Now carry no switch: they are how the overlay reports what
          needs a person, and both already appear only when they have items. */}
      {input.attentionItems.length > 0 ? (
        <LabeledSection label={studioT("studio.activity.attention")}>
          {input.attentionItems.map((item) => (
            <EnvironmentRow key={item.id} icon={<ListChecks aria-hidden className="size-[var(--cv-icon)] text-[var(--cv-warning)]" />} label={item.label} title={item.label} trailing={item.detail} />
          ))}
        </LabeledSection>
      ) : null}
      {input.runningItems.length > 0 ? (
        <LabeledSection label={studioT("studio.activity.now")}>
          {input.runningItems.map((item) => (
            <EnvironmentRow key={item.id} icon={<Clock aria-hidden className="size-[var(--cv-icon)] text-[var(--cv-success)]" />} label={item.label} title={item.label} trailing={<span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--cv-warning)_14%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cv-warning)]"><span aria-hidden className="size-1.5 rounded-full bg-current" />{item.detail}</span>} />
          ))}
        </LabeledSection>
      ) : null}
      {occupies("computer_use", { capable: true, hasContent: Boolean(input.computerUseSession) })
        && input.computerUseSession ? (
        <LabeledSection label={getCodevalancheActivityInboxModuleCopy("computer_use").label}>
          <EnvironmentRow
            icon={<MonitorUp aria-hidden className="size-[var(--cv-icon)]" />}
            label={input.computerUseSession.title || studioT("studio.core.computerUse")}
            wrapLabel
            trailing={<span className={computerUseStatusChipClass(input.computerUseSession.status)}><span aria-hidden className="size-1.5 rounded-full bg-current" />{computerUseStatusLabel(input.computerUseSession.status)}</span>}
          />
          {input.computerUseSession.source === "native" ? (
            <EnvironmentRow
              icon={<ListChecks aria-hidden className="size-[var(--cv-icon)]" />}
              label={input.computerUseSession.app?.displayName || studioT("studio.core.computerUseApprovedApplication")}
              trailing={computerUseControlTierLabel(input.computerUseSession.controlTier)}
            />
          ) : null}
          {input.computerUseSession.action ? (
            <EnvironmentRow
              icon={<Clock aria-hidden className="size-[var(--cv-icon)]" />}
              label={studioT(
                input.computerUseSession.action.key,
                input.computerUseSession.action.params,
              )}
            />
          ) : null}
          {input.computerUseSession.status === "waiting_app_approval"
            && input.computerUseSession.pendingDecision?.kind === "app_access" ? (
            <div className="mx-1 my-1.5 rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-warning)_26%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_5%,var(--cv-surface-raised))] p-2.5">
              <p className="text-platform-caption leading-[1.38] text-[var(--cv-fg-secondary)]">
                {studioT("studio.core.computerUseAllowAgentToControlApplication", {
                  application: input.computerUseSession.app?.displayName || studioT("studio.core.computerUseApprovedApplication"),
                })}
              </p>
              {input.computerUseSession.pendingDecision.answerIn === "conversation" ? (
                // Asked in the conversation, where the run waits for it. One
                // place decides; this panel only says where that is.
                <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                  {studioT("studio.core.computerUseAnswerInConversation")}
                </p>
              ) : !input.computerUseDecisionPending ? (
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  <Button variant="native" size="unstyled" type="button" onClick={() => input.onComputerUseDecision("allow_once")} className="col-span-2 rounded-[var(--cv-radius-control)] border border-[color-mix(in_srgb,var(--cv-fg)_28%,transparent)] bg-[color-mix(in_srgb,var(--cv-fg)_13%,transparent)] px-2 py-1.5 text-platform-caption font-semibold text-[var(--cv-fg)] transition-colors hover:bg-[color-mix(in_srgb,var(--cv-fg)_19%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-ring-focus)]">{studioT("studio.core.computerUseAllowForThisTask")}</Button>
                  <Button variant="native" size="unstyled" type="button" onClick={() => input.onComputerUseDecision("allow_always")} className="rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-hover)] px-2 py-1.5 text-platform-caption font-medium text-[var(--cv-fg)] transition-colors hover:bg-[color-mix(in_srgb,var(--cv-fg)_12%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-ring-focus)]">{studioT("studio.core.computerUseAlwaysAllow")}</Button>
                  <Button variant="native" size="unstyled" type="button" onClick={() => input.onComputerUseDecision("deny")} className="rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-danger)_12%,transparent)] px-2 py-1.5 text-platform-caption font-medium text-[var(--cv-danger)] transition-colors ui-hover-destructive focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-ring-focus)]">{studioT("studio.remaining.deny")}</Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {input.computerUseSession.status === "active"
            || input.computerUseSession.status === "observing"
            || input.computerUseSession.status === "acting" ? (
            <EnvironmentRow
              icon={<MonitorUp aria-hidden className="size-[var(--cv-icon)]" />}
              label={studioT("studio.core.computerUsePictureInPicture")}
              trailing={input.computerUsePipVisible ? studioT("studio.core.computerUseHide") : studioT("studio.core.computerUseShow")}
              onClick={() => input.onComputerUsePip(input.computerUsePipVisible ? "hide" : "show")}
            />
          ) : null}
          {input.computerUsePipVisible ? (
            <EnvironmentRow icon={<MonitorUp aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.core.computerUseFocusPictureInPicture")} onClick={() => input.onComputerUsePip("focus")} />
          ) : null}
          {input.computerUseSession.source === "native"
            && !input.computerUseDecisionPending
            && input.computerUseSession.status !== "stopped"
            && input.computerUseSession.status !== "failed" ? (
            <EnvironmentRow
              icon={<Square aria-hidden className="size-[var(--cv-icon)]" />}
              label={studioT("studio.core.computerUseStop")}
              tone="destructive"
              onClick={input.onStopComputerUse}
            />
          ) : null}
        </LabeledSection>
      ) : null}
      {occupies("browser", { capable: true, hasContent: hasBrowser }) ? (
        <LabeledSection label={getCodevalancheActivityInboxModuleCopy("browser").label}>
          <EnvironmentRow icon={<Globe aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.steps.kind.browser")} trailing={<span className="font-mono text-[11.5px]">{input.previewSession?.url ?? studioT("studio.remaining.open")}</span>} onClick={input.onOpenBrowser} chevron />
        </LabeledSection>
      ) : null}

      {occupies("background_processes", { capable: true, hasContent: hasBackground }) ? (
        <LabeledSection label={getCodevalancheActivityInboxModuleCopy("background_processes").label}>
          {hasBrowser ? <EnvironmentRow icon={<Globe aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.activity.previewServer")} trailing={<span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--cv-warning)_14%,transparent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cv-warning)]"><span aria-hidden className="size-1.5 rounded-full bg-current" />{studioT("studio.core.runningTitle")}</span>} onClick={input.onOpenBrowser} /> : null}
          {hasBrowser ? <EnvironmentRow icon={<Square aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.activity.stopPreviewServer")} tone="destructive" onClick={input.onStopPreview} /> : null}
          {input.background.map((entry) => (
            <EnvironmentRow key={entry.id} icon={<UsersRound aria-hidden className="size-[var(--cv-icon)]" />} label={entry.title} title={entry.summary} />
          ))}
        </LabeledSection>
      ) : null}

      {/* Capability-gated: the environment file belongs to the workspace, and
          the panel below reports its own contents honestly. */}

    </>
  )
}

function workspaceFolderName(value: string) {
  const name = value.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1)
  return !name || isCodevalancheAppOwnFolder(name)
    ? studioT("studio.remaining.project") : name
}
