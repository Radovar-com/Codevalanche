import { mutateConversationSearchVisibility } from "./workspaceConversationSearchIndex.ts"
import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import type { ZodType } from "zod"
import { throwIfAborted } from "../../ai/abort.ts"
import type { SessionContext } from "../session/sessionTypes.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import {
  buildWorkspaceConversationActivityMutationLockKey,
  deriveWorkspaceConversationActivityOrder,
  deriveWorkspaceConversationMessageActivityId,
  deriveWorkspaceConversationRunActivityId,
  isNewWorkspaceConversationActivity,
} from "./workspaceConversationActivity.ts"
import {
  DEFAULT_WORKSPACE_CONVERSATION_ID,
  WORKSPACE_CONVERSATION_DEFAULT_TITLE,
  WORKSPACE_CONVERSATION_TITLE_SOURCES,
  isWorkspaceConversationTitleReplaceableByHarness,
  resolveLegacyWorkspaceConversationTitleSource,
  type CodevalancheWorkspaceConversationAutomationOwnershipKind,
  type CodevalancheWorkspaceConversationAutomationProvenance,
  type CodevalancheWorkspaceConversationSummary,
  type CodevalancheWorkspaceConversationTitleSource,
} from "./workspaceConversationTypes.ts"
import {
  buildWorkspaceConversationArchiveRecord,
  type CodevalancheWorkspaceConversationArchiveReason,
} from "./workspaceConversationArchiveRecord.ts"
import { buildCodevalancheProjectlessTaskBinding } from "./workspaceProjectlessTaskBinding.ts"
import { isCodevalancheReservedWorkspace } from "./workspaceReservedRole.ts"
import { CodevalancheWorkspaceReservedRoleError } from "./workspaceReservedRoleError.ts"
import {
  sortWorkspaceConversations,
} from "./workspaceConversationPresentation.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import {
  CodevalancheWorkspaceAgentReasoningEffortSchema,
  type CodevalancheWorkspaceAgentReasoningEffort,
} from "./workspaceAgentLoopRequest.ts"
import { buildWorkspaceConversationTitleFromPrompt } from "./workspaceConversationTitle.ts"
import type { CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"
import { isCodevalancheWorkspaceRemovedFromRegistry } from "./workspaceRegistryRemoval.ts"
import { readWorkspaceArchiveDeletionRecords, assertWorkspaceConversationNotPermanentlyDeleted } from "./workspaceArchiveDeletionRecords.ts"
import { memoizeCodevalancheWorkspaceRead } from "./workspaceRequestReadMemo.ts"
import { CodevalancheModelPreferenceSchema, type CodevalancheModelPreference } from "../../ai/codevalancheModelPreference.ts"
import { patchWorkspaceConversationModelPreference, readSavedWorkspaceConversationForkPreference } from "./workspaceConversationModelPreferences.ts"
import { CodevalancheWorkspaceArchivedConversationProvenanceSchema } from "./schemas/workspaceConversationArchiveSchema.ts"
import { CodevalancheWorkspaceConversationAutomationProvenanceSchema } from "./schemas/workspaceConversationAutomationSchema.ts"

export {
  DEFAULT_WORKSPACE_CONVERSATION_ID,
  type CodevalancheWorkspaceConversationSummary,
} from "./workspaceConversationTypes.ts"
export { buildWorkspaceConversationTitleFromPrompt } from "./workspaceConversationTitle.ts"

/**
 * The projectless-task binding's type module stays zod-free so client
 * components can import it.
 *
 * `managed` is a literal `true` rather than a boolean. A binding that does not
 * claim to be app-managed is a binding to one of the user's real projects, and
 * accepting it here would let a malformed ledger nominate somebody's repository
 * as disposable task storage.
 */
const CodevalancheProjectlessTaskBindingSchema = z.object({
  conversationId: z.string().min(1).max(96),
  workspaceId: z.string().min(1).max(128),
  workspaceRootDir: z.string().max(4_096).prefault(""),
  managed: z.literal(true),
})

export const CodevalancheWorkspaceConversationSummarySchema = z.object({
  id: z.string().min(1).max(96),
  workspaceId: z.string().min(1),
  title: z.string().min(1).max(120),
  // Optional on disk, always present once read: a row written before the
  // field existed is given the source its title can prove (the transform).
  titleSource: z.enum(WORKSPACE_CONVERSATION_TITLE_SOURCES).optional(),
  pinned: z.boolean().prefault(false),
  archived: z.boolean().prefault(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lastRunId: z.string().min(1).nullable().prefault(null),
  lastActivityId: z.string().min(1).max(96).nullable().prefault(null),
  lastActivityOrder: z.string().min(1).max(160).nullable().prefault(null),
  /** Whether the last run's answer was a failure (check of 1.1.56: the sidebar shows it in red, not under Done). */
  lastRunFailed: z.boolean().prefault(false),
  readAt: z.string().datetime().nullable().prefault(null),
  modelId: z.string().min(1).nullable().prefault(null),
  modelPreference: CodevalancheModelPreferenceSchema.nullable().optional(),
  coordinatorIntent: z.object({ admittedRunId: z.string().min(1).nullable() }).strict().optional(),
  reasoningEffort: CodevalancheWorkspaceAgentReasoningEffortSchema.nullable().prefault(null),
  /**
   * The harness-native permission mode this conversation last chose for
   * itself, kept next to the model choice and read back the same way. Null on
   * every row written before the field existed, which resolves to the
   * workspace/app last used mode and then to the harness default.
   */
  permissionMode: z.string().min(1).max(256).nullable().prefault(null),
  // Required after parsing, nullable for user/legacy conversations. Malformed
  // non-null values fail the ledger read closed rather than relabeling a row.
  automationProvenance: CodevalancheWorkspaceConversationAutomationProvenanceSchema
    .nullable()
    .prefault(null),
  internalVoiceParentConversationId: z.string().min(1).max(96).nullable().prefault(null),
  // Optional with no default: only side chats carry it, every other row reads as before.
  sideChat: z.boolean().optional(),
  // Optional with no default: the line under the title in the lists, a short
  // recap of the agent's last reply (Maintainer, 8 Nov 2026). Written by the native
  // ledger when a reply lands; rows without a reply since then have none.
  lastReplyRecap: z.string().min(1).max(160).optional(),
  // Optional-with-default so every ledger written before WI-1116 / WS6 keeps
  // loading: an older row simply has no provenance, which is the truth about it.
  archiveRecord: CodevalancheWorkspaceArchivedConversationProvenanceSchema.nullable().prefault(null),
  // Optional with no default: only a chat that "Archive project" archived has it.
  archivedWithProject: z.string().datetime().optional(),
  projectlessTaskBinding: CodevalancheProjectlessTaskBindingSchema.nullable().prefault(null),
  deletedAt: z.string().datetime().nullable().prefault(null),
  forkedFromConversationId: z.string().min(1).nullable().prefault(null),
  forkedFromRunId: z.string().min(1).nullable().prefault(null),
  forkedFromMessageId: z.string().min(1).nullable().prefault(null),
  forkedAt: z.string().datetime().nullable().prefault(null),
}).transform((row) => ({
  ...row,
  // "New conversation" untouched is the placeholder; any other old title may
  // have been typed by hand, so it reads as the person's and is never replaced.
  titleSource: row.titleSource ?? resolveLegacyWorkspaceConversationTitleSource(row.title),
}))

export const CodevalancheWorkspaceConversationsDocumentSchema = z.object({
  workspaceId: z.string().min(1),
  conversations: z.array(CodevalancheWorkspaceConversationSummarySchema),
})

const workspaceConversationsLedger = createBoundedJsonLedger<
  CodevalancheWorkspaceConversationSummary,
  z.infer<typeof CodevalancheWorkspaceConversationsDocumentSchema>
>({
  relativePath: ".creator/conversations.json",
  entrySchema: CodevalancheWorkspaceConversationSummarySchema as unknown as ZodType<CodevalancheWorkspaceConversationSummary>,
  // Conversation summaries are the durable index for separately persisted
  // messages. Evicting one by count makes a live conversation disappear while
  // its messages remain on disk, so this ledger must not use count retention.
  max: Number.MAX_SAFE_INTEGER,
  dedupKey: (entry) => entry.id,
  document: {
    schema: CodevalancheWorkspaceConversationsDocumentSchema as unknown as ZodType<
      z.infer<typeof CodevalancheWorkspaceConversationsDocumentSchema>
    >,
    getEntries: (document) => document.conversations,
    build: ({ workspaceId, entries, previousDocument }) => ({
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      conversations: entries as z.infer<typeof CodevalancheWorkspaceConversationsDocumentSchema>["conversations"],
    }),
  },
})

/**
 * The conversation index as the READERS below see it (N30, 13 Oct).
 *
 * A transcript page read this file twice, one lookup of the same conversation
 * per leg; inside a read memo the first answer serves every reader of the
 * request, outside one it is the plain read. Only the
 * pure readers take it. Every writer of the index goes through the ledger's own
 * `update`, which reads fresh under the lock, and the one read-modify-write that
 * reads first (`createInternalVoiceWorkspaceConversation`) keeps its plain read.
 */
function readWorkspaceConversationIndexEntries(workspace: { id: string; rootDir: string }) {
  return memoizeCodevalancheWorkspaceRead(
    `workspace-conversations:${workspace.id}:${workspace.rootDir}`,
    () => workspaceConversationsLedger.read({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir }),
  )
}

export async function listWorkspaceConversations(input: {
  workspaceId: string
  archived?: "exclude" | "only" | "include"
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary[]> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  // A READ, never a write (owner, 11 Oct 2026). A project holds exactly the
  // conversations somebody created: listing one with none returns none, and no
  // row is materialised, revived or re-pinned on the way out.
  const entries = await readWorkspaceConversationIndexEntries(workspace)

  // Deleted conversations leave every listing; their ledger entries and files
  // stay on disk (restore = clear deletedAt in .creator/conversations.json).
  const deleted = new Set((await readWorkspaceArchiveDeletionRecords(workspace.id, workspace.tenantId)).map((row) => row.conversationId))
  const liveEntries = entries.filter((entry) => !entry.deletedAt && !deleted.has(entry.id) && !entry.internalVoiceParentConversationId)
  if (input.archived === "include") {
    return sortWorkspaceConversations(liveEntries)
  }
  if (input.archived === "only") {
    return sortWorkspaceConversations(liveEntries.filter((entry) => entry.archived))
  }
  return sortWorkspaceConversations(liveEntries.filter((entry) => !entry.archived))
}

/** Read the durable conversation index of the live (unarchived) rows. */
export async function listExistingWorkspaceConversationsReadOnly(input: {
  workspaceId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary[]> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const entries = await readWorkspaceConversationIndexEntries(workspace)
  return sortWorkspaceConversations(entries.filter((entry) => !entry.deletedAt && !entry.archived && !entry.internalVoiceParentConversationId))
}

/**
 * #184: a conversation DELETED (restorable: `deletedAt`) or PURGED for good (an
 * archive-deletion tombstone), from the same index and tombstones the listings
 * read; null for a live row and for an id the index never had (a draft).
 */
export async function readWorkspaceConversationDeletion(workspace: { id: string; rootDir: string; tenantId?: string }, conversationId: string): Promise<"deleted" | "purged" | null> {
  if ((await readWorkspaceArchiveDeletionRecords(workspace.id, workspace.tenantId)).some((row) => row.conversationId === conversationId)) return "purged"
  return (await readWorkspaceConversationIndexEntries(workspace)).some((entry) => entry.id === conversationId && entry.deletedAt) ? "deleted" : null
}

/** Exact lookup for trusted native run paths; unlike the public lookup it never falls back. */
export async function getExactWorkspaceConversation(input: {
  workspaceId: string
  conversationId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary | null> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, { tenantContext: input.tenantContext, session: input.session })
  await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, input.conversationId, workspace.tenantId)
  const entries = await readWorkspaceConversationIndexEntries(workspace)
  return entries.find((entry) => entry.id === input.conversationId && !entry.deletedAt) ?? null
}

/** Internal creation is deliberately separate from the public create API. */
export async function createInternalVoiceWorkspaceConversation(input: {
  workspaceId: string
  conversationId: string
  parentConversationId: string
  modelId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary> {
  if (!/^cwv_[0-9a-f-]{36}$/u.test(input.conversationId)) throw new Error("voice_dialogue_conversation_invalid")
  const workspace = await getCodevalancheWorkspace(input.workspaceId, { tenantContext: input.tenantContext, session: input.session })
  return withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    const existing = await workspaceConversationsLedger.read({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir })
    const found = existing.find((entry) => entry.id === input.conversationId)
    if (found) {
      if (found.internalVoiceParentConversationId !== input.parentConversationId || found.modelId !== input.modelId) throw new Error("voice_dialogue_conversation_conflict")
      return found
    }
    const parent = existing.find((entry) => entry.id === input.parentConversationId && !entry.internalVoiceParentConversationId && !entry.deletedAt)
    if (!parent) throw new Error("voice_dialogue_parent_missing")
    const now = new Date().toISOString()
    const row: CodevalancheWorkspaceConversationSummary = {
      id: input.conversationId, workspaceId: workspace.id, title: "Voice dialogue", titleSource: "user", pinned: false, archived: false,
      createdAt: now, updatedAt: now, lastRunId: null, lastActivityId: null, lastActivityOrder: null,
      readAt: null, modelId: input.modelId, reasoningEffort: null, permissionMode: null,
      automationProvenance: null, internalVoiceParentConversationId: input.parentConversationId,
      archiveRecord: null, projectlessTaskBinding: null, deletedAt: null,
      forkedFromConversationId: null, forkedFromRunId: null, forkedFromMessageId: null, forkedAt: null,
    }
    await workspaceConversationsLedger.update({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir, updater: (entries) => [...entries, row] })
    return row
  })
}

/**
 * The live conversation with exactly this id, or null.
 *
 * NO CONVERSATION IS A RESULT (owner, 11 Oct 2026). A caller that names none
 * gets null, and so does one that names a conversation the project does not
 * hold: there is no project-wide "General" to fall back to, and never another
 * conversation standing in for the one that was asked for.
 */
export async function getWorkspaceConversation(input: {
  workspaceId: string
  conversationId?: string | null
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary | null> {
  const requestedId = input.conversationId?.trim()
  if (!requestedId) return null
  await assertWorkspaceConversationNotPermanentlyDeleted(input.workspaceId, requestedId, input.session?.claims.tenantId ?? input.tenantContext?.tenantId)
  if (requestedId.startsWith("cwv_")) {
    // Native dialogue work uses this exact hidden row, which no listing shows.
    return getExactWorkspaceConversation({ workspaceId: input.workspaceId, conversationId: requestedId, tenantContext: input.tenantContext, session: input.session })
  }
  // Archived rows included: an archived conversation opens read-only by name
  // (D38), and its own record, not a sibling's, is what describes it.
  const conversations = await listWorkspaceConversations({ ...input, archived: "include" })
  return conversations.find((conversation) => conversation.id === requestedId) ?? null
}

export function deriveWorkspaceConversationId(workspaceId: string, idempotencyKey: string): string {
  return `cwc_idem_${createHash("sha256").update(`${workspaceId}\0${idempotencyKey.trim()}`).digest("hex").slice(0, 48)}`
}

/** A reserved owner conversation id is a cheap routing hint, never a role grant. */
export const deriveWorkspaceCoordinatorConversationId = (workspaceId: string) => deriveWorkspaceConversationId(workspaceId, "projects-coordinator")

/** Called only by native admission, under its conversation lock, before run.started. */
export async function bindWorkspaceCoordinatorAdmission(input: { workspaceId: string; conversationId: string; runId: string; session: SessionContext }) {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, { session: input.session })
  if (workspace.ownerId !== input.session.claims.userId || input.conversationId !== deriveWorkspaceCoordinatorConversationId(workspace.id)) {
    throw new Error("projects_coordinator_owner_required")
  }
  return withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    let found = false
    await workspaceConversationsLedger.update({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir, updater: entries => entries.map(entry => {
      if (entry.id !== input.conversationId) return entry
      // A row with this id that already ran was the coordinator and lost its mark.
      if ((!entry.coordinatorIntent && !entry.lastRunId) || entry.archived) throw new Error("projects_coordinator_intent_required")
      found = true
      return { ...entry, coordinatorIntent: { admittedRunId: input.runId } }
    }) })
    if (!found) throw new Error("projects_coordinator_intent_required")
  })
}

export async function createWorkspaceConversation(input: Parameters<typeof createWorkspaceConversationInternal>[0]): Promise<CodevalancheWorkspaceConversationSummary> {
  return createWorkspaceConversationInternal(input)
}

/** The server chooses inherited bytes from saved source IDs under the ledger lock. */
export async function createWorkspaceConversationFromSavedSource(input: Omit<Parameters<typeof createWorkspaceConversationInternal>[0], "modelId" | "modelPreference" | "reasoningEffort" | "permissionMode"> & { sourceConversationId: string; sourceRunId?: string | null }): Promise<CodevalancheWorkspaceConversationSummary> {
  return createWorkspaceConversationInternal(input, { conversationId: input.sourceConversationId, runId: input.sourceRunId })
}

async function createWorkspaceConversationInternal(input: {
  workspaceId: string
  title?: string | null
  /**
   * Where a supplied `title` came from. Omitted, a supplied title is the
   * caller's explicit choice (`user`: an agent's named child, an import, a
   * goal, a side chat, a fork named by hand) and no title is the placeholder
   * (`default`). A caller that cut its title from the prompt says `prompt`,
   * so the harness may still name the conversation after its first turn; one
   * that shows a localized placeholder ("New task") says `default`, so the
   * first prompt names it. A fork passes its source's source (see
   * `forkWorkspaceConversation`).
   */
  titleSource?: CodevalancheWorkspaceConversationTitleSource
  idempotencyKey?: string | null
  modelId?: string | null
  modelPreference?: CodevalancheModelPreference | null
  reasoningEffort?: CodevalancheWorkspaceAgentReasoningEffort | null
  permissionMode?: string | null
  /**
   * Stamped only while creating a new conversation. If an idempotency key
   * resolves to an existing row, that row is returned unchanged, so this input
   * cannot relabel a real user-owned conversation.
   */
  automationOwnership?: {
    automationId: string
    kind: CodevalancheWorkspaceConversationAutomationOwnershipKind
  }
  forkedFromConversationId?: string | null
  forkedFromRunId?: string | null
  forkedFromMessageId?: string | null
  forkedAt?: string | null
  /**
   * Create this as a projectless task, bound to the workspace it is being
   * created in.
   *
   * The binding is built HERE, from the workspace the mutation authority already
   * resolved, rather than accepted from the caller: a caller-supplied workspace
   * id could name a project the conversation does not live in, and the whole
   * value of the binding is that it cannot.
   *
   * ONLY A RESERVED WORKSPACE MAY CARRY ONE. The flag used to be accepted
   * against any workspace id at all, and a single flagged conversation in a
   * real project was enough to reclassify that whole project as app-managed
   * task storage and remove it from Projects (2026-09-03, D-2). Whether a
   * workspace is Codevalanche's own storage is a property OF THE WORKSPACE; a
   * conversation is refused when it tries to assert it.
   */
  projectlessTask?: boolean
  /** Created by the Side chat pane (see `sideChat` on the summary). */
  sideChat?: boolean
  /** Private owner creation path; never accepted by the conversation PATCH route. */
  coordinatorIntent?: true
  signal?: AbortSignal
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}, savedSource?: { conversationId: string; runId?: string | null }): Promise<CodevalancheWorkspaceConversationSummary> {
  throwIfAborted(input.signal)
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  // Refused BEFORE the mutation lock, so a rejected claim leaves the workspace
  // exactly as it was.
  if (input.projectlessTask === true && !isCodevalancheReservedWorkspace(workspace)) {
    throw new CodevalancheWorkspaceReservedRoleError(workspace.id)
  }
  if (input.coordinatorIntent && (!input.session || workspace.ownerId !== input.session.claims.userId
    || input.projectlessTask || input.sideChat)) throw new Error("projects_coordinator_owner_required")
  throwIfAborted(input.signal)
  return withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    const now = new Date().toISOString()
    const conversationId = input.idempotencyKey?.trim()
      ? deriveWorkspaceConversationId(workspace.id, input.idempotencyKey)
      : `cwc_${randomUUID()}`
    await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, conversationId, workspace.tenantId)
    const title = normalizeConversationTitle(input.title, WORKSPACE_CONVERSATION_DEFAULT_TITLE)
    const conversation: CodevalancheWorkspaceConversationSummary = {
      id: conversationId,
      workspaceId: workspace.id,
      title,
      titleSource: !input.title?.trim()
        ? "default"
        : input.titleSource ?? (title === WORKSPACE_CONVERSATION_DEFAULT_TITLE ? "default" : "user"),
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      lastRunId: null,
      lastActivityId: null,
      lastActivityOrder: null,
      readAt: null,
      modelId: input.modelId?.trim() || null,
      reasoningEffort: input.reasoningEffort || null,
      permissionMode: input.permissionMode?.trim() || null,
      automationProvenance: buildWorkspaceConversationAutomationProvenance(input.automationOwnership),
      internalVoiceParentConversationId: null,
      archiveRecord: null,
      projectlessTaskBinding: input.projectlessTask === true
        ? buildCodevalancheProjectlessTaskBinding({
            conversationId,
            workspaceId: workspace.id,
            workspaceRootDir: workspace.rootDir,
          })
        : null,
      deletedAt: null,
      forkedFromConversationId: normalizeNullableId(input.forkedFromConversationId),
      forkedFromRunId: normalizeNullableId(input.forkedFromRunId),
      forkedFromMessageId: normalizeNullableId(input.forkedFromMessageId),
      forkedAt: input.forkedAt || null,
      ...(input.sideChat === true ? { sideChat: true } : {}),
      ...(input.coordinatorIntent ? { coordinatorIntent: { admittedRunId: null } } : {}),
    }

    let persistedConversation = conversation
    await workspaceConversationsLedger.update({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      signal: input.signal,
      updater: async (existing) => {
        throwIfAborted(input.signal)
        // Creating one conversation never edits another: conversations of a
        // project are independent, an old empty "General" included.
        const existingConversation = existing.find((entry) => entry.id === conversationId)
        if (existingConversation) {
          if (
            input.automationOwnership &&
            !sameWorkspaceConversationAutomationProvenance(
              existingConversation.automationProvenance,
              conversation.automationProvenance,
            )
          ) {
            throw new Error("Conversation automation ownership conflict.")
          }
          if (input.coordinatorIntent && !existingConversation.coordinatorIntent && existingConversation.lastRunId) {
            persistedConversation = { ...existingConversation, coordinatorIntent: { admittedRunId: null } }
            return existing.map(entry => entry === existingConversation ? persistedConversation : entry)
          }
          persistedConversation = existingConversation
          return existing
        }
        if (savedSource) {
          const source = existing.find((entry) => entry.id === savedSource.conversationId && !entry.deletedAt)
          if (!source) throw new Error("Source conversation not found.")
          Object.assign(conversation, await readSavedWorkspaceConversationForkPreference({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir, source, conversations: existing, runId: savedSource.runId }))
        } else {
          Object.assign(conversation, patchWorkspaceConversationModelPreference({ modelId: null }, input))
        }
        return [...existing, conversation]
      },
    })

    return persistedConversation
  }, input.signal)
}
export async function updateWorkspaceConversation(input: {
  workspaceId: string
  conversationId: string
  title?: string | null
  pinned?: boolean
  /**
   * Archiving and unarchiving leave the prompt queue as it is here: every
   * writer holds it first (`holdWorkspaceConversationPromptQueue`), because the
   * queue authority imports this module and the reverse edge is a cycle.
   */
  archived?: boolean
  /**
   * The model this conversation last ran with, recorded when the user picks
   * one IN this conversation. Without it a conversation with no saved composer
   * draft reopened on the workspace-wide preference, so changing the model in
   * one conversation changed it in every other (owner, 2026-09-02).
   */
  modelId?: string | null
  modelPreference?: CodevalancheModelPreference | null
  reasoningEffort?: CodevalancheWorkspaceAgentReasoningEffort | null
  /** The permission mode picked IN this conversation; null clears it. */
  permissionMode?: string | null
  /**
   * Optional optimistic-concurrency fence for background jobs and undo. A
   * user-visible route need not supply it, but a delayed job must never apply
   * an archive or restore over a newer ledger mutation.
   */
  expectedUpdatedAt?: string
  readAt?: string | null
  readActivity?: { id: string | null; order: string | null }
  /**
   * Why this is being archived, for the App Archive to show later.
   *
   * Read ONLY when `archived === true`; unarchiving always clears the record,
   * because a live conversation has no archive provenance. A caller that
   * archives without supplying one gets a `manual` record built from the
   * workspace it is archiving in, so no row is ever archived with no history at
   * all — but `manual` is never invented for a sweep: the auto-archive job
   * passes its own reason and threshold.
   */
  archiveReason?: CodevalancheWorkspaceConversationArchiveReason
  /** The inactivity threshold that made it eligible. Auto-archive only. */
  archiveInactiveDays?: number | null
  /** True when this lives in an app-managed projectless-task workspace. */
  archiveOriginProjectless?: boolean
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  // A READ RECEIPT IS NOT AN EDIT (2026-10-07). Opening a conversation marks it
  // read, and stamping `updatedAt` for that re-sorted the row to the top under
  // "Updated" and moved the revision the studio keys its copy of the thread on,
  // so every visit to a thread re-read all of it. `readAt` is the read's own
  // timestamp; the archive sweep never read `updatedAt` for its clock, and
  // thread retention reads `readAt` alongside it (`codevalancheThreadRetentionExecutor.ts`).
  const marksReadOnly = typeof input.readAt === "string" && input.title === undefined && input.pinned === undefined
    && input.archived === undefined && input.modelId === undefined && input.reasoningEffort === undefined
    && input.permissionMode === undefined && input.modelPreference === undefined
  const updateConversation = () => withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, input.conversationId, workspace.tenantId)
    if (input.archived === false && await isCodevalancheWorkspaceRemovedFromRegistry({
      tenantId: workspace.tenantId,
      workspaceId: workspace.id,
    })) {
      throw new Error("The conversation origin workspace is not in the live registry.")
    }
    let updatedConversation: CodevalancheWorkspaceConversationSummary | null = null
    await workspaceConversationsLedger.update({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      updater: (entries) => {
        const updatedEntries = entries.map((entry) => {
          if (entry.id !== input.conversationId) return entry
          if (input.readActivity && (entry.lastActivityId !== input.readActivity.id || entry.lastActivityOrder !== input.readActivity.order)) {
            updatedConversation = entry
            return entry
          }
          if (input.expectedUpdatedAt !== undefined && entry.updatedAt !== input.expectedUpdatedAt) {
            throw new Error("Conversation changed since this retention action was planned.")
          }
          updatedConversation = {
            ...entry,
            ...(input.title !== undefined ? { title: normalizeConversationTitle(input.title, entry.title) } : {}),
            // A title written here is a person's (the rename route) or a
            // caller's explicit choice: neither the prompt nor a harness ever
            // replaces it afterwards (owner, 14 Oct 2026).
            ...(input.title?.trim() ? { titleSource: "user" as const } : {}),
            ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
            ...(input.archived !== undefined ? { archived: input.archived } : {}),
            ...(input.readAt !== undefined ? { readAt: input.readAt } : {}),
            ...patchWorkspaceConversationModelPreference(entry, input),
            ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort || null } : {}),
            ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode?.trim() || null } : {}),
            ...(input.archived === true ? { pinned: false } : {}),
            // Archiving stamps provenance; unarchiving clears it. Anything else
            // leaves whatever is already there untouched, so a rename or a read
            // never rewrites the reason a row is in the archive.
            ...(input.archived === true
              ? {
                  archiveRecord: buildWorkspaceConversationArchiveRecord({
                    archivedAt: new Date().toISOString(),
                    reason: input.archiveReason ?? "manual",
                    inactiveDays: input.archiveInactiveDays ?? null,
                    originWorkspaceId: workspace.id,
                    originWorkspaceName: workspace.name,
                    originWorkspaceRootDir: workspace.rootDir,
                    originProjectless: input.archiveOriginProjectless === true,
                  }),
                }
              : {}),
            ...(input.archived === false ? { archiveRecord: null } : {}),
            updatedAt: marksReadOnly ? entry.updatedAt : new Date().toISOString(),
          }
          return updatedConversation
        })
        if (!updatedConversation) throw new Error("Conversation not found.")
        return updatedEntries
      },
    })
    if (!updatedConversation) throw new Error("Conversation not found.")
    return updatedConversation
  })
  const applyUpdate = input.archived === undefined ? updateConversation : () => mutateConversationSearchVisibility({
    workspaceId: workspace.id, workspaceRoot: workspace.rootDir, conversationId: input.conversationId, hidden: input.archived!, session: input.session, tenantContext: input.tenantContext,
  }, updateConversation)
  return input.readAt !== undefined
    ? withCodevalancheWorkspaceMutationLock(
        buildWorkspaceConversationActivityMutationLockKey({
          workspaceId: workspace.id,
          conversationId: input.conversationId,
        }),
        applyUpdate,
      )
    : applyUpdate()
}

export async function autoTitleWorkspaceConversationFromPrompt(input: {
  workspaceId: string
  conversationId?: string | null
  prompt: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary | null> {
  // Only a conversation somebody named, still carrying its placeholder
  // (`default`), is retitled; an unnamed caller has no conversation to title.
  // Decided under the lock, so a rename landing meanwhile is never undone.
  const conversationId = input.conversationId?.trim()
  if (!conversationId) return null
  const title = buildWorkspaceConversationTitleFromPrompt(input.prompt)
  if (!title) return null
  return retitleWorkspaceConversationUnlessChosen({ ...input, conversationId, title, titleSource: "prompt" })
}

/**
 * The title the harness generated after a conversation's FIRST turn, written
 * only over a title nobody chose (`default` or `prompt`) and decided again
 * under the mutation lock: a rename that landed while the harness was still
 * naming the conversation wins, and so does an earlier generated title. Null
 * when nothing was written. The first-turn rule lives with the turn's writer
 * (`applyWorkspaceConversationHarnessTitleAfterFirstTurn`).
 */
export async function applyHarnessGeneratedWorkspaceConversationTitle(input: {
  workspaceId: string
  conversationId: string
  title: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary | null> {
  return retitleWorkspaceConversationUnlessChosen({ ...input, titleSource: "generated" })
}

/**
 * One retitle nobody asked for: by the prompt (over `default`) or by the
 * harness (over `default` or `prompt`). A deleted, purged, archived or hidden
 * voice row is left alone. The plain read first spares the ledger a write for
 * the common refusal; the decision is the read under the lock.
 */
async function retitleWorkspaceConversationUnlessChosen(input: {
  workspaceId: string
  conversationId: string
  title: string
  titleSource: "prompt" | "generated"
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceConversationSummary | null> {
  const title = normalizeConversationTitle(input.title, "")
  if (!title) return null
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const replaceable = (entry: CodevalancheWorkspaceConversationSummary) => entry.id === input.conversationId
    && !entry.deletedAt && !entry.archived && !entry.internalVoiceParentConversationId
    && (input.titleSource === "prompt"
      ? entry.titleSource === "default"
      : isWorkspaceConversationTitleReplaceableByHarness(entry.titleSource))
  const purged = await readWorkspaceArchiveDeletionRecords(workspace.id, workspace.tenantId)
  if (purged.some((row) => row.conversationId === input.conversationId)) return null
  const scope = { workspaceId: workspace.id, workspaceRoot: workspace.rootDir }
  if (!(await workspaceConversationsLedger.read(scope)).some(replaceable)) return null
  return withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    let retitled: CodevalancheWorkspaceConversationSummary | null = null
    await workspaceConversationsLedger.update({
      ...scope,
      updater: (entries) => entries.map((entry) => {
        if (!replaceable(entry)) return entry
        retitled = { ...entry, title, titleSource: input.titleSource, updatedAt: new Date().toISOString() }
        return retitled
      }),
    })
    return retitled
  })
}

/** Stamps `deletedAt` only; the caller holds the prompt queue first, as for archive. */
export async function deleteWorkspaceConversation(input: {
  workspaceId: string
  conversationId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}) {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  await mutateConversationSearchVisibility({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir,
    conversationId: input.conversationId, hidden: true, session: input.session, tenantContext: input.tenantContext }, () => withCodevalancheWorkspaceMutationLock(workspace.id, async () => {
    let deleted = false
    await workspaceConversationsLedger.update({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
      updater: (entries) => {
        const now = new Date().toISOString()
        const updatedEntries = entries.map((entry) => {
          if (entry.id !== input.conversationId) return entry
          deleted = true
          // Idempotent: deleting twice keeps the original deletedAt stamp.
          if (entry.deletedAt) return entry
          return {
            ...entry,
            deletedAt: now,
            pinned: false,
            updatedAt: now,
          }
        })
        if (!deleted) throw new Error("Conversation not found.")
        return updatedEntries
      },
    })
  }))
}

export async function touchWorkspaceConversation(input: {
  workspaceId: string
  workspaceRoot: string
  conversationId?: string | null
  lastRunId?: string | null
  /** Supply only after the message schema accepted it and the ledger write succeeded. */
  acceptedMessage?: {
    id: string
    runId?: string | null
    createdAt: string
    phase?: "started" | "terminal"
  }
  activityAt?: string
  readAt?: string | null
}) {
  await withCodevalancheWorkspaceMutationLock(input.workspaceId, async () => {
    // Touches the row that exists, and only that one: activity never creates
    // a conversation, "default" included (owner, 11 Oct 2026). A missing row is
    // the "Conversation not found." below.
    const conversationId = normalizeConversationId(input.conversationId)
    const now = new Date().toISOString()
    const acceptedMessageActivityId = input.acceptedMessage
      ? deriveWorkspaceConversationMessageActivityId({
          conversationId,
          messageId: input.acceptedMessage.id,
          runId: input.acceptedMessage.runId,
        })
      : null
    const candidateActivityId = acceptedMessageActivityId ?? (input.lastRunId != null
      ? deriveWorkspaceConversationRunActivityId({ conversationId, runId: input.lastRunId })
      : null)
    const candidateActivityOrder = candidateActivityId
      ? deriveWorkspaceConversationActivityOrder({
          activityId: candidateActivityId,
          createdAt: input.acceptedMessage?.createdAt ?? input.activityAt ?? now,
          phase: input.acceptedMessage?.phase ?? "terminal",
        })
      : null
    await workspaceConversationsLedger.update({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      updater: (entries) => {
        let matched = false
        const updatedEntries = entries.map((entry) => {
          if (entry.id !== conversationId) return entry
          matched = true
          const sameActivity = candidateActivityId !== null && candidateActivityId === entry.lastActivityId
          const lateStartReplay = sameActivity && entry.lastActivityOrder?.split("|")[1] === "1" && candidateActivityOrder?.split("|")[1] === "0"
          const acceptsCandidate = !lateStartReplay && (sameActivity || (candidateActivityOrder !== null &&
            (entry.lastActivityOrder == null || candidateActivityOrder > entry.lastActivityOrder)))
          const nextLastRunId = acceptsCandidate ? input.lastRunId ?? entry.lastRunId : entry.lastRunId
          const nextLastActivityId = acceptsCandidate ? candidateActivityId : entry.lastActivityId
          const nextLastActivityOrder = acceptsCandidate
            ? !entry.lastActivityOrder || candidateActivityOrder! > entry.lastActivityOrder
              ? candidateActivityOrder
              : entry.lastActivityOrder
            : entry.lastActivityOrder ?? null
          const hasNewActivity = isNewWorkspaceConversationActivity(entry.lastActivityId, entry.lastActivityOrder, nextLastActivityId, nextLastActivityOrder)
          const nextReadAt = input.readAt !== undefined ? input.readAt : hasNewActivity ? null : entry.readAt
          if (nextLastRunId === entry.lastRunId && nextLastActivityId === entry.lastActivityId &&
            nextLastActivityOrder === entry.lastActivityOrder && nextReadAt === entry.readAt) return entry
          return {
            ...entry,
            // A read receipt alone is not an edit (`updateWorkspaceConversation`).
            ...(nextLastRunId !== entry.lastRunId || hasNewActivity || (nextReadAt !== entry.readAt && nextReadAt === null)
              ? { updatedAt: now }
              : {}),
            lastRunId: nextLastRunId,
            lastActivityId: nextLastActivityId,
            lastActivityOrder: nextLastActivityOrder,
            readAt: nextReadAt,
          }
        })
        if (!matched) throw new Error("Conversation not found.")
        return updatedEntries
      },
    })
  })
}

/**
 * The STORAGE KEY of a record, not a choice of conversation.
 *
 * Messages, runs and queue rows written before conversations had ids carry
 * none; they belong to the legacy `default` row that holds them on disk, which
 * is an ordinary conversation now (renamed, archived and deleted like any
 * other). This only reads that old ownership: nothing here creates, selects or
 * protects a conversation, and no new record is ever written without an id.
 */
export function normalizeConversationId(conversationId?: string | null) {
  return conversationId?.trim() || DEFAULT_WORKSPACE_CONVERSATION_ID
}

function normalizeConversationTitle(value: string | null | undefined, fallback: string) {
  const trimmed = value?.trim()
  if (!trimmed) return fallback
  return trimmed.slice(0, 120)
}

function normalizeNullableId(value: string | null | undefined) {
  const trimmed = value?.trim()
  return trimmed || null
}

function buildWorkspaceConversationAutomationProvenance(
  ownership: {
    automationId: string
    kind: CodevalancheWorkspaceConversationAutomationOwnershipKind
  } | undefined,
): CodevalancheWorkspaceConversationAutomationProvenance | null {
  if (!ownership) return null
  return CodevalancheWorkspaceConversationAutomationProvenanceSchema.parse({
    version: 1,
    automationId: ownership.automationId,
    kind: ownership.kind,
  })
}

function sameWorkspaceConversationAutomationProvenance(
  left: CodevalancheWorkspaceConversationAutomationProvenance | null,
  right: CodevalancheWorkspaceConversationAutomationProvenance | null,
): boolean {
  return left?.version === right?.version
    && left?.automationId === right?.automationId
    && left?.kind === right?.kind
}
