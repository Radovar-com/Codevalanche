import type { CodevalancheStudioTabContextRequest } from "./codevalancheStudioTabContextMenu.ts"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheDesktopSettingsSection } from "./codevalancheDesktopSettingsPanelModel"

export type CodevalancheStudioConversationSidebarProps = {
  tabContextRequest?: CodevalancheStudioTabContextRequest | null
  homeDirectory?: string
  coordinatorDisplayModel?: { workspaceId: string; providerId: string | null; label: string } | null
  composerDraftStorageSubject: StudioComposerDraftStorageSubject
  showCodevalancheIdentity?: boolean
  workspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspace: CodevalancheWorkspaceSummary
  conversations: CodevalancheWorkspaceConversationSummary[]
  selectedConversationId: string
  projectWorkerConversationId?: string | null
  onOpenProjectTask?: (target: { workspaceId: string; coordinatorConversationId: string; conversation: CodevalancheWorkspaceConversationSummary; requestEventRef?: string }) => boolean
  settledConversationId?: string
  /**
   * The conversation the route opened is ARCHIVED (D38). Clicking an archived
   * row navigates, and a navigation can remount this component, which would
   * reset `isArchivedOpen` and read on screen as "the list closed instead of
   * opening the row". With this the Archived list is open whenever the thread
   * on screen is one of its rows, remount or not.
   */
  selectedConversationArchived?: boolean
  pendingWorkspaceId?: string | null
  pendingConversationId?: string | null
  conversationTransientStates?: Readonly<Record<string, "running" | "completed" | "awaiting_approval">>
  projectId?: string | null
  onOpenSettingsSection?: (section: CodevalancheDesktopSettingsSection) => void
  onNewProject?: () => void
  onNavigateConversation?: (conversation: CodevalancheWorkspaceConversationSummary) => void
  /**
   * The shell's client-side switch for a conversation of the SELECTED project;
   * true means it opened the conversation (and wrote the URL) without a server
   * navigation. Rows of other projects never get it: those switches change
   * the whole workspace payload and keep the server round trip.
   */
  onOpenConversation?: (conversation: CodevalancheWorkspaceConversationSummary) => boolean
  onNavigateWorkspace?: (navigation: {
    workspaceId: string
    workspaceName: string
    conversationId: string
    conversationTitle: string
  }) => void
  setError?: (message: string | null) => void
  /** New bar: the persistent 52/176 px rail beside this list (Studio navigation handoff, 21 Nov 2026). */
  navigationRail?: { contextHidden: boolean }
}

export type CodevalancheStudioOverlay =
  | { kind: "none" }
  | { kind: "search"; workspaceId?: string; tasks?: boolean }
  | { kind: "automations" }

export type CodevalancheStudioSimpleOverlay = Exclude<CodevalancheStudioOverlay["kind"], "none">
