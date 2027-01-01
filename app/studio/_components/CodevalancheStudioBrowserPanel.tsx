"use client"

import { SCREENSHOT_WIDTH, SCREENSHOT_HEIGHT, SCREENSHOT_TYPE } from "../../../lib/generated/contracts/browser-screenshot.ts"
import { CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS } from "./CodevalancheStudioBrowserPanelOverlays"
import { PageAnnotationRecheck } from "./PageAnnotationRecheck"
import { buildCodevalancheUserBrowserTabCapture } from "@/lib/codevalanche/browser/codevalancheUserBrowserFloatingCover.ts"
import { CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT } from "./codevalancheStudioBrowserAnnotateShortcut.ts"
import { browserPaneRecords } from "./video/recordingOffer.ts"
import { CodevalancheStudioPublish } from "./CodevalancheStudioPublish"
import dynamic from "next/dynamic"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization.ts"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import type { AgentChatContainerRenderProps } from "@/app/studio/_components/containers/AgentChatContainer"
import { InspectorContainer } from "@/app/studio/_components/containers/InspectorContainer"
import { isRefusedAgentChatPreviewEvidenceSubmission, readAgentChatPreviewEvidenceRefusalMessage } from "@/app/studio/_components/containers/agentChatPreviewEvidenceSubmission.ts"
import { usePreviewController } from "@/app/studio/_components/containers/PreviewContainer"
import {
  createCodevalancheUserBrowserVisibilityCoordinator,
  isCodevalancheUserBrowserPageTabKind,
  traverseCodevalancheUserBrowserNativeHistory,
  type CodevalancheDesktopUserBrowserBridge,
  type CodevalancheUserBrowserTabNavigation,
  type CodevalancheUserBrowserVisibilityCoordinator,
} from "@/lib/codevalanche/browser/codevalancheUserBrowserContracts.ts"
import { resolveCodevalanchePreviewAnnotationEligibility } from "@/lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { buildCodevalanchePreviewProblemPrompt } from "@/lib/codevalanche/workspace/workspacePreviewProblems.ts"
import {
  buildCodevalanchePreviewCaptureEvidence,
  buildCodevalanchePreviewCapturePrompt,
  isCodevalanchePreviewCaptureCurrent,
  resolveCodevalanchePreviewViewportSelection,
  resolveCodevalanchePreviewViewportSize,
  type CodevalanchePreviewCaptureEvidence,
  type CodevalanchePreviewDisplayMode,
  type CodevalanchePreviewViewportKind,
} from "@/lib/codevalanche/workspace/workspacePreviewViewport.ts"
import { useCodevalancheStudioPreviewProblems } from "./useCodevalancheStudioPreviewProblems"
import { useCodevalancheStudioBrowserConsentRequests } from "./codevalancheStudioBrowserConsentWatch"
import { buildCodevalancheStudioBrowserPanelActiveSession } from "./codevalancheStudioBrowserPanelActiveSession"
import { useCodevalancheStudioNativeServerReachability } from "./useCodevalancheStudioNativeServerReachability"
import { requireCodevalancheStudioBrowserScreenshotBlob } from "./codevalancheStudioBrowserScreenshot"
import { formatCodevalancheStudioBrowserFailure, type CodevalancheStudioBrowserRefusedTab } from "./codevalancheStudioBrowserFailureMessage"
import { formatCodevalancheVisibleFailureSentence } from "@/lib/agent/codevalancheUserFacingFailure"
import { createDefaultCodevalancheStudioPreviewViewportState, isCodevalancheStudioHttpBrowserUrl, isCodevalancheStudioLocalBrowserUrl, normalizeCodevalancheStudioBrowserUrl, readCodevalancheStudioBrowserJson, readStoredCodevalancheStudioPreviewViewport, writeStoredCodevalancheStudioPreviewViewport } from "./CodevalancheStudioBrowserPanelModel"
// Written in parallel against lib/codevalanche/browser/codevalancheUserBrowserContracts.ts;
// the integrator reconciles these modules with this panel.
import { createCodevalancheUserBrowserTabsState } from "./codevalancheStudioUserBrowserTabsModel"
import { applyCodevalancheStudioBrowserNativeEvent } from "./codevalancheStudioBrowserNativeEvents"
import {
  CODEVALANCHE_USER_BROWSER_HISTORY_FORGOTTEN_EVENT,
  forgetCodevalancheUserBrowserHistory,
  type CodevalancheUserBrowserHistoryForgotten,
} from "./codevalancheStudioUserBrowserHistory"
import { recordCodevalancheStudioBrowserTitle, recordCodevalancheStudioBrowserVisit } from "./codevalancheStudioBrowserVisitRecorder"
import { loadCodevalancheStudioBrowserProjectData, useCodevalancheStudioBrowserNavigation, type CodevalancheStudioBrowserDataReadFailed } from "./useCodevalancheStudioBrowserNavigation"
import { codevalancheStudioBrowserConversationTabs as conversationTabs, readCodevalancheDesktopUserBrowserBridge } from "./codevalancheStudioBrowserConversationTabs"
import { useCodevalancheStudioBrowserPanelFigma } from "./useCodevalancheStudioBrowserPanelFigma"
import { CodevalancheStudioBrowserCaptureReview, CodevalancheStudioBrowserConsentBanner, CodevalancheStudioBrowserContent, CodevalancheStudioBrowserDataPanel, CodevalancheStudioBrowserProblemsPanel, CodevalancheStudioBrowserTabStrip, CodevalancheStudioBrowserToolbar, CodevalancheStudioBrowserViewportToolbar, useCodevalancheUserBrowserEventSubscription } from "./CodevalancheStudioBrowserPanelView"
import { removeCodevalancheDesktopBrowserHistoryEntryViaApi } from "@/lib/desktop/codevalancheDesktopBrowserDataClient"
import type {
  CodevalancheDesktopBrowserDownloadEntry,
  CodevalancheDesktopBrowserHistoryEntry,
} from "@/lib/desktop/codevalancheDesktopBrowserDataStore"
import { fetchCodevalancheDesktopSettings, saveCodevalancheDesktopSettings } from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { createCodevalancheDesktopSettingsReader } from "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder"
import { normalizeCodevalancheDesktopBrowserSettings, type CodevalancheDesktopBrowserSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import type { CodevalancheBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import { useCodevalancheStudioBrowserAgentStrip } from "./codevalancheStudioBrowserAgentStripTabs"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

// Loaded only once a recording is asked for in the menu.
const BrowserRecording = dynamic(() => import("./CodevalancheStudioBrowserRecording"), { ssr: false })

/**
 * Owner decision 2026-08-10: the browser has NO preview-lifecycle concept.
 * There are no start/stop props, no permission-grant plumbing, no restart
 * repair - the preview appears as a tab while its session runs and vanishes
 * when it stops. Agents and the preview surfaces own that lifecycle entirely.
 */
export type CodevalancheStudioBrowserPanelProps = {
  selectedWorkspaceId: string
  selectedWorkspaceRoot?: string
  /** Owner, 12 Oct 2026: the open tabs are the conversation's; kept under this key (absent: the project). */
  tabsScopeKey?: string
  recordingScope?: string
  recordingModel?: import("../../../lib/ai/codevalancheProviderContracts").CodevalancheRunModelChoice | null
  recordingHidden?: boolean
  onKeepRecording?: (keep: boolean) => void
  /** The conversation the tabs are; only addresses for it (or for none) are taken. */
  conversationId?: string | null
  onOpenBrowserAgent?: (activity: CodevalancheBrowserAgentActivity) => void
  /** The project's name, for the drafts this panel writes for the agent (audit UI-22). */
  selectedWorkspaceName?: string
  previewUrl: string | null
  previewState: ReturnType<typeof usePreviewController>["state"]
  inspectorState: ReturnType<typeof usePreviewController>["inspectorState"]
  previewDispatch: ReturnType<typeof usePreviewController>["dispatch"]
  previewInspectorEnabled: boolean
  onSubmitPreviewEvidencePrompt: AgentChatContainerRenderProps["onSubmitPreviewEvidencePrompt"]
  /** Puts text in this conversation's composer, unsent ("Compare with the app"). */
  onAddToComposer?: AgentChatContainerRenderProps["onAddTerminalSelectionToChat"]
  onRefreshPreview: () => void
  /**
   * The side panel's own controls (expand, terminal, close), rendered at
   * the right end of the browser tab strip: the strip is the panel's header
   * row now that no tab strip sits above the modes (2026-09-09).
   */
  headerControls?: ReactNode
}

export function CodevalancheStudioBrowserPanel(input: CodevalancheStudioBrowserPanelProps) {
  const [visibilityCoordinator] = useState(() => createCodevalancheUserBrowserVisibilityCoordinator())
  return (
    <CodevalancheStudioBrowserWorkspacePanel
      key={input.tabsScopeKey ?? input.selectedWorkspaceId}
      {...input}
      visibilityCoordinator={visibilityCoordinator}
    />
  )
}

/**
 * The open tabs of each conversation outlive the panel (D63, 2026-09-06; per
 * conversation since the owner's 12 Oct 2026 decision), kept with who opened
 * them in codevalancheStudioBrowserConversationTabs.ts: a conversation's
 * native tabs stay live, hidden, while it is not on screen, and its run
 * keeps browsing in them.
 */
function CodevalancheStudioBrowserWorkspacePanel(
  input: CodevalancheStudioBrowserPanelProps & {
    visibilityCoordinator: CodevalancheUserBrowserVisibilityCoordinator
  },
) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [recordingView, setRecordingView] = useState<"page" | "recording" | "editing">("page")
  const editingRecording = recordingView === "editing"
  const setEditingRecording = useCallback((on: boolean) => setRecordingView(on ? "editing" : "page"), [])
  const recordApp = input.recordingScope && browserPaneRecords() ? () => setRecordingView(view => view === "page" ? "recording" : view) : undefined
  // The native annotation dock never has an iframe; the container's iframe
  // ref is a preview-transport concern and stays empty for it.
  const nativeInspectorIframeRef = useRef<HTMLIFrameElement | null>(null)
  // Bumped per tab on every committed native navigation: the page the overlay
  // was installed in is gone, so the dock re-installs and re-enables it. Per
  // tab, so a background tab loading does not make the tab on screen look
  // like a new document.
  const [nativeLoadEpochs, setNativeLoadEpochs] = useState<ReadonlyMap<string, number>>(() => new Map())
  // Which document of each native tab the annotation overlay was evaluated
  // into (D2). Held here, not in the dock: the dock is keyed per tab and
  // unmounts on every tab switch, and the page it leaves behind must still be
  // switched off when annotate mode ends or the tab loses the screen.
  const nativeOverlayInstallsRef = useRef(new Map<string, string>())
  const tabsScope = input.tabsScopeKey ?? input.selectedWorkspaceId
  const [tabsState, setTabsState] = useState(
    () => conversationTabs.remembered(tabsScope) ?? createCodevalancheUserBrowserTabsState(),
  )
  const tabsStateRef = useRef(tabsState)
  tabsStateRef.current = tabsState
  conversationTabs.remember(tabsScope, tabsState)
  useEffect(() => conversationTabs.mountPanel(tabsScope, input.selectedWorkspaceId, setTabsState), [tabsScope, input.selectedWorkspaceId])
  // Owner, 12 Oct 2026: a conversation's native tabs carry its owner and stay live, hidden, when it leaves the screen.
  const nativeTabs = input.tabsScopeKey ? { owner: conversationTabs.ownerOf(tabsScope), keeper: conversationTabs.keeper(tabsScope, input.selectedWorkspaceId) } : undefined
  const tabNavigationRef = useRef(new Map<string, CodevalancheUserBrowserTabNavigation>())
  const confirmedTabNavigationRef = useRef(new Map<string, CodevalancheUserBrowserTabNavigation>())
  const pendingTabNavigationBaselineRef = useRef(new Map<string, { navigation: CodevalancheUserBrowserTabNavigation; url: string }>())
  const [navigationIntentEpoch, setNavigationIntentEpoch] = useState(0)
  const [nativeHistory, setNativeHistory] = useState<ReadonlyMap<string, { canGoBack: boolean; canGoForward: boolean }>>(() => new Map())
  // Undefined until it was read; null when this window has none.
  const [readUserBrowserBridge, setUserBrowserBridge] = useState<CodevalancheDesktopUserBrowserBridge | null | undefined>(undefined)
  const userBrowserBridge = readUserBrowserBridge ?? null, userBrowserBridgeRead = readUserBrowserBridge !== undefined
  const [viewport, setViewport] = useState(() =>
    readStoredCodevalancheStudioPreviewViewport(input.selectedWorkspaceId),
  )
  const [viewportScale, setViewportScale] = useState(1)
  const [capture, setCapture] = useState<{
    evidence: CodevalanchePreviewCaptureEvidence
    file: File
    imageUrl: string
  } | null>(null)
  const [isSendingCapture, setIsSendingCapture] = useState(false)
  const isSendingCaptureRef = useRef(false)
  const [browserNotice, setBrowserNotice] = useState<string | null>(null)
  const refusedTabRef = useRef<CodevalancheStudioBrowserRefusedTab | null>(null)
  const [isCapturingScreenshot, setIsCapturingScreenshot] = useState(false)
  const [isProblemsPanelOpen, setIsProblemsPanelOpen] = useState(false)
  // Settings > Browser, read from the settings authority and re-read when it
  // publishes a change. Null until the first read lands: the chrome renders
  // with the shipped defaults and the full-URL toggle stays hidden.
  const [browserSettings, setBrowserSettings] = useState<CodevalancheDesktopBrowserSettings | null>(null)
  // No master switch (owner decision 2026-09-23). The agent's browser worker
  // is served by the shell for the project on screen (Q10), open panel or
  // not; each site is still asked for, in the conversation (and in the banner
  // below), the first time the agent uses it.
  const [serverHistory, setServerHistory] = useState<readonly CodevalancheDesktopBrowserHistoryEntry[]>([])
  const tabVisits = conversationTabs.visitsOf(tabsScope) // who opened each tab, and its titles
  const historyScopeRef = useRef({
    workspaceId: input.selectedWorkspaceId,
    generation: 0,
    forgottenUrlGenerations: new Map<string, number>(),
  })
  if (historyScopeRef.current.workspaceId !== input.selectedWorkspaceId) {
    historyScopeRef.current = {
      workspaceId: input.selectedWorkspaceId,
      generation: 0,
      forgottenUrlGenerations: new Map(),
    }
  }
  const [serverDownloads, setServerDownloads] = useState<readonly CodevalancheDesktopBrowserDownloadEntry[]>([])
  const [dataReadFailed, setDataReadFailed] = useState<CodevalancheStudioBrowserDataReadFailed>({ history: false, downloads: false })
  const [dataPanelMode, setDataPanelMode] = useState<"history" | "downloads" | null>(null)
  const cancelProjectDataReadRef = useRef<() => void>(() => {})
  const readProjectData = () => {
    cancelProjectDataReadRef.current()
    cancelProjectDataReadRef.current = loadCodevalancheStudioBrowserProjectData({
      workspaceId: input.selectedWorkspaceId,
      scopeRef: historyScopeRef,
      setServerHistory,
      setServerDownloads,
      setReadFailed: setDataReadFailed,
    })
  }
  /** The agent and finished downloads add rows too: a drawer opens on what the project has now. */
  function toggleDataPanel(mode: "history" | "downloads") {
    if (dataPanelMode !== mode) readProjectData()
    setDataPanelMode(dataPanelMode === mode ? null : mode)
  }
  // Consent prompts the agent's browser is waiting on. The poll is the shared
  // one (codevalancheStudioBrowserConsentWatch.ts): held while the panel is
  // mounted, as before, and also by the conversation while its run is live,
  // so an answer given in either place clears both.
  const pendingConsents = useCodevalancheStudioBrowserConsentRequests({ workspaceId: input.selectedWorkspaceId, active: true })
  const [isAnsweringConsent, setIsAnsweringConsent] = useState(false)
  const [problemAskDraft, setProblemAskDraft] = useState<string | null>(null)
  const [isSendingProblemAsk, setIsSendingProblemAsk] = useState(false)
  const isSendingProblemAskRef = useRef(false)
  const activeTab = tabsState.tabs.find((tab) => tab.id === tabsState.activeTabId) || null
  const previewTab = tabsState.tabs.find((tab) => tab.kind === "preview") || null
  const activeBrowserUrl = activeTab?.url || ""
  const isActiveBrowserUrlLocal = Boolean(activeBrowserUrl && isCodevalancheStudioLocalBrowserUrl(activeBrowserUrl))
  const currentPreviewUrl = input.previewUrl || input.previewState.session?.url || ""
  const previewSessionStatus = input.previewState.session?.status
  const runningPreviewUrl =
    previewSessionStatus === "running" && currentPreviewUrl
      ? normalizeCodevalancheStudioBrowserUrl(currentPreviewUrl)
      : ""
  // The preview session is authoritative for the preview tab; a plain local web
  // tab gets the derived local-browser session shape instead.
  const shouldUseRunningPreviewUrl = activeTab?.kind === "preview"
  const normalizedSelectedUrl =
    !shouldUseRunningPreviewUrl && isActiveBrowserUrlLocal
      ? normalizeCodevalancheStudioBrowserUrl(activeBrowserUrl)
      : ""
  const { browserSession } = useMemo(
    () => buildCodevalancheStudioBrowserPanelActiveSession({
      normalizedSelectedUrl,
      previewSession: input.previewState.session,
    }),
    [input.previewState.session, normalizedSelectedUrl],
  )
  const effectiveBrowserSession = shouldUseRunningPreviewUrl
    ? input.previewState.session
    : browserSession
  // One truth for "can this page be annotated". The preview tab is keyed on
  // the authoritative preview session; any other tab is keyed on the tab and
  // the URL it is on, and needs the shell to run the overlay in it.
  const nativeAnnotationTransportAvailable = typeof userBrowserBridge?.evalScript === "function"
  const activeTabIsPage = Boolean(activeTab && isCodevalancheUserBrowserPageTabKind(activeTab.kind))
  const supportsSecondSession = Boolean(userBrowserBridge && /Windows/i.test(navigator.userAgent))

  /** `tabId`: the page tab that shows it; its owner opened the page (owner, 12 Oct 2026). */
  function rememberBrowserVisit(workspaceId: string, url: string, title: string, tabId?: string) {
    recordCodevalancheStudioBrowserVisit({ scopeRef: historyScopeRef, workspaceId, url, title: title || tabVisits.titleFor(tabId, url),
      origin: tabVisits.originOf(tabId), setServerHistory })
  }

  function handleNativeHistory(direction: "back" | "forward") {
    if (!activeTab || !isCodevalancheUserBrowserPageTabKind(activeTab.kind) || !userBrowserBridge) return
    const capability = nativeHistory.get(activeTab.id)
    if (typeof userBrowserBridge.traverseHistory !== "function" || !(direction === "back" ? capability?.canGoBack : capability?.canGoForward)) return
    const tabId = activeTab.id
    setBrowserNotice(null)
    void traverseCodevalancheUserBrowserNativeHistory(userBrowserBridge, tabId, direction).then((result) => {
      if (!result.ok && tabsStateRef.current.activeTabId === tabId) {
        setBrowserNotice(formatCodevalancheStudioBrowserFailure("history", { code: result.error }))
      }
    })
  }

  const nav = useCodevalancheStudioBrowserNavigation({
    selectedWorkspaceId: input.selectedWorkspaceId,
    conversationId: input.conversationId ?? null,
    tabsState,
    tabsStateRef,
    setTabsState,
    activeTab,
    previewTab,
    activeBrowserUrl,
    runningPreviewUrl,
    browserSettings,
    onRecordApp: recordApp,
    serverHistory,
    userBrowserBridge,
    iframeRef,
    tabNavigationRef,
    confirmedTabNavigationRef,
    pendingTabNavigationBaselineRef,
    nativeOverlayInstallsRef,
    tabVisits,
    setNativeHistory,
    setNativeLoadEpochs,
    setNavigationIntentEpoch,
    setBrowserNotice,
    onReadProjectData: readProjectData,
    isAnsweringConsent,
    setIsAnsweringConsent,
    onRefreshPreview: input.onRefreshPreview,
    onNativeHistory: handleNativeHistory,
    rememberBrowserVisit,
  })
  const { committedBrowserUrl, rollbackPendingTabNavigation } = nav

  const browserAgent = useCodevalancheStudioBrowserAgentStrip({ workspaceId: input.selectedWorkspaceId, conversationId: input.conversationId ?? null, pendingConsents, scope: tabsScope, tabs: tabsState.tabs, pool: conversationTabs, onSelectTab: nav.handleSelectTab, onCloseTab: nav.handleCloseTab, onOpenBrowserAgent: input.onOpenBrowserAgent })
  // Figma tab (22 Oct 2026): its start screen, bar and composer chip; annotate stays off on figma.com.
  const figma = useCodevalancheStudioBrowserPanelFigma({ activeTab, conversationId: input.conversationId ?? null, workspaceId: input.selectedWorkspaceId,
    serverHistory, previewRunning: Boolean(runningPreviewUrl), onAddToComposer: input.onAddToComposer, setNotice: setBrowserNotice,
    tabsStateRef, setTabsState, navigateTabTo: nav.navigateTabTo, rememberVisit: rememberBrowserVisit, isHttpUrl: isCodevalancheStudioHttpBrowserUrl })
  const nativeDiagnosticsSession = useMemo(() => {
    if (activeTab?.kind !== "web" || !nativeAnnotationTransportAvailable || committedBrowserUrl !== activeBrowserUrl || !isCodevalancheStudioLocalBrowserUrl(committedBrowserUrl, { allowHttps: true })) return null
    const session = browserSession ?? buildCodevalancheStudioBrowserPanelActiveSession({
      normalizedSelectedUrl: normalizeCodevalancheStudioBrowserUrl(activeBrowserUrl),
      previewSession: input.previewState.session,
    }).browserSession
    if (!session) return null
    return {
      ...session,
      workspaceId: input.selectedWorkspaceId,
      launchId: ["native", activeTab.id, committedBrowserUrl, nativeLoadEpochs.get(activeTab.id) ?? 0].join("|"),
    }
  }, [activeBrowserUrl, activeTab?.id, activeTab?.kind, browserSession, committedBrowserUrl, input.previewState.session, input.selectedWorkspaceId, nativeAnnotationTransportAvailable, nativeLoadEpochs])
  const problemsSession = nativeDiagnosticsSession ?? input.previewState.session
  const nativeReachability = useCodevalancheStudioNativeServerReachability({
    url: nativeDiagnosticsSession?.url ?? null,
    documentKey: nativeDiagnosticsSession?.launchId ?? null,
  })
  const previewProblems = useCodevalancheStudioPreviewProblems({
    previewIframeRef: iframeRef,
    session: problemsSession,
    workspaceId: input.selectedWorkspaceId,
    transport: nativeDiagnosticsSession ? "native" : "preview",
    nativeReachability,
  })
  const annotationEligibility = figma.annotateUnavailableReason
    ? { eligible: false as const, reasonKey: "studio.figma.annotateUnavailable" as const }
    : resolveCodevalanchePreviewAnnotationEligibility({
      browserUrl: activeBrowserUrl,
      inspectorEnabled: input.previewInspectorEnabled,
      previewSession: input.previewState.session,
      activeTab: activeTab ? { kind: activeTab.kind === "preview" ? "preview" : "web", id: activeTab.id, url: activeTab.url } : null,
      nativeTransportAvailable: nativeAnnotationTransportAvailable,
    })
  const annotationPreviewKey = annotationEligibility.eligible && annotationEligibility.transport === "preview"
    ? annotationEligibility.previewKey
    : null
  const nativeAnnotationKey = annotationEligibility.eligible && annotationEligibility.transport === "native"
    ? annotationEligibility.previewKey
    : null
  const annotationBlockedReason = annotationEligibility.eligible ? null : studioT(annotationEligibility.reasonKey)
  // Capture answers the same question as annotate - is the frame on screen the
  // running workspace preview - but it does not depend on the inspector build
  // flag, so the rule is asked with that gate already satisfied.
  const captureEligibility = resolveCodevalanchePreviewAnnotationEligibility({
    browserUrl: activeBrowserUrl,
    inspectorEnabled: true,
    previewSession: input.previewState.session,
  })
  const previewLaunchKey = captureEligibility.eligible ? captureEligibility.previewKey : null
  const captureBlockedReason = captureEligibility.eligible ? null : studioT(captureEligibility.reasonKey)

  // The bridge is discovered without consulting the capability bit: the first
  // secure native create is what is allowed to prove that capability.
  useEffect(() => {
    setUserBrowserBridge(readCodevalancheDesktopUserBrowserBridge())
  }, [])

  useEffect(() => {
    // Ordered reads: the mount read and the one the save's event starts are in
    // flight together, and the panel must act on the newest answer rather than
    // the last to arrive — a link opened in the wrong place is the visible cost.
    const loadBrowserSettings = createCodevalancheDesktopSettingsReader({
      read: () => fetchCodevalancheDesktopSettings(),
      select: (result) => normalizeCodevalancheDesktopBrowserSettings(result.settings.browser),
      publish: setBrowserSettings,
    })
    void loadBrowserSettings.load()
    const onChanged = (event: Event) => loadBrowserSettings.handleChanged(event)
    window.addEventListener("codevalanche-desktop-settings-changed", onChanged)
    return () => {
      loadBrowserSettings.cancel()
      window.removeEventListener("codevalanche-desktop-settings-changed", onChanged)
    }
  }, [])

  // Server-side history and downloads for this project. The renderer's
  // localStorage is a warm cache that the per-boot Studio origin empties at
  // every restart; these rows are the ones that survive.
  useEffect(() => {
    setServerHistory([])
    setServerDownloads([])
    setDataReadFailed({ history: false, downloads: false })
    readProjectData()
    return () => cancelProjectDataReadRef.current()
  }, [input.selectedWorkspaceId])

  // Audit N2: history cleared or removed anywhere (Settings, or this panel)
  // leaves this panel's copy of the server rows too, so the address bar stops
  // suggesting it at once rather than at the next project switch.
  useEffect(() => {
    const onForgotten = (event: Event) => {
      const detail = (event as CustomEvent<CodevalancheUserBrowserHistoryForgotten>).detail
      const historyScope = historyScopeRef.current
      if (!detail || (detail.workspaceId && detail.workspaceId !== historyScope.workspaceId)) return
      if (detail.url) {
        historyScope.forgottenUrlGenerations.set(detail.url, (historyScope.forgottenUrlGenerations.get(detail.url) ?? 0) + 1)
      } else {
        historyScope.generation += 1
        historyScope.forgottenUrlGenerations.clear()
      }
      setServerHistory((current) => detail.url ? current.filter((entry) => entry.url !== detail.url) : [])
    }
    window.addEventListener(CODEVALANCHE_USER_BROWSER_HISTORY_FORGOTTEN_EVENT, onForgotten)
    return () => window.removeEventListener(CODEVALANCHE_USER_BROWSER_HISTORY_FORGOTTEN_EVENT, onForgotten)
  }, [input.selectedWorkspaceId])

  // One subscription serves every native tab. The action resolver rejects
  // stale tab ids before any renderer state can change.
  useCodevalancheUserBrowserEventSubscription(
    userBrowserBridge,
    input.selectedWorkspaceId,
    (event) => applyCodevalancheStudioBrowserNativeEvent({
      event,
      workspaceId: input.selectedWorkspaceId,
      tabsStateRef,
      tabNavigationRef,
      confirmedTabNavigationRef,
      pendingTabNavigationBaselineRef,
      setNativeHistory,
      setNativeLoadEpochs,
      setNavigationIntentEpoch,
      setTabsState,
      setBrowserNotice,
      rememberBrowserVisit,
      rememberBrowserTitle: (workspaceId, tabId, url, title) => recordCodevalancheStudioBrowserTitle({ visits: tabVisits, scopeRef: historyScopeRef, workspaceId, tabId, url, title, setServerHistory }),
      inheritTabOrigin: tabVisits.inherit,
      rollbackPendingTabNavigation,
      refusedTabRef,
    }),
  )

  // The viewport belongs to the project, so it survives closing and reopening
  // the Browser tab and starts fresh when another project is selected.
  useEffect(() => {
    setViewport(readStoredCodevalancheStudioPreviewViewport(input.selectedWorkspaceId))
  }, [input.selectedWorkspaceId])

  useEffect(() => {
    writeStoredCodevalancheStudioPreviewViewport(input.selectedWorkspaceId, viewport)
  }, [input.selectedWorkspaceId, viewport])

  // A new preview launch is a new page: the selection goes back to the default
  // rather than silently describing the old session's layout.
  const lastPreviewLaunchKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!previewLaunchKey) return
    const previous = lastPreviewLaunchKeyRef.current
    lastPreviewLaunchKeyRef.current = previewLaunchKey
    if (previous && previous !== previewLaunchKey) {
      setViewport(createDefaultCodevalancheStudioPreviewViewportState())
    }
  }, [previewLaunchKey])

  // A capture describes one launch. When that launch is gone the image is
  // dropped instead of being offered against a page that is no longer running.
  useEffect(() => {
    if (!capture) return
    if (isCodevalanchePreviewCaptureCurrent(capture.evidence, previewLaunchKey)) return
    URL.revokeObjectURL(capture.imageUrl)
    setCapture(null)
    setBrowserNotice(studioT("studio.remaining.previewRestartedViewportDiscarded"))
  }, [capture, previewLaunchKey])

  // Audit UI-21: the unmount cleanup reads the capture of the LAST render. The
  // mount-time closure it used only ever saw `null`, so a capture taken and not
  // sent was never revoked when the panel unmounted (every project switch).
  const captureForUnmountRef = useRef(capture)
  useEffect(() => {
    captureForUnmountRef.current = capture
  }, [capture])
  useEffect(() => {
    return () => {
      const current = captureForUnmountRef.current
      if (current) URL.revokeObjectURL(current.imageUrl)
    }
    // Only the unmount cleanup matters here; live replacements revoke their own.
  }, [])

  // Annotate mode cannot outlive the preview it was opened against: a stop, a
  // restart, or a walk to another tab closes it and says why. A panel that just
  // opened has not looked for the app's browser yet: that is no reason.
  useEffect(() => {
    if (!userBrowserBridgeRead || !annotationBlockedReason || input.inspectorState.mode !== "annotate") return
    input.previewDispatch({ type: "inspector/setMode", mode: null })
    input.previewDispatch({ type: "inspector/clearSelection" })
    setBrowserNotice(annotationBlockedReason)
  }, [annotationBlockedReason, input.inspectorState.mode, input.previewDispatch, userBrowserBridgeRead])

  useEffect(() => {
    if (previewProblems.activeProblems.length === 0) {
      setProblemAskDraft(null)
    }
  }, [previewProblems.activeProblems.length])

  function handleNativeBrowserRefusal(tabId: string, error: string) {
    const backTo = rollbackPendingTabNavigation(tabId)
    if (tabsStateRef.current.activeTabId === tabId) {
      refusedTabRef.current = { tabId, backTo }
      setBrowserNotice(formatCodevalancheStudioBrowserFailure("navigation", { code: error }))
    }
  }

  async function handleToggleFullUrl() {
    if (!browserSettings) return
    const nextShowFullUrl = !browserSettings.showFullUrl
    const current = await fetchCodevalancheDesktopSettings()
    if (!current.ok) {
      setBrowserNotice(formatCodevalancheStudioBrowserFailure("settingsRead"))
      return
    }
    const saved = await saveCodevalancheDesktopSettings({ ...current.settings,
      browser: { ...normalizeCodevalancheDesktopBrowserSettings(current.settings.browser), showFullUrl: nextShowFullUrl },
    }, undefined, { expectedRevision: current.revision })
    if (!saved.ok) {
      setBrowserNotice(formatCodevalancheStudioBrowserFailure("settingsSave", { code: saved.error }))
      return
    }
    setBrowserSettings(normalizeCodevalancheDesktopBrowserSettings(saved.settings.browser))
    window.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
  }

  async function handleRemoveHistoryEntry(entry: CodevalancheDesktopBrowserHistoryEntry) {
    const ok = await removeCodevalancheDesktopBrowserHistoryEntryViaApi({ workspaceId: entry.workspaceId, url: entry.url })
    if (ok) forgetCodevalancheUserBrowserHistory({ workspaceId: entry.workspaceId, url: entry.url }) // Audit N2
    else setBrowserNotice(settingsT("settings.browser.clearDataFailed"))
  }

  async function handleTakeScreenshot() {
    if (!activeBrowserUrl) {
      setBrowserNotice(studioT("studio.remaining.openLocalPageBeforeScreenshot"))
      return
    }
    if (!isActiveBrowserUrlLocal) {
      setBrowserNotice(studioT("studio.remaining.screenshotLimitedToLocalPreviewUrls"))
      return
    }
    if (isCapturingScreenshot) return
    setIsCapturingScreenshot(true)
    setBrowserNotice(studioT("studio.remaining.capturingScreenshot"))
    let screenshotReadyToSend = false
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/browser/screenshot"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: activeBrowserUrl,
          workspaceId: input.selectedWorkspaceId,
          width: SCREENSHOT_WIDTH,
          height: SCREENSHOT_HEIGHT,
        }),
      })
      if (!response.ok) {
        await readCodevalancheStudioBrowserJson(response)
        setBrowserNotice(formatCodevalancheStudioBrowserFailure("screenshot", { status: response.status }))
        return
      }
      const blob = await requireCodevalancheStudioBrowserScreenshotBlob(await response.blob())
      const file = new File([blob], "codevalanche-local-browser-screenshot.png", { type: SCREENSHOT_TYPE })
      screenshotReadyToSend = true
      const verdict = await input.onSubmitPreviewEvidencePrompt(
        [
          "Use this local browser screenshot as visual context.",
          `URL: ${activeBrowserUrl}`,
          "Viewport: full page at 1440 x 960",
        ].join("\n"),
        [file],
      )
      // The conversation reports its own refusal; the panel must not claim a
      // turn that never opened. The verdict is typed now (D3), so "refused"
      // is read by its one predicate, never by truthiness.
      const submitted = !isRefusedAgentChatPreviewEvidenceSubmission(verdict)
      // Lot C — C4: a refusal that carries its sentence (no permission profile) is repeated here.
      setBrowserNotice(submitted ? studioT("studio.remaining.screenshotSentToConversation") : readAgentChatPreviewEvidenceRefusalMessage(verdict))
    } catch {
      setBrowserNotice(formatCodevalancheStudioBrowserFailure(screenshotReadyToSend ? "screenshotSend" : "screenshot"))
    } finally {
      setIsCapturingScreenshot(false)
    }
  }

  async function handleCaptureViewport() {
    if (!captureEligibility.eligible || isCapturingScreenshot) {
      if (!captureEligibility.eligible) setBrowserNotice(studioT(captureEligibility.reasonKey))
      return
    }
    const size = resolveCodevalanchePreviewViewportSize(viewport.selection)
    setIsCapturingScreenshot(true)
    setBrowserNotice(studioT("studio.remaining.capturingViewport"))
    try {
      const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/browser/screenshot"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // Explicitly the visible viewport: the review claims to show exactly
          // the selected size, so a full-page image would be a false receipt.
          capture: "viewport",
          url: activeBrowserUrl,
          workspaceId: input.selectedWorkspaceId,
          width: size.width,
          height: size.height,
        }),
      })
      if (!response.ok) {
        await readCodevalancheStudioBrowserJson(response)
        setBrowserNotice(formatCodevalancheStudioBrowserFailure("viewport", { status: response.status }))
        return
      }
      const blob = await requireCodevalancheStudioBrowserScreenshotBlob(await response.blob())
      const evidence = buildCodevalanchePreviewCaptureEvidence({
        capturedAt: new Date().toISOString(),
        displayUrl: activeBrowserUrl,
        selection: viewport.selection,
        session: input.previewState.session,
      })
      // The launch must still be the one this image came from, both when the
      // capture started and now that it has finished.
      if (!evidence || !isCodevalanchePreviewCaptureCurrent(evidence, previewLaunchKey)) {
        setBrowserNotice(formatCodevalancheStudioBrowserFailure("viewport", { status: 409 }))
        return
      }
      setCapture((current) => {
        if (current) URL.revokeObjectURL(current.imageUrl)
        return {
          evidence,
          file: new File([blob], "codevalanche-preview-viewport.png", { type: "image/png" }),
          imageUrl: URL.createObjectURL(blob),
        }
      })
      setBrowserNotice(null)
    } catch {
      setBrowserNotice(formatCodevalancheStudioBrowserFailure("viewport"))
    } finally {
      setIsCapturingScreenshot(false)
    }
  }

  async function handleSendCapture() {
    if (!capture || isSendingCaptureRef.current) return
    if (!isCodevalanchePreviewCaptureCurrent(capture.evidence, previewLaunchKey)) {
      URL.revokeObjectURL(capture.imageUrl)
      setCapture(null)
      setBrowserNotice(studioT("studio.remaining.previewRestartedViewportDiscarded"))
      return
    }
    isSendingCaptureRef.current = true
    setIsSendingCapture(true)
    try {
      const verdict = await input.onSubmitPreviewEvidencePrompt(
        buildCodevalanchePreviewCapturePrompt(capture.evidence),
        [capture.file],
      )
      const submitted = !isRefusedAgentChatPreviewEvidenceSubmission(verdict)
      // Lot C — C4: a refusal that carries its sentence (no permission profile) says why here too.
      setBrowserNotice(readAgentChatPreviewEvidenceRefusalMessage(verdict))
      // A refused turn keeps the reviewed capture so it can be sent again.
      if (submitted === false) return
      URL.revokeObjectURL(capture.imageUrl)
      setCapture(null)
      setBrowserNotice(studioT("studio.remaining.previewCaptureSentToConversation"))
    } finally {
      isSendingCaptureRef.current = false
      setIsSendingCapture(false)
    }
  }

  // Cancel discards the local image only. Nothing was uploaded: the attachment
  // upload happens inside the submit path, which cancel never reaches.
  function handleCancelCapture() {
    if (!capture) return
    URL.revokeObjectURL(capture.imageUrl)
    setCapture(null)
  }

  function handleAskAgentToFixPreview() {
    const prompt = buildCodevalanchePreviewProblemPrompt({
      problems: previewProblems.activeProblems,
      // Audit UI-22: the name, not the internal id, as the parameter says.
      projectName: input.selectedWorkspaceName?.trim() || input.selectedWorkspaceId,
      session: problemsSession,
    })
    if (!prompt) return
    setProblemAskDraft(prompt)
  }

  async function handleSendPreviewProblemAsk() {
    // A ref, not the rendered flag: two clicks in one tick must still open one
    // turn.
    if (!problemAskDraft || isSendingProblemAskRef.current) return
    isSendingProblemAskRef.current = true
    setIsSendingProblemAsk(true)
    try {
      // The evidence is the text itself, so nothing is uploaded for this turn.
      const verdict = await input.onSubmitPreviewEvidencePrompt(problemAskDraft)
      const submitted = !isRefusedAgentChatPreviewEvidenceSubmission(verdict)
      // Lot C — C4: a refusal that carries its sentence (no permission profile) says why here too.
      setBrowserNotice(readAgentChatPreviewEvidenceRefusalMessage(verdict))
      // A refused turn keeps the problem and the reviewed payload for a retry.
      if (submitted === false) return
      setProblemAskDraft(null)
      setIsProblemsPanelOpen(false)
      setBrowserNotice(studioT("studio.remaining.previewProblemSentToConversation"))
    } finally {
      isSendingProblemAskRef.current = false
      setIsSendingProblemAsk(false)
    }
  }

  // Annotation wave 1: the `browser-annotate` shortcut, from the Studio
  // keyboard or from the page itself. One Browser panel answers it.
  const toggleAnnotateRef = useRef(handleToggleAnnotate)
  toggleAnnotateRef.current = handleToggleAnnotate
  useEffect(() => {
    const handleRequest = (event: Event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      toggleAnnotateRef.current()
    }
    window.addEventListener(CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT, handleRequest)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_BROWSER_ANNOTATE_EVENT, handleRequest)
  }, [])

  function handleToggleAnnotate() {
    // Leaving annotate mode always works; entering it needs a page on screen.
    if (input.inspectorState.mode !== "annotate" && !annotationEligibility.eligible) {
      setBrowserNotice(studioT(annotationEligibility.reasonKey))
      return
    }
    input.previewDispatch({ type: "inspector/toggleMode", mode: "annotate" })
    setBrowserNotice(null)
  }

  const isPreviewTabActive = activeTab?.kind === "preview"
  // A native tab is a child window: nothing the renderer paints can sit on
  // top of it (D68). Annotate mode draws nothing of its own in the panel:
  // the outlines and chip numbers are drawn inside the page by script, and
  // each pick becomes a chip in the chat composer.
  const nativeAnnotationTransport = activeTab && activeTab.kind === "web" && nativeAnnotationKey && userBrowserBridge?.evalScript
    ? {
      tabId: activeTab.id,
      url: activeTab.url,
      recheckScope: nativeDiagnosticsSession ? JSON.stringify([input.selectedWorkspaceId, tabsScope, nativeTabs?.owner,
        activeTab.id, activeTab.url, input.previewState.session?.launchId, input.previewState.session?.startedAt]) : undefined,
      evalScript: userBrowserBridge.evalScript,
      onUserBrowserEvent: userBrowserBridge.onUserBrowserEvent,
      overlayInstalls: nativeOverlayInstallsRef.current,
      capture: buildCodevalancheUserBrowserTabCapture(userBrowserBridge, input.selectedWorkspaceId, activeTab.id, nativeTabs?.owner),
    }
    : null
  const nativeNavigationIntents = useMemo(() => {
    const intents = new Map()
    for (const [tabId, navigation] of tabNavigationRef.current) {
      if (navigation.intent) intents.set(tabId, navigation.intent)
    }
    return intents
  }, [navigationIntentEpoch, tabsState.version])
  const activeNativeHistory = activeTab && activeTabIsPage && typeof userBrowserBridge?.traverseHistory === "function"
    ? nativeHistory.get(activeTab.id)
    : undefined
  const canGoBack = activeTabIsPage
    ? activeNativeHistory?.canGoBack === true
    : activeTab?.kind === "preview" && nav.previewHistory.index > 0
  const canGoForward = activeTabIsPage
    ? activeNativeHistory?.canGoForward === true
    : activeTab?.kind === "preview" && nav.previewHistory.index >= 0 && nav.previewHistory.index < nav.previewHistory.length - 1

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--cv-bg)]" aria-hidden={editingRecording || undefined}>
      <CodevalancheStudioBrowserTabStrip
        tabs={browserAgent.tabs}
        activeTabId={tabsState.activeTabId}
        activities={browserAgent.activities}
        waitingRunIds={browserAgent.waitingRunIds}
        onSelectTab={browserAgent.onSelectTab}
        onCloseTab={browserAgent.onCloseTab}
        onMoveTab={nav.handleMoveTab}
        canMoveTab={(tabId) => tabsState.tabs.some((tab) => tab.id === tabId)}
        onNewTab={nav.handleNewTab}
        onSecondSignIn={supportsSecondSession ? nav.handleSecondSignIn : undefined}
        onNewFigmaTab={figma.openFigmaTab}
        onOpenPreviewTab={runningPreviewUrl ? nav.handleOpenPreviewTabFromHome : undefined}
        trailing={input.headerControls}
      />
      <CodevalancheStudioBrowserToolbar
        activeBrowserUrl={activeBrowserUrl}
        committedBrowserUrl={committedBrowserUrl}
        canReload={Boolean(activeBrowserUrl && (activeTab?.kind === "preview" || userBrowserBridge))}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        isActiveBrowserUrlLocal={isActiveBrowserUrlLocal}
        displayedBrowserAddress={nav.displayedBrowserAddress}
        suggestions={nav.addressSuggestions}
        showSuggestions={nav.showAddressSuggestions}
        isCapturingScreenshot={isCapturingScreenshot}
        inspectorMode={input.inspectorState.mode}
        annotationBlockedReason={annotationBlockedReason}
        problemsBadge={previewProblems.badge}
        isProblemsPanelOpen={isProblemsPanelOpen}
        onToggleProblems={() => setIsProblemsPanelOpen((current) => !current)}
        onBack={nav.handleBrowserBack}
        onForward={nav.handleBrowserForward}
        onReload={nav.handleBrowserReload}
        onAddressChange={nav.handleAddressChange}
        onAddressFocusChange={nav.setIsAddressFocused}
        onNavigateAddress={nav.handleNavigateAddress}
        onChooseSuggestion={nav.handleChooseSuggestion}
        onTakeScreenshot={() => void handleTakeScreenshot()}
        annotationCheck={nativeAnnotationTransport && nativeDiagnosticsSession && input.conversationId
          && !nativeNavigationIntents.has(nativeAnnotationTransport.tabId) ? <PageAnnotationRecheck
            page={nativeAnnotationTransport} epoch={nativeLoadEpochs.get(nativeAnnotationTransport.tabId) ?? 0}
            className={CODEVALANCHE_BROWSER_NAV_BUTTON_CLASS} /> : null}
        onToggleAnnotate={handleToggleAnnotate}
        onCopyLink={() => void nav.handleCopyLink()}
        onOpenExternally={() => void nav.handleOpenExternally()}
        onNewTab={nav.handleNewTab}
        showFullUrl={browserSettings?.showFullUrl}
        onToggleFullUrl={() => void handleToggleFullUrl()}
        onShowHistory={() => toggleDataPanel("history")}
        onShowDownloads={() => toggleDataPanel("downloads")}
        onRecordApp={recordApp}
      />
      {input.recordingScope && recordingView !== "page" && <BrowserRecording key={input.recordingScope} scope={input.recordingScope}
        modelChoice={input.recordingModel} hidden={input.recordingHidden} onKeep={input.onKeepRecording}
        project={input.selectedWorkspaceName} onEditing={setEditingRecording} onClose={() => setRecordingView("page")} />}
      {activeTab?.kind === "preview" ? <CodevalancheStudioPublish workspaceId={input.selectedWorkspaceId} /> : null}
      {pendingConsents.map((request) => (
        <CodevalancheStudioBrowserConsentBanner
          key={request.id}
          request={request}
          isAnswering={isAnsweringConsent}
          onDecide={(decision, saveDirectory) => void nav.handleDecideConsent(request, decision, saveDirectory)}
        />
      ))}
      {dataPanelMode ? (
        <CodevalancheStudioBrowserDataPanel
          mode={dataPanelMode}
          history={serverHistory}
          sharedHistory={supportsSecondSession}
          downloads={serverDownloads}
          readFailed={dataReadFailed[dataPanelMode]}
          onRetry={readProjectData}
          onOpenUrl={(url) => {
            setDataPanelMode(null)
            nav.handleOpenUrlFromHome(url)
          }}
          onRemoveHistoryEntry={(entry) => void handleRemoveHistoryEntry(entry)}
          onClose={() => setDataPanelMode(null)}
        />
      ) : null}
      {isPreviewTabActive && activeBrowserUrl ? (
        <CodevalancheStudioBrowserViewportToolbar
          displayMode={viewport.displayMode}
          isCapturing={isCapturingScreenshot}
          canCapture={captureEligibility.eligible}
          captureBlockedReason={captureBlockedReason}
          scale={viewportScale}
          selection={viewport.selection}
          onSelectKind={(kind: CodevalanchePreviewViewportKind) =>
            setViewport((current) => ({
              ...current,
              selection: resolveCodevalanchePreviewViewportSelection(kind, current.selection.orientation),
            }))}
          onToggleOrientation={() =>
            setViewport((current) => ({
              ...current,
              selection: resolveCodevalanchePreviewViewportSelection(
                current.selection.kind,
                current.selection.orientation === "portrait" ? "landscape" : "portrait",
              ),
            }))}
          onSelectDisplayMode={(displayMode: CodevalanchePreviewDisplayMode) =>
            setViewport((current) => ({ ...current, displayMode }))}
          onCapture={() => void handleCaptureViewport()}
        />
      ) : null}
      {capture ? (
        <CodevalancheStudioBrowserCaptureReview
          evidence={capture.evidence}
          imageUrl={capture.imageUrl}
          isSending={isSendingCapture}
          onSend={() => void handleSendCapture()}
          onCancel={handleCancelCapture}
        />
      ) : null}
      {browserNotice ? (
        <div className="shrink-0 border-b border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
          {formatCodevalancheVisibleFailureSentence(browserNotice, browserNotice)}
        </div>
      ) : null}
      {nativeAnnotationTransport ? (
        <InspectorContainer
          key={`native-annotation:${nativeAnnotationTransport.tabId}`}
          state={input.inspectorState}
          dispatch={input.previewDispatch}
          previewIframeRef={nativeInspectorIframeRef}
          session={null}
          nativeTransport={nativeAnnotationTransport}
          onPreviewDiagnostic={nativeDiagnosticsSession ? previewProblems.onPreviewDiagnostic : undefined}
          annotationPreviewKey={nativeAnnotationKey}
          annotationWorkspaceId={input.selectedWorkspaceId}
          refreshKey={nativeLoadEpochs.get(nativeAnnotationTransport.tabId) ?? 0}
          previewInspectorEnabled={input.previewInspectorEnabled}
        />
      ) : null}
      {figma.bar}
      <CodevalancheStudioBrowserContent
        tabs={tabsState.tabs}
        activeTabId={tabsState.activeTabId}
        activities={browserAgent.activities}
        waitingRunIds={browserAgent.waitingRunIds}
        workspaceId={input.selectedWorkspaceId}
        workspaceRoot={input.selectedWorkspaceRoot}
        conversationId={input.conversationId}
        userBrowserBridge={userBrowserBridge}
        navigationIntents={nativeNavigationIntents}
        visibilityCoordinator={input.visibilityCoordinator}
        nativeTabs={nativeTabs}
        frameKeys={nav.frameKeys}
        previewSession={input.previewState.session}
        iframeRef={iframeRef}
        viewportSelection={viewport.selection}
        displayMode={viewport.displayMode}
        onViewportScaleChange={setViewportScale}
        effectiveBrowserSession={effectiveBrowserSession}
        previewStateRefreshKey={input.previewState.refreshKey}
        inspectorState={input.inspectorState}
        previewDispatch={input.previewDispatch}
        previewInspectorEnabled={input.previewInspectorEnabled}
        annotationPreviewKey={annotationPreviewKey}
        annotationWorkspaceId={input.selectedWorkspaceId}
        onFrameLoad={nav.handleFrameLoad}
        onNativeRefusal={handleNativeBrowserRefusal}
        onOpenUrlFromHome={nav.handleOpenUrlFromHome}
        onOpenDetectedUrl={tabsState.version === 0 && !nav.isAddressFocused && nav.activeAddressDraft === undefined
          ? (url) => nav.handleOpenUrlFromHome(url, { followSettings: false })
          : undefined}
        onOpenPreviewTabFromHome={nav.handleOpenPreviewTabFromHome}
        onOpenPreviewInPageTab={nav.handleOpenPreviewInPageTab}
        onCloseDrawer={() => setIsProblemsPanelOpen(false)}
        figmaStart={figma.start}
        drawer={isProblemsPanelOpen ? (
          <CodevalancheStudioBrowserProblemsPanel
            activeProblems={previewProblems.activeProblems} badge={previewProblems.badge} history={previewProblems.history}
            askDraft={problemAskDraft} isSendingAsk={isSendingProblemAsk}
            onAskAgentToFix={handleAskAgentToFixPreview}
            onSendAsk={() => void handleSendPreviewProblemAsk()}
            onCancelAsk={() => setProblemAskDraft(null)}
            onClose={() => setIsProblemsPanelOpen(false)}
          />
        ) : null}
      />
    </div>
  )
}
