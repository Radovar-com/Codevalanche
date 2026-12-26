export const DEFAULT_WORKSPACE_CONVERSATION_ID = "default"
export const DRAFT_WORKSPACE_CONVERSATION_ID = "draft-new"
export function isDraftWorkspaceConversationId(conversationId?: string | null) {
  return conversationId?.trim() === DRAFT_WORKSPACE_CONVERSATION_ID
}

/**
 * #105: a `desktop-run-*` message is written by the server alone -- a run's own
 * prompt and answer (`desktop-run-<role>:<runId>`) and every steered message
 * (`desktop-run-steer:<runId>:<id>`, recorded before the steer answers). The
 * generic messages route refuses these ids, and the Studio's outbox never holds
 * them: storage keeps the later copy of an id, so a client copy would replace
 * the server's own row.
 */
export const CODEVALANCHE_RUNTIME_OWNED_MESSAGE_ID_PREFIX = "desktop-run-"
export function isCodevalancheRuntimeOwnedConversationMessageId(messageId: string) {
  return messageId.startsWith(CODEVALANCHE_RUNTIME_OWNED_MESSAGE_ID_PREFIX)
}

import type {
  CodevalancheWorkspaceConversationArchiveRecord,
} from "./workspaceConversationArchiveRecord.ts"
import type {
  CodevalancheProjectlessTaskBinding,
} from "./workspaceProjectlessTaskBinding.ts"
import type { CodevalancheModelPreference } from "../../ai/codevalancheModelPreference.ts"
import type { CodevalancheWorkspaceConversationAutomationProvenance } from "./schemas/workspaceConversationAutomationSchema.ts"

/** The title every conversation is born with when nobody named it. */
export const WORKSPACE_CONVERSATION_DEFAULT_TITLE = "New conversation"

/**
 * WHERE A CONVERSATION'S TITLE CAME FROM (owner, 14 Oct 2026: short real
 * titles like Claude desktop and Codex give, and a title renamed by hand is
 * NEVER replaced).
 *
 *   default   - the placeholder it was born with ("New conversation");
 *   prompt    - derived from the first prompt (a cut of its first line);
 *   generated - written by the harness that ran the first turn;
 *   user      - typed by a person or chosen explicitly by a caller.
 *
 * Only `default` and `prompt` may be replaced, by the prompt and by the
 * harness; `generated` is written at most once; `user` is never touched.
 */
export const WORKSPACE_CONVERSATION_TITLE_SOURCES = ["default", "prompt", "generated", "user"] as const
export type CodevalancheWorkspaceConversationTitleSource = typeof WORKSPACE_CONVERSATION_TITLE_SOURCES[number]

/** A row written before `titleSource` existed: only the untouched placeholder is provably not somebody's choice. */
export function resolveLegacyWorkspaceConversationTitleSource(title: string): CodevalancheWorkspaceConversationTitleSource {
  return title === WORKSPACE_CONVERSATION_DEFAULT_TITLE ? "default" : "user"
}

/** May a harness-generated title replace this one? */
export function isWorkspaceConversationTitleReplaceableByHarness(source: CodevalancheWorkspaceConversationTitleSource): boolean {
  return source === "default" || source === "prompt"
}

export type {
  CodevalancheWorkspaceConversationAutomationOwnershipKind,
  CodevalancheWorkspaceConversationAutomationProvenance,
} from "./schemas/workspaceConversationAutomationSchema.ts"

export type CodevalancheWorkspaceConversationSummary = {
  id: string
  workspaceId: string
  title: string
  /**
   * Where `title` came from. Rows written before the field existed read as
   * `default` when they still carry the placeholder and as `user` otherwise:
   * an old title cannot be proven not to have been typed by hand, so it is
   * never replaced.
   */
  titleSource: CodevalancheWorkspaceConversationTitleSource
  pinned: boolean
  archived: boolean
  createdAt: string
  updatedAt: string
  lastRunId: string | null
  lastActivityId: string | null
  lastActivityOrder: string | null
  /** The last run's answer was a failure: the sidebar shows the conversation in red. */
  lastRunFailed?: boolean
  readAt: string | null
  // Model identity inherited by this conversation (today: stamped at fork
  // time from the source conversation's last run). Null means "no recorded
  // preference": the client falls back to the workspace preference, then the
  // model default. Values mirror CodevalancheWorkspaceAgentReasoningEffort.
  modelId: string | null
  modelPreference?: CodevalancheModelPreference | null
  /** Owner-created coordinator conversation; admission stamps its real run before run.started. */
  coordinatorIntent?: { admittedRunId: string | null }
  reasoningEffort: string | null
  /**
   * The harness-native permission mode this conversation last chose, stored
   * beside the model choice. Null means "no recorded choice": the client falls
   * back to the workspace, then the app-wide last used mode, then the
   * harness default.
   */
  permissionMode: string | null
  /** Null for ordinary user conversations and rows written before provenance existed. */
  automationProvenance: CodevalancheWorkspaceConversationAutomationProvenance | null
  /** Server-created voice child. Null on ordinary and legacy conversations. */
  internalVoiceParentConversationId?: string | null
  /**
   * Created by the Side chat pane. Set only at creation and only on those rows
   * (absent everywhere else), so every window - not only the browser that
   * remembers its side chats - can leave an unused one out of the lists.
   */
  sideChat?: boolean
  /**
   * A short recap of the agent's last reply, shown under the title in the
   * task lists while "Metadata" is on (Maintainer, 8 Nov 2026). Absent until the
   * agent replies; built from the reply text, with no model call.
   */
  lastReplyRecap?: string
  /**
   * Why and when this was archived, and which project it came from.
   *
   * Null while the conversation is live, and null for rows archived before this
   * record existed — an absence the App Archive reports honestly rather than
   * filling in. Cleared on unarchive, because a live conversation has no archive
   * provenance and a stale one would resurface as a lie the next time it was
   * archived by hand.
   *
   * NOT derivable from `updatedAt`: every mutation stamps that field, including
   * the `readAt` write that happens when somebody merely opens a conversation.
   */
  archiveRecord: CodevalancheWorkspaceConversationArchiveRecord | null
  /** Archived together with its project: the `archivedAt` of that archive. "Bring back" returns these chats. */
  archivedWithProject?: string
  /**
   * The app-managed isolated workspace this projectless task was given.
   *
   * Null for every conversation that belongs to one of the user's own projects.
   * Written once, at creation, and never re-derived: the workspace id here is
   * what makes "where does this task's work live" answerable after the task has
   * been renamed, which a name-derived answer could not survive.
   */
  projectlessTaskBinding: CodevalancheProjectlessTaskBinding | null
  /** Soft delete: set once, the conversation leaves every list (archived ones
   * included) while the ledger entry and all files stay on disk. */
  deletedAt: string | null
  forkedFromConversationId: string | null
  forkedFromRunId: string | null
  forkedFromMessageId: string | null
  forkedAt: string | null
}

export function isWorkspaceConversationUnread(
  conversation: Pick<CodevalancheWorkspaceConversationSummary, "lastActivityId" | "readAt">,
  readAt: string | null = conversation.readAt,
) {
  return Boolean(conversation.lastActivityId && readAt === null)
}

/**
 * Is the conversation's last activity a REPLY (a terminal message or run),
 * rather than the start of a turn? The app-wide unread report names only
 * these, so the renderer can tell "the report dropped it" from "the report
 * never names it".
 */
export function isWorkspaceConversationReplyActivity(
  conversation: Pick<CodevalancheWorkspaceConversationSummary, "lastActivityOrder" | "lastRunId">,
) {
  return conversation.lastActivityOrder ? conversation.lastActivityOrder.split("|")[1] === "1" : Boolean(conversation.lastRunId)
}
