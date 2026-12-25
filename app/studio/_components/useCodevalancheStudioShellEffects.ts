"use client"

import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { useRouter } from "next/navigation"
import { CODEVALANCHE_STUDIO_SIDE_CHAT_OPEN_REQUESTED_EVENT, takeCodevalancheStudioSideChatOpenRequest } from "./codevalancheStudioSideChatOpenRequest.ts"
import { CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_CONSUMED_EVENT } from "./codevalancheStudioComposerFirstRun"
import { getCodevalancheSessionSnapshot, subscribeToCodevalancheSession } from "@/lib/codevalanche/session/codevalancheSessionStore"
import { createTerminalConversationQueue } from "./terminalConversationQueue"
import {
  createCodevalancheStudioMessage,
  type CodevalancheStudioDisplayMessage,
} from "@/lib/localization/codevalancheStudioLocalization"
import { scheduleCancellableBrowserTimeout } from "@/lib/ui/browserTimer"
import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
import { useCodevalancheStudioUiStateOverride } from "@/app/studio/_components/containers/codevalancheStudioUiStateOverride"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import type { PendingWorkspaceNavigation } from "./codevalancheStudioShellActions"
import { buildStudioChatConversationKey } from "@/app/studio/_components/containers/studioConversationChatState"
import { useCodevalancheStudioWorkspaceSnapshotRestore } from "@/app/studio/_components/useCodevalancheStudioWorkspaceSnapshotRestore"
import type { useCodevalancheStudioSideChat } from "@/app/studio/_components/containers/useCodevalancheStudioSideChat"
import type { useCodevalancheStudioPanes } from "./useCodevalancheStudioPanes"
import { useCodevalancheStudioChangedFileCount } from "./useCodevalancheStudioChangedFileCount"
import { useCodevalancheStudioSideChatAttention } from "./useCodevalancheStudioSideChatAttention"
import {
  isNativeCodevalancheWindow,
  shouldPlaceCodevalancheIdentityInSidebar,
  shouldShowCodevalancheTitleBar,
} from "./codevalancheStudioDesktopLayout"
import type { CodevalancheStudioShellProps } from "./codevalancheStudioShellProps"
import {
  clearReadStudioConversationTransientState,
  type StudioConversationTransientState,
} from "./containers/studioConversationProjectionState"
import { seedCodevalancheStudioFirstRunComposerDraft } from "./codevalancheStudioFirstRunPromptSeed"
import { openCodevalancheStudioBrowserPageForAgent, subscribeCodevalancheStudioBrowserOpenRequests } from "./codevalancheStudioBrowserOpenRequest"
import { registerCodevalancheStudioCliSignInTerminalHost } from "./codevalancheStudioCliSignInTerminal"
import { resolveCodevalancheDesktopPtyBridge } from "@/lib/desktop/codevalancheDesktopPtyClient"
import { useCodevalancheEmbeddedBrowserAgent } from "./useCodevalancheEmbeddedBrowserAgent"
import type { useCodevalancheStudioConversationBrowserScope } from "./useCodevalancheStudioConversationBrowserScope"
import { codevalancheStudioBrowserAgentActivity } from "./codevalancheStudioBrowserAgentActivity.ts"
import { browserAgentOverlayStyle } from "./CodevalancheStudioBrowserAgentMark"
import { useCodevalancheEmbeddedBrowserRunLive } from "./useCodevalancheEmbeddedBrowserRunLive"
import { resolveCodevalancheRunningWorkConversationId, useCodevalancheRunningWorkConversationActivity } from "./useCodevalancheRunningWork"
import { CODEVALANCHE_STUDIO_PANEL_MOTION_DURATION_MS } from "./codevalancheStudioPanelMotion"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { useStudioConversationResourceOwner } from "./useStudioConversationResourceOwner"

import type { CodevalancheStudioSettingsDialogSection } from "./CodevalancheStudioSettingsDialog"
import {
  CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT,
  type CodevalancheStudioOpenSettingsDetail,
} from "@/app/studio/_components/codevalancheStudioNavigationEvents"
import { isCodevalancheDesktopSettingsSection, normalizeCodevalancheDesktopSettingsSectionRequest } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"

type Workspace = NonNullable<CodevalancheStudioShellProps["selected"]>["workspace"]
type PendingConversationNavigation = ReturnType<typeof useStudioConversationResourceOwner>["pendingConversationNavigation"]

/** Written by app/studio/error.tsx, which renders without the shell. */
const CODEVALANCHE_STUDIO_PENDING_SETTINGS_SECTION_KEY = "codevalanche-studio-pending-settings-section"

export function useCodevalancheStudioShellSettingsOpener(
  settingsReturnFocusRef: RefObject<HTMLElement | null>,
  setSettingsSection: (section: CodevalancheStudioSettingsDialogSection) => void,
  setIsSettingsOpen: (open: boolean) => void,
) {
  function openSettings(section: CodevalancheStudioSettingsDialogSection = "general") {
    settingsReturnFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    setSettingsSection(section)
    // This used to route to `/studio/settings` whenever no workspace was
    // selected. That page stopped rendering Settings when it became a dialog:
    // it is now a redirect back to `/studio` that DROPS the section, so the
    // branch could not open anything — the click navigated in a circle and the
    // user saw nothing happen. Settings is a dialog on every path now, bound to
    // `settingsWorkspace`, so there is one way in and it always works.
    setIsSettingsOpen(true)
  }

  // The `codevalanche-studio-open-settings` listener registers once. Without this
  // ref it would keep calling the FIRST render's openSettings, whose null
  // workspace snapshot routes every later request to the /studio/settings page
  // instead of the mounted dialog.
  const openSettingsRef = useRef(openSettings)
  useEffect(() => {
    openSettingsRef.current = openSettings
  })
  return { openSettings, openSettingsRef }
}

export function useCodevalancheStudioShellSettingsRequests(
  openSettingsRef: RefObject<(section?: CodevalancheStudioSettingsDialogSection) => void>,
  isSettingsOpen: boolean,
) {
  useEffect(() => {
    function handleOpenSettings(event: Event) {
      const detail = (event as CustomEvent<CodevalancheStudioOpenSettingsDetail>).detail
      const section = normalizeCodevalancheDesktopSettingsSectionRequest(detail?.section)
      openSettingsRef.current(isCodevalancheDesktopSettingsSection(section) ? section : "general")
    }
    window.addEventListener(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, handleOpenSettings as EventListener)
    // A request parked by the recovery screen, which renders without this shell.
    try {
      const pending = normalizeCodevalancheDesktopSettingsSectionRequest(
        window.sessionStorage.getItem(CODEVALANCHE_STUDIO_PENDING_SETTINGS_SECTION_KEY),
      )
      if (pending) {
        openSettingsRef.current(isCodevalancheDesktopSettingsSection(pending) ? pending : "general")
      }
    } catch (error) {
      // No storage, no parked request.
      void error
    }
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, handleOpenSettings as EventListener)
  }, [])

  // The parked request is cleared only once it has actually been answered.
  useEffect(() => {
    if (!isSettingsOpen) return
    try {
      window.sessionStorage.removeItem(CODEVALANCHE_STUDIO_PENDING_SETTINGS_SECTION_KEY)
    } catch (error) {
      void error
    }
  }, [isSettingsOpen])
}

export function useCodevalancheStudioShellDesktopMode() {
  const [showDesktopTitleBar, setShowDesktopTitleBar] = useState(() => {
    if (typeof window === "undefined") return false
    return shouldShowCodevalancheTitleBar(readCodevalancheDesktopModeFromGlobal())
  })
  const [isNativeWindow, setIsNativeWindow] = useState(() => {
    if (typeof window === "undefined") return false
    return isNativeCodevalancheWindow(readCodevalancheDesktopModeFromGlobal())
  })
  const [placeCodevalancheIdentityInSidebar, setPlaceCodevalancheIdentityInSidebar] = useState(() => {
    if (typeof window === "undefined") return false
    return shouldPlaceCodevalancheIdentityInSidebar(readCodevalancheDesktopModeFromGlobal())
  })
  useEffect(() => {
    const desktopMode = readCodevalancheDesktopModeFromGlobal()
    setShowDesktopTitleBar(shouldShowCodevalancheTitleBar(desktopMode))
    setIsNativeWindow(isNativeCodevalancheWindow(desktopMode))
    setPlaceCodevalancheIdentityInSidebar(shouldPlaceCodevalancheIdentityInSidebar(desktopMode))
  }, [])
  return { showDesktopTitleBar, isNativeWindow, placeCodevalancheIdentityInSidebar }
}

export function useCodevalancheStudioShellNavigationState(input: {
  subject: CodevalancheStudioShellProps["composerDraftStorageSubject"]
  selectedWorkspace: Workspace | null
  selectedConversationId: string
  conversationSummaries: CodevalancheWorkspaceConversationSummary[]
  conversationTransientStates: Record<string, StudioConversationTransientState>
  setConversationTransientStates: Dispatch<SetStateAction<Record<string, StudioConversationTransientState>>>
  pendingWorkspaceNavigation: PendingWorkspaceNavigation
  setPendingWorkspaceNavigation: Dispatch<SetStateAction<PendingWorkspaceNavigation>>
  pendingConversationNavigation: PendingConversationNavigation
  setPendingConversationNavigation: Dispatch<SetStateAction<PendingConversationNavigation>>
  routePending: boolean
  arrivalNotice: CodevalancheStudioShellProps["arrivalNotice"]
  setError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
}) {
  const shellUiStateOverride = useCodevalancheStudioUiStateOverride()
  const workspaceId = input.selectedWorkspace?.id
  const { arrivalNotice, setError } = input
  // Runs after the chat's own effect, which empties the message line when another project lands.
  useEffect(() => { if (arrivalNotice) setError(arrivalNotice) }, [arrivalNotice, setError, workspaceId])
  const nativeActivity = useCodevalancheRunningWorkConversationActivity(input.subject, workspaceId)
  const previewStates = shellUiStateOverride?.conversationRowStates
  const sidebarConversationTransientStates = useMemo(() =>
    Object.fromEntries(input.conversationSummaries.flatMap((conversation, index) => {
      const windowState = workspaceId
        ? input.conversationTransientStates[buildStudioChatConversationKey(workspaceId, conversation.id)]
        : undefined
      const state = previewStates?.[index] ?? windowState
      return state ? [[conversation.id, state] as const] : []
    })),
  [input.conversationSummaries, input.conversationTransientStates, previewStates, workspaceId])
  // Activity and the pane chrome show the motor's current state. The local
  // window mark contributes only unread completion, while previews supply their own rows.
  const visibleConversationTransientStates = useMemo(() =>
    Object.fromEntries(input.conversationSummaries.flatMap((conversation, index) => {
      const windowState = workspaceId
        ? input.conversationTransientStates[buildStudioChatConversationKey(workspaceId, conversation.id)]
        : undefined
      const state = previewStates?.[index] ?? nativeActivity.get(conversation.id)
        ?? (windowState === "completed" ? windowState : undefined)
      return state ? [[conversation.id, state] as const] : []
    })),
  [input.conversationSummaries, input.conversationTransientStates, nativeActivity, previewStates, workspaceId])
  const activePendingWorkspaceNavigation =
    input.selectedWorkspace &&
    input.pendingWorkspaceNavigation?.workspaceId !== input.selectedWorkspace.id
      ? input.pendingWorkspaceNavigation
      : null
  const activePendingConversationNavigation =
    input.selectedWorkspace &&
    !activePendingWorkspaceNavigation &&
    input.pendingConversationNavigation?.workspaceId === input.selectedWorkspace.id &&
    input.pendingConversationNavigation.conversationId !== input.selectedConversationId
      ? input.pendingConversationNavigation
      : null
  const effectiveSelectedConversationId = activePendingConversationNavigation?.conversationId || input.selectedConversationId

  useEffect(() => {
    if (!input.selectedWorkspace) return
    const conversationKey = buildStudioChatConversationKey(input.selectedWorkspace.id, input.selectedConversationId)
    input.setConversationTransientStates((current) =>
      clearReadStudioConversationTransientState(current, conversationKey),
    )
  }, [input.selectedConversationId, input.selectedWorkspace, input.setConversationTransientStates])

  useEffect(() => {
    if (!input.pendingConversationNavigation) return
    if (
      input.pendingConversationNavigation.workspaceId !== input.selectedWorkspace?.id ||
      input.pendingConversationNavigation.conversationId === input.selectedConversationId
    ) {
      input.setPendingConversationNavigation(null)
    }
  }, [input.pendingConversationNavigation, input.selectedConversationId, input.selectedWorkspace?.id, input.setPendingConversationNavigation])

  useEffect(() => {
    if (!input.pendingWorkspaceNavigation) return
    if (input.pendingWorkspaceNavigation.workspaceId === input.selectedWorkspace?.id) {
      input.setPendingWorkspaceNavigation(null)
    }
  }, [input.pendingWorkspaceNavigation, input.selectedWorkspace?.id, input.setPendingWorkspaceNavigation])

  useEffect(() => {
    if (!input.pendingConversationNavigation) return
    return scheduleCancellableBrowserTimeout(() => {
      input.setPendingConversationNavigation((current) =>
        current === input.pendingConversationNavigation ? null : current,
      )
    }, 15_000)
  }, [input.pendingConversationNavigation, input.setPendingConversationNavigation])

  useEffect(() => {
    if (!input.pendingWorkspaceNavigation || input.routePending) return
    return scheduleCancellableBrowserTimeout(() => {
      input.setPendingWorkspaceNavigation((current) =>
        current === input.pendingWorkspaceNavigation ? null : current,
      )
    }, 15_000)
  }, [input.pendingWorkspaceNavigation, input.routePending, input.setPendingWorkspaceNavigation])

  return {
    sidebarConversationTransientStates,
    visibleConversationTransientStates,
    activePendingWorkspaceNavigation,
    activePendingConversationNavigation,
    effectiveSelectedConversationId,
  }
}

export function useCodevalancheStudioTerminalConversationQueue(input: {
  composerDraftStorageSubject: CodevalancheStudioShellProps["composerDraftStorageSubject"]
  setError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
  router: ReturnType<typeof useRouter>
}) {
  const stageTerminalConversation = (message: { workspaceId: string; conversationId: string; text: string }, send: boolean): boolean => {
    const seeded = seedCodevalancheStudioFirstRunComposerDraft({
      subject: input.composerDraftStorageSubject,
      workspaceId: message.workspaceId,
      conversationId: message.conversationId,
      prompt: message.text,
      sendOnOpen: send,
    })
    if (!seeded.ok) {
      input.setError(createCodevalancheStudioMessage("studio.start.draftNotKept"))
      return false
    }
    if (send) {
      input.router.push(`/studio?workspaceId=${encodeURIComponent(message.workspaceId)}&conversationId=${encodeURIComponent(message.conversationId)}`)
    }
    return true
  }
  const terminalStageRef = useRef(stageTerminalConversation)
  terminalStageRef.current = stageTerminalConversation
  const terminalQueueRef = useRef<ReturnType<typeof createTerminalConversationQueue> | null>(null)
  if (!terminalQueueRef.current) {
    terminalQueueRef.current = createTerminalConversationQueue({
      stage: (message, send) => terminalStageRef.current(message, send),
      isPending: (message) => {
        try {
          const token = JSON.parse(window.sessionStorage.getItem("codevalanche-studio:submit-after-adopt") || "null")
          return token?.workspaceId === message.workspaceId && token?.conversationId === message.conversationId && token?.expiresAtMs > Date.now()
        } catch (error) {
          void error
          return false
        }
      },
      now: () => Date.now(),
      epoch: () => getCodevalancheSessionSnapshot().sessionGeneration,
      cancel: (message) => {
        try {
          const token = JSON.parse(window.sessionStorage.getItem("codevalanche-studio:submit-after-adopt") || "null")
          if (token?.workspaceId === message.workspaceId && token?.conversationId === message.conversationId) {
            window.sessionStorage.removeItem("codevalanche-studio:submit-after-adopt")
          }
        } catch (error) {
          void error
        }
      },
    })
  }
  useEffect(() => {
    const advance = () => terminalQueueRef.current?.tick()
    const unsubscribe = subscribeToCodevalancheSession(advance)
    window.addEventListener(CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_CONSUMED_EVENT, advance)
    return () => {
      unsubscribe()
      window.removeEventListener(CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_CONSUMED_EVENT, advance)
    }
  }, [])
  return terminalQueueRef
}

export function useCodevalancheStudioShellPaneEffects(input: {
  subject: CodevalancheStudioShellProps["composerDraftStorageSubject"]
  selectedWorkspace: Workspace | null
  selectedConversationId: string
  selectedServerConversationId: string | undefined
  sideChat: ReturnType<typeof useCodevalancheStudioSideChat>
  initialTab: CodevalancheStudioShellProps["initialTab"]
  initialTabRequested: CodevalancheStudioShellProps["initialTabRequested"]
  initialSelectedConversationId: string | undefined
  panes: ReturnType<typeof useCodevalancheStudioPanes>
  isConversationSidebarCollapsed: boolean
  isConversationSidebarPresent: boolean
  setIsConversationSidebarPresent: Dispatch<SetStateAction<boolean>>
  conversationTransientStates: Record<string, StudioConversationTransientState>
  setConversationTransientStates: Dispatch<SetStateAction<Record<string, StudioConversationTransientState>>>
  setIsSettingsOpen: Dispatch<SetStateAction<boolean>>
  setError: Dispatch<SetStateAction<CodevalancheStudioDisplayMessage | null>>
  browserTabsOf: ReturnType<typeof useCodevalancheStudioConversationBrowserScope>["browserTabsOf"]
  router: ReturnType<typeof useRouter>
  selectedConversation: CodevalancheWorkspaceConversationSummary | null
  selectedConversationTitle: string
  isEditingConversationTitle: boolean
  setConversationTitleDraft: Dispatch<SetStateAction<string>>
  setIsEditingConversationTitle: Dispatch<SetStateAction<boolean>>
  conversationTitleInputRef: RefObject<HTMLInputElement | null>
}) {
  useEffect(() => {
    if (!input.isConversationSidebarCollapsed) {
      input.setIsConversationSidebarPresent(true)
      return
    }
    if (!input.isConversationSidebarPresent) return
    const timeout = window.setTimeout(
      () => input.setIsConversationSidebarPresent(false),
      CODEVALANCHE_STUDIO_PANEL_MOTION_DURATION_MS,
    )
    return () => window.clearTimeout(timeout)
  }, [input.isConversationSidebarCollapsed, input.isConversationSidebarPresent, input.setIsConversationSidebarPresent])

  const filesPaneOpen = input.panes.openKinds.includes("files")
  useEffect(() => {
    if (!filesPaneOpen) return
    const reread = () => dispatchCodevalancheStudioWorkspaceFilesChanged()
    reread()
    window.addEventListener("focus", reread)
    return () => window.removeEventListener("focus", reread)
  }, [filesPaneOpen])

  const honourSideChatOpenRequestRef = useRef<() => void>(() => undefined)
  honourSideChatOpenRequestRef.current = () => {
    const request = takeCodevalancheStudioSideChatOpenRequest({
      workspaceId: input.selectedWorkspace?.id || null,
      conversationId: input.selectedConversationId,
    })
    if (!request) return
    input.sideChat.openConversation(request.sideChatConversationId)
    input.panes.open("chat")
  }
  useEffect(() => { honourSideChatOpenRequestRef.current() }, [input.selectedWorkspace?.id, input.selectedConversationId])
  useEffect(() => {
    const onRequest = () => honourSideChatOpenRequestRef.current()
    window.addEventListener(CODEVALANCHE_STUDIO_SIDE_CHAT_OPEN_REQUESTED_EVENT, onRequest)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_SIDE_CHAT_OPEN_REQUESTED_EVENT, onRequest)
  }, [])

  const sideChatAttention = useCodevalancheStudioSideChatAttention({
    workspaceId: input.selectedWorkspace?.id || null,
    tabs: input.sideChat.tabs,
    visibleTab: input.panes.openKinds.includes("chat") && (input.panes.layout.maximized ?? "chat") === "chat" ? input.sideChat.conversationId : null,
    states: input.conversationTransientStates,
    setStates: input.setConversationTransientStates,
  })
  const changedFileCount = useCodevalancheStudioChangedFileCount({
    workspaceId: input.selectedWorkspace?.id || null,
    refreshKey: Object.keys(input.conversationTransientStates).filter((key) => input.conversationTransientStates[key] === "running").sort().join("|"),
  })
  const refreshSnapshotFiles = () => {
    dispatchCodevalancheStudioWorkspaceFilesChanged()
    input.router.refresh()
  }
  const durabilitySnapshotRestore = useCodevalancheStudioWorkspaceSnapshotRestore({
    workspaceId: input.selectedWorkspace?.id || null,
    workspaceName: input.selectedWorkspace?.name,
    setError: input.setError,
    onRestored: refreshSnapshotFiles,
    onIncomplete: refreshSnapshotFiles,
  })

  useEffect(() => {
    if (!input.initialTabRequested) return
    if (input.initialTab === "code" || input.initialTab === "preview" || input.initialTab === "changes") {
      input.panes.open(input.initialTab === "code" ? "files" : input.initialTab === "preview" ? "browser" : "changes")
    }
  }, [input.initialTab, input.initialTabRequested, input.selectedWorkspace?.id, input.initialSelectedConversationId])

  useEffect(() => subscribeCodevalancheStudioBrowserOpenRequests((request) => {
    if (request.workspaceId && request.workspaceId !== input.selectedWorkspace?.id) return
    if (request.conversationId && request.conversationId !== input.selectedServerConversationId) return
    input.panes.open("browser")
  }))

  const cliSignInTerminalRoot = input.selectedWorkspace?.rootDir ?? null
  useEffect(() => {
    if (!cliSignInTerminalRoot || !resolveCodevalancheDesktopPtyBridge()) return undefined
    return registerCodevalancheStudioCliSignInTerminalHost(() => {
      input.setIsSettingsOpen(false)
      input.panes.open("terminal")
    })
  }, [cliSignInTerminalRoot])

  const embeddedBrowserRunLive = useCodevalancheEmbeddedBrowserRunLive({
    subject: input.subject,
    workspaceId: input.selectedWorkspace?.id ?? null,
    conversationTransientStates: input.conversationTransientStates,
  })
  useCodevalancheEmbeddedBrowserAgent({
    workspaceId: input.selectedWorkspace?.id ?? "",
    enabled: Boolean(input.selectedWorkspace?.id),
    runActive: embeddedBrowserRunLive,
    onOpenPage: (url, options) => openCodevalancheStudioBrowserPageForAgent({ url, workspaceId: input.selectedWorkspace?.id ?? null, ...options }),
    conversations: {
      of: resolveCodevalancheRunningWorkConversationId,
      onScreen: () => input.selectedServerConversationId || null,
      tabsOf: input.browserTabsOf,
    },
    overlayStyle: (runId) => browserAgentOverlayStyle(codevalancheStudioBrowserAgentActivity.actorForRun(runId)),
  })

  useEffect(() => {
    input.setConversationTitleDraft(input.selectedConversationTitle)
    input.setIsEditingConversationTitle(false)
  }, [input.selectedConversation?.id, input.selectedConversationTitle, input.setConversationTitleDraft, input.setIsEditingConversationTitle])

  useEffect(() => {
    if (!input.isEditingConversationTitle) return
    input.conversationTitleInputRef.current?.focus()
    input.conversationTitleInputRef.current?.select()
  }, [input.isEditingConversationTitle, input.conversationTitleInputRef])

  useEffect(() => {
    function handleOpenBrowserTab() {
      input.panes.open("browser")
    }
    window.addEventListener("codevalanche-studio-open-browser-tab", handleOpenBrowserTab)
    return () => window.removeEventListener("codevalanche-studio-open-browser-tab", handleOpenBrowserTab)
  }, [])

  return { sideChatAttention, changedFileCount, durabilitySnapshotRestore }
}
