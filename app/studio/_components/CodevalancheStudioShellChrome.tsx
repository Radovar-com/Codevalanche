"use client"

import dynamic from "next/dynamic"
import type { ComponentProps } from "react"
import type { CodevalancheStudioDesktopMenuAction } from "./CodevalancheStudioDesktopTitleBar"
import { CodevalancheStudioPanelBoundary } from "./CodevalancheStudioPanelBoundary"
import { CodevalancheStudioNewProjectHost } from "./CodevalancheStudioNewProjectHost"
import { CodevalancheStudioProjectTabBar } from "./CodevalancheStudioProjectTabBar"
import { getCodevalancheStudioPanelPresence } from "./codevalancheStudioPanelMotion"
import type { CodevalancheStudioShellProps } from "./codevalancheStudioShellProps"

const CodevalancheStudioDesktopTitleBar = dynamic(
  () => import("./CodevalancheStudioDesktopTitleBar").then((module) => module.CodevalancheStudioDesktopTitleBar),
  { ssr: false },
)

type TabBarProps = ComponentProps<typeof CodevalancheStudioProjectTabBar>
type NewProjectProps = ComponentProps<typeof CodevalancheStudioNewProjectHost>

export function buildCodevalancheStudioShellChrome({
  showDesktopTitleBar, newBarEnabled, boardOpen,
  isConversationSidebarCollapsed, isConversationSidebarPresent, isNativeWindow,
  pendingWorkspace, selectedWorkspaceId, selectedConversationId, taskTabConversationTitle,
  workspaces, composerDraftStorageSubject, setPendingWorkspaceNavigation, router,
  handleCodevalancheDesktopMenuAction, toggleConversationSidebar,
}: {
  showDesktopTitleBar: boolean
  newBarEnabled: boolean
  boardOpen: boolean
  isConversationSidebarCollapsed: boolean
  isConversationSidebarPresent: boolean
  isNativeWindow: boolean
  pendingWorkspace: TabBarProps["pendingWorkspace"]
  selectedWorkspaceId: TabBarProps["selectedWorkspaceId"]
  selectedConversationId: string
  taskTabConversationTitle: string
  workspaces: CodevalancheStudioShellProps["workspaces"]
  composerDraftStorageSubject: CodevalancheStudioShellProps["composerDraftStorageSubject"]
  setPendingWorkspaceNavigation: TabBarProps["onNavigateWorkspace"]
  router: NewProjectProps["router"]
  handleCodevalancheDesktopMenuAction: (action: CodevalancheStudioDesktopMenuAction) => void
  toggleConversationSidebar: () => void
}) {
  const navigationRail = newBarEnabled && selectedWorkspaceId !== null
    ? { contextHidden: boardOpen || isConversationSidebarCollapsed } : undefined
  const canToggleConversationSidebar = !navigationRail || !boardOpen
  const tabsSidebarToggle = canToggleConversationSidebar ? toggleConversationSidebar : undefined
  const desktopTitleBar = showDesktopTitleBar && !newBarEnabled ? (
    <CodevalancheStudioDesktopTitleBar
      isConversationSidebarCollapsed={isConversationSidebarCollapsed}
      isNativeWindow={isNativeWindow}
      onAction={handleCodevalancheDesktopMenuAction}
      onToggleSidebar={toggleConversationSidebar}
    />
  ) : null

  const projectTabBar = <CodevalancheStudioProjectTabBar
    workspaces={workspaces}
    selectedWorkspaceId={selectedWorkspaceId}
    identityKey={JSON.stringify([composerDraftStorageSubject.tenantId, composerDraftStorageSubject.userId])}
    selectedConversationId={selectedConversationId}
    selectedConversationTitle={taskTabConversationTitle}
    onNavigateWorkspace={setPendingWorkspaceNavigation}
    pendingWorkspace={pendingWorkspace}
    sidebarCollapsed={isConversationSidebarCollapsed}
    hasNavigationRail={!!navigationRail}
    onToggleSidebar={tabsSidebarToggle}
    desktopActions={<CodevalancheStudioPanelBoundary name="desktop-actions" resetKey={selectedWorkspaceId}><CodevalancheStudioDesktopTitleBar
      placement="tabs"
      isConversationSidebarCollapsed={isConversationSidebarCollapsed}
      isNativeWindow={isNativeWindow}
      onAction={handleCodevalancheDesktopMenuAction}
      onToggleSidebar={tabsSidebarToggle}
    /></CodevalancheStudioPanelBoundary>}
  />
  // Keep the one New Project window at the Shell root for all entry points.
  const newProjectHost = <CodevalancheStudioNewProjectHost
    subject={composerDraftStorageSubject}
    onNavigateWorkspace={setPendingWorkspaceNavigation}
    router={router}
  />
  const sidebarPresence = getCodevalancheStudioPanelPresence(
    "sidebar", !isConversationSidebarCollapsed, isConversationSidebarPresent,
  )

  return {
    desktopTitleBar, sidebarPresence, navigationRail, canToggleConversationSidebar,
    projectTabBar: <CodevalancheStudioPanelBoundary name="project-tabs" resetKey={selectedWorkspaceId}>{projectTabBar}</CodevalancheStudioPanelBoundary>,
    newProjectHost: <CodevalancheStudioPanelBoundary name="new-project" resetKey={selectedWorkspaceId}>{newProjectHost}</CodevalancheStudioPanelBoundary>,
  }
}
