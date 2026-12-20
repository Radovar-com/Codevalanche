import type { CodevalancheHarnessCommandUiTarget } from "@/lib/desktop/codevalancheDesktopHarnessCommandsClient"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"

/**
 * QSV-04. The Codex catalog names twenty UI-delivered commands. Nine had an action in the composer
 * before this work (model, permissions, effort, fast, diff, new-task, cwd, worktree, settings); these
 * eleven did not, and each one gets an explicit decision here instead of the one generic "unavailable
 * in this view":
 *
 * - `adapter`        a real, bounded adapter exists in this build, with its predicate and its handler;
 * - `pending`        an adapter is designed against an existing owner but is not built yet;
 * - `needs-decision` what the command should mean (source, point, authority) is not chosen, so nothing runs;
 * - `needs-feature`  the surface the command would open does not exist in the app.
 *
 * Only `adapter` counts as implemented. The other three say, in the user's language, what is missing.
 * Provenance stays honest: the NAME comes from the pinned Codex catalog, the EXECUTOR is Codevalanche,
 * and an adapter never sends a prompt, starts a run or talks to the native CLI.
 */
type CodevalancheStudioUiCommandStatus = "adapter" | "pending" | "needs-decision" | "needs-feature"

export type CodevalancheStudioUiCommandDecision = {
  /** The name a user types. */
  readonly command: `/${string}`
  readonly status: CodevalancheStudioUiCommandStatus
  /** What the command means here, for the next developer; never shown. */
  readonly meaning: string
  /** The existing owner of the effect (or the owner a missing one must be). */
  readonly owner: string
  /** The sentence shown while the command cannot run; null when an adapter or the generic sentence speaks. */
  readonly unavailableKey: CodevalancheStudioLocaleKey | null
}

export const CODEVALANCHE_STUDIO_UI_COMMAND_DECISIONS = {
  rename: {
    command: "/rename", status: "pending", unavailableKey: null,
    meaning: "Opens the existing rename dialog for the captured, saved conversation; the save is the explicit confirmation.",
    owner: "conversation options (rename dialog and mutateConversation)",
  },
  archive: {
    command: "/archive", status: "pending", unavailableKey: null,
    meaning: "Opens the existing archive confirmation for the captured conversation; archive never deletes.",
    owner: "conversation options (archive confirmation and mutateConversation)",
  },
  history: {
    command: "/resume", status: "pending", unavailableKey: null,
    meaning: "Opens the app's Search chats dialog (recent chats across projects). It resumes nothing by itself and claims no native Codex history.",
    owner: "conversation sidebar (search overlay)",
  },
  copy: {
    command: "/copy", status: "adapter", unavailableKey: null,
    meaning: "Copies the last finished assistant answer through the transcript's own Copy path.",
    owner: "transcript Copy (onCopyChatMessage in AgentChatContainer)",
  },
  plugins: {
    command: "/plugins", status: "adapter", unavailableKey: null,
    meaning: "Navigates to the existing Settings section for plugins. Installing, enabling and connecting stay explicit actions there.",
    owner: "Settings navigation (CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, section plugins)",
  },
  voice: {
    command: "/voice", status: "adapter", unavailableKey: null,
    meaning: "Navigates to the existing Voice settings. It starts no recorder, transcription or model.",
    owner: "Settings navigation (CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, section voice)",
  },
  fork: {
    command: "/fork", status: "needs-decision", unavailableKey: "studio.composer.uiCommandForkNeedsPoint",
    meaning: "A fork needs an explicit source and starting point; transcript fork, native session fork and Git worktree are different things and none may be chosen silently.",
    owner: "agentChatConversationActions (branch from a message already exists on each message)",
  },
  export: {
    command: "/export", status: "adapter", unavailableKey: null,
    meaning: "Downloads the captured, saved conversation as the same codevalanche.conversation.v1 file the conversation menu's Export makes; a draft has nothing to export.",
    owner: "conversation options Export (downloadConversationTransfer in CodevalancheConversationTransfer.tsx)",
  },
  usage: {
    command: "/usage", status: "needs-feature", unavailableKey: "studio.composer.uiCommandUsageMissing",
    meaning: "There is no per-connection usage or limits surface; limits are never inferred from a model name or another account.",
    owner: "none yet",
  },
  apps: {
    command: "/apps", status: "needs-feature", unavailableKey: "studio.composer.uiCommandAppsMissing",
    meaning: "There is no apps or integrations management surface. It is not an alias of plugins.",
    owner: "none yet",
  },
  logout: {
    command: "/logout", status: "needs-decision", unavailableKey: "studio.composer.uiCommandLogoutInSettings",
    meaning: "Signing out must name the exact selected Codex account. The app-wide Codevalanche sign-out is a different authority and is never called from here.",
    owner: "native Codex account authority (Settings, provider account Disconnect)",
  },
} as const satisfies Partial<Record<CodevalancheHarnessCommandUiTarget, CodevalancheStudioUiCommandDecision>>

type CodevalancheStudioDecidedUiCommandTarget = keyof typeof CODEVALANCHE_STUDIO_UI_COMMAND_DECISIONS

function isCodevalancheStudioDecidedUiCommandTarget(target: string): target is CodevalancheStudioDecidedUiCommandTarget {
  return Object.prototype.hasOwnProperty.call(CODEVALANCHE_STUDIO_UI_COMMAND_DECISIONS, target)
}

/**
 * The specific sentence for a command that has no adapter, or null when the command has one (its own
 * predicate speaks) or is not decided here. The caller falls back to the generic sentence for null.
 */
export function resolveCodevalancheStudioUiCommandLimit(target: string): string | null {
  if (!isCodevalancheStudioDecidedUiCommandTarget(target)) return null
  const decision: CodevalancheStudioUiCommandDecision = CODEVALANCHE_STUDIO_UI_COMMAND_DECISIONS[target]
  return decision.status !== "adapter" && decision.unavailableKey ? studioT(decision.unavailableKey) : null
}
