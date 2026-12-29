import type { CodevalancheStudioMessage } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { z } from "zod"
import type { studioPanelsReply } from "@/lib/generated/contracts/workspace-routes/review-panel-replies.ts"
import type { CodevalancheWorkspaceIntakeReport } from "@/lib/codevalanche/workspace/workspaceIntake.ts"
import type {
  CodevalancheWorkspaceActivityLedgerReport,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceCompareResult,
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspacePreviewSession,
  CodevalancheWorkspaceStudioModelPreference,
  CodevalancheWorkspaceTreeEntry,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheStudioWorkbenchTab } from "./CodevalancheStudioWorkbenchChrome"
import type { CodevalancheStudioStartProvenance } from "./start/codevalancheStudioStartProvenance"
import type { CodevalancheStudioMissingIdentity } from "../codevalancheStudioRouteResolution"
import type { StudioComposerDraftStorageSubject } from "./containers/studioComposerDraftStorage.ts"
import type { ReactNode } from "react"
import type { CodevalancheStudioSettingsDialogProps } from "./CodevalancheStudioSettingsDialog"

export type CodevalancheStudioShellProps = {
  homeDirectory?: string
  /** Browser entry supplies its capability-filtered Settings surface. */
  renderSettingsDialog?: (props: CodevalancheStudioSettingsDialogProps) => ReactNode
  /** Browser viewport omits native installation/recovery surfaces. */
  browserRemote?: boolean
  /** Refreshes deferred browser panels without remounting the Studio. */
  panelsRevision?: number
  /** PC identity separates identical workspace ids on different browser targets. */
  panelsScope?: string
  composerDraftStorageSubject: StudioComposerDraftStorageSubject
  workspaces: CodevalancheWorkspaceSummary[]
  selected: {
    workspace: CodevalancheWorkspaceManifest
    conversationSummaries: CodevalancheWorkspaceConversationSummary[]
    selectedConversationId: string
    /**
     * The route opened an ARCHIVED conversation, by name. It is readable — the
     * transcript, the files, the run history are all still there — but not
     * writable: a new prompt would revive a thread the user filed away without
     * saying so. Restoring it from the sidebar's Archived list is the way back.
     */
    selectedConversationArchived: boolean
    tree: CodevalancheWorkspaceTreeEntry[]
    treeTruncated?: boolean
    selectedPath: string | null
    /**
     * True when the URL asked for this file. False means `selectedPath` is
     * only the tree's default pick, so the Files panel stays on its empty
     * state until the user chooses a file.
     */
    selectedPathRequested: boolean
    selectedFileContent: string | null
    /** The conversation whose agent copy these files are from; null or absent for the project folder. */
    agentCopy?: string | null
    selectedFileUnsupported: { kind: "binary" | "not_utf8" | "too_large"; sizeBytes: number } | null
    /** Null until the panels resource (see `panelsRequestUrl`) answers. */
    previewSession: CodevalancheWorkspacePreviewSession | null
    conversationReport: CodevalancheWorkspaceConversationReport
    agentLoopHistory: CodevalancheWorkspaceAgentLoopRun[]
    latestReviewCompare: CodevalancheWorkspaceCompareResult | null
    latestWorkspaceSnapshotId: string | null
    /** The run the workspace-scoped latest review belongs to, when resolvable. */
    latestReviewRunId: string | null
    workspaceDurability: CodevalancheStudioWorkspacePanels["workspaceDurability"]
    intakeReport: CodevalancheWorkspaceIntakeReport | null
    /** Live or archived: a project that ever opened a conversation no longer shows its brief. */
    projectHasConversations?: boolean
    filesRequestUrl?: string
    /**
     * Preview, Activity, snapshots and durability: the panels that are not on
     * the path to a readable conversation, fetched once the conversation is on
     * screen instead of blocking the server render (Lot 3, step 2).
     */
    panelsRequestUrl?: string
    /**
     * What this project was started from, projected from the canonical
     * ProjectIntake. Present only on a started project's first conversation.
     */
    startProvenance: CodevalancheStudioStartProvenance | null
    activityLedgerReport: CodevalancheWorkspaceActivityLedgerReport | null
    activityLedgerUnread?: CodevalancheStudioActivityLedgerUnread | null
    activityLedgerEnabled: boolean
    previewInspectorEnabled: boolean
    studioModelPreference: CodevalancheWorkspaceStudioModelPreference | null
  } | null
  missingIdentity: CodevalancheStudioMissingIdentity | null
  initialTab: CodevalancheStudioWorkbenchTab
  initialTabRequested: boolean
  initialProjectScopedDraft?: boolean
  projectContext?: { projectId: string; specId: string | null } | null
  /**
   * Another project's props are being read while this shell stays mounted.
   * The shell covers its old conversation and panes (owner, 8 Nov 2026: the
   * previous mission and its Overview stayed on screen during a switch) and
   * keeps the sidebar and tabs usable instead of freezing the whole window.
   */
  routePending?: boolean
  /** Said once, in the message line of the page the window came to by itself; the next action clears it. */
  arrivalNotice?: CodevalancheStudioMessage | null
}

/** The report of recent activity is there and cannot be read whole: the counts it still gives. */
export type CodevalancheStudioActivityLedgerUnread = { blockedCount: number; warningCount: number }

export type CodevalancheStudioWorkspacePanels = {
  previewSession: CodevalancheWorkspacePreviewSession | null
  latestWorkspaceSnapshotId: string | null
  workspaceDurability: z.infer<typeof studioPanelsReply>["panels"]["workspaceDurability"] | null
  activityLedgerReport: CodevalancheWorkspaceActivityLedgerReport | null
  activityLedgerUnread?: CodevalancheStudioActivityLedgerUnread | null
}

type CodevalancheStudioWorkspaceFiles = {
  latestReviewCompare: CodevalancheWorkspaceCompareResult | null
  latestReviewRunId: string | null
  tree: CodevalancheWorkspaceTreeEntry[]
  treeTruncated?: boolean
  selectedPath: string | null
  selectedFileContent: string | null
  agentCopy?: string | null
  selectedFileUnsupported: { kind: "binary" | "not_utf8" | "too_large"; sizeBytes: number } | null
  intakeReport: CodevalancheWorkspaceIntakeReport | null
}

export type CodevalancheStudioResolvedWorkspaceFiles = {
    identity: string
    requestUrl: string
    details: CodevalancheStudioWorkspaceFiles | null
  } | null

export type CodevalancheStudioResolvedWorkspacePanels = {
    identity: string
    resourceKey?: string
    unavailable?: boolean
    panels: CodevalancheStudioWorkspacePanels | null
  } | null

export type CodevalancheStudioDesktopMenuWindowBridge = {
      codevalancheDesktop?: import("../../../lib/generated/contracts/desktop-host/index.ts").DesktopMenuBridge
    }
