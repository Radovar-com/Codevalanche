import { CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT } from "./schemas/shared.ts"
import { isDeepStrictEqual } from "node:util"
import { isProjectsAttentionMessageId } from "./workspaceProjectsAttentionMessageAnnotation.ts"
import { readProjectsAttentionMessagePermit, projectsAttentionMessageAnnotation, assertProjectsAttentionMessageRow,
  type ProjectsAttentionMessagePermit } from "./workspaceProjectsAttentionMessageCustody.ts"
import { isCodevalancheAgentNativeTerminalEvidence, NativeRunBindingSchema,
  type CodevalancheAgentNativeTerminalEvidence } from "../../agent/codevalancheAgentNativeSettlementContract.ts"

import { z } from "zod"
import { CodevalancheAgentDefaultChoiceSchema } from "./codevalancheModelChoiceSchema.ts"
import { assertWorkspaceConversationNotPermanentlyDeleted, readWorkspaceArchiveDeletionRecords } from "./workspaceArchiveDeletionRecords.ts"

import type { SessionContext } from "../session/sessionTypes.ts"
import { readWorkspaceAgentLoopHistory } from "./workspaceAgentLoopHistory.ts"
import { buildWorkspaceConversationActivityMutationLockKey } from "./workspaceConversationActivity.ts"
import {
  hasCanonicalCodevalancheDesktopRunMessageProvenance,
  planConversationMessageStorageDedupeToFixpoint,
} from "./workspaceConversationMessageDedupe.ts"
import {
  CodevalancheConversationMessageAnnotationFields,
  resolveConversationMessageActivityAt,
  withoutConversationMessageSteerSegments,
} from "./workspaceConversationMessageAnnotations.ts"
import { sha256Hex } from "./workspaceConversationMessageJournal.ts"
import { createWorkspaceConversationMessageMigration } from "./workspaceConversationMessageMigration.ts"
import {
  createWorkspaceConversationMessageStore,
  readAllConversationMessageStoreRows,
  readConversationMessageStoreVersion,
  type ConversationMessageSelection,
  type ConversationMessageStoreInput,
} from "./workspaceConversationMessageStore.ts"
import {
  beginWorkspaceConversationMessageTurnCas,
  commitWorkspaceConversationMessageTurnCas,
  type CodevalancheWorkspaceConversationMessageTurnBeginInput,
  type CodevalancheWorkspaceConversationMessageTurnCommitInput,
  type CodevalancheWorkspaceConversationMessageTurnLedgerSeam,
} from "./workspaceConversationMessageTurnCas.ts"
import { takeCodevalancheHarnessConversationTitle } from "./workspaceConversationTitle.ts"
import type { CodevalancheWorkspaceConversationSummary } from "./workspaceConversationTypes.ts"
import {
  applyHarnessGeneratedWorkspaceConversationTitle,
  normalizeConversationId,
  touchWorkspaceConversation,
} from "./workspaceConversations.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import type { CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"

// Bounded chip summaries persisted with a submitted user message so chips
// survive navigation and restart. Summaries only: bytes stay in the
// attachment store and previews resolve through the existing asset endpoint.
export const CodevalancheWorkspaceConversationMessageAttachmentSchema = z.object({
  id: z.string().min(1).max(160),
  batchId: z.string().min(1).max(96).optional(),
  fileName: z.string().min(1).max(240),
  mimeType: z.string().min(1).max(160),
  sizeBytes: z.number().int().nonnegative(),
  kind: z.enum(["image", "document"]),
  // Who put the file in the conversation. Absent means "user", so every
  // message written before the outbound half existed reads back unchanged.
  // An agent-produced chip carries no attachment-store id — its bytes live at
  // a workspace-relative path the produced-asset route serves.
  origin: z.enum(["user", "agent"]).optional(),
  sourcePath: z.string().min(1).max(1024).optional(),
  // #200: an image the model generated is no project file: the app kept it
  // under the sha256 of its bytes, and the generated-image route serves it by that id.
  generatedImageId: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
})

const CodevalancheWorkspaceConversationMessageRuntimeProvenanceSchema = z.object({
  v: z.literal(1),
  // Messages persisted before the 2026-08-27 rename carry the old kind. They
  // are the same provenance under an older name; refusing them made the whole
  // conversation report throw, and the studio page with it (React #441 on
  // every pre-rename project, measured on the owner's Commsuite 2026-09-02).
  kind: z.preprocess(
    (value) => (value === "creator_desktop_agent_run" ? "codevalanche_desktop_agent_run" : value),
    z.literal("codevalanche_desktop_agent_run"),
  ),
  runId: z.string().min(1).max(160),
  role: z.enum(["user", "assistant"]),
  projectionCompleted: z.literal(true).optional(),
  nativeSettlement: z.object({ binding: NativeRunBindingSchema,
    terminalSequence: z.number().int().positive(), terminalEventSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  }).strict().optional(),
}).strict()

export const CodevalancheWorkspaceConversationMessageSchema = z.object({
  id: z.string().min(1).max(160),
  conversationId: z.string().min(1).max(160),
  role: z.enum(["user", "assistant"]),
  title: z.string().min(1).max(160),
  body: z.string().min(1),
  createdAt: z.string().datetime(),
  modelId: z.string().max(160).prefault(""),
  // Only fork materialization is allowed to preserve this. Generic callers are
  // normalized to null below so a client cannot misattribute its own message
  // to another task in the transcript.
  originConversationId: z.string().min(1).max(160).nullable().prefault(null),
  runId: z.string().min(1).nullable().prefault(null),
  // A8: the agent-loop verdict stamped at persist time so the message keeps its
  // status badge after the run is evicted from the bounded agent-loop history.
  runStatus: z.enum(["completed", "completed_with_warnings", "failed", "cancelled"]).nullable().prefault(null),
  // Provenance for Codevalanche's own terminal success receipt. This is server-stamped
  // so provider-authored text that happens to match the receipt is never hidden.
  hasRuntimeGeneratedNormalSuccessReceipt: z.boolean().optional(),
  runtimeProvenance: CodevalancheWorkspaceConversationMessageRuntimeProvenanceSchema.optional(),
  attachments: z.array(CodevalancheWorkspaceConversationMessageAttachmentSchema)
    .max(CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT)
    .optional(),
  // #86/#90/#75/#62: what the row keeps of how it was shown (all optional; see the module).
  ...CodevalancheConversationMessageAnnotationFields,
})

export type CodevalancheWorkspaceConversationMessage = z.infer<typeof CodevalancheWorkspaceConversationMessageSchema>
export type CodevalancheWorkspaceConversationMessageInput = z.input<typeof CodevalancheWorkspaceConversationMessageSchema>

export type CodevalancheWorkspaceRunConversationMessage = z.infer<
  typeof CodevalancheWorkspaceRunConversationMessageSchema
>

/** Additive canonical run rows; the public exact schema retains its object helpers. */
const CodevalancheWorkspaceRunConversationMessageSchema = z.union([
  CodevalancheWorkspaceConversationMessageSchema.omit({ modelId: true }).extend({
    modelId: z.never().optional(),
    modelChoice: CodevalancheAgentDefaultChoiceSchema,
    effectiveModelId: z.string().min(1).max(256).nullable(),
  }).strict().superRefine((message, context) => {
    if ("modelId" in message) context.addIssue({ code: "custom", message: "invalid_model_choice" })
  }),
  CodevalancheWorkspaceConversationMessageSchema.extend({ modelChoice: z.never().optional(), effectiveModelId: z.never().optional() }),
])

// Input shape callers construct: defaulted fields (modelId, runId, runStatus)
// are optional. runStatus in particular is stamped server-side on append, so
// callers never need to provide it.
export type CodevalancheWorkspaceRunConversationMessageInput = z.input<
  typeof CodevalancheWorkspaceRunConversationMessageSchema
>

export {
  CodevalancheWorkspaceConversationMessageTurnConflictError,
  type CodevalancheWorkspaceConversationMessageTerminalCommit,
  type CodevalancheWorkspaceConversationMessageTurnState,
} from "./workspaceConversationMessageTurnCas.ts"
export {
  CodevalancheWorkspaceConversationMessageCapacityError,
} from "./workspaceConversationMessageRetention.ts"

// The pre-R14 single workspace ledger. Read until a workspace migrates, then
// preserved byte-for-byte as a backup and replaced by the store marker.
const CodevalancheWorkspaceConversationMessagesDocumentSchema = z.object({
  workspaceId: z.string().min(1),
  messages: z.array(CodevalancheWorkspaceRunConversationMessageSchema),
})

type LegacyMessageLedgerDocument = z.output<typeof CodevalancheWorkspaceConversationMessagesDocumentSchema>
export type { LegacyMessageLedgerDocument as LegacyConversationMessagesDocument }

// R14 / REL-02: history is preserved. Each conversation owns its own store
// with no row limit; nothing here evicts one conversation to make room for
// another. Archiving remains the conversation's flag and never deletes rows.
function openConversationMessageStore(input: ConversationMessageStoreInput) {
  return createWorkspaceConversationMessageStore({
    ...input,
    parseMessage: (value) => CodevalancheWorkspaceRunConversationMessageSchema.parse(value),
    normalizeConversationId,
  })
}

const conversationMessageMigration = createWorkspaceConversationMessageMigration({
  parseLegacyDocument: (value) => CodevalancheWorkspaceConversationMessagesDocumentSchema.parse(value),
  normalizeLegacyConversation: dedupeWorkspaceConversationMessagesForStorage,
  normalizeConversationId,
  seedConversation: ({ messages, ...store }) => openConversationMessageStore(store).seed(messages),
})

async function openWritableConversationMessageStore(input: Omit<ConversationMessageStoreInput, "storeId">) {
  const marker = await conversationMessageMigration.ensure(input)
  return openConversationMessageStore({ ...input, storeId: marker.storeId })
}

export async function listWorkspaceConversationMessages(input: {
  workspaceId: string
  conversationId?: string | null
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceRunConversationMessage[]> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const conversationId = normalizeConversationId(input.conversationId)
  await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, conversationId, workspace.tenantId)
  const storage = { workspaceId: workspace.id, workspaceRoot: workspace.rootDir }
  const format = await conversationMessageMigration.read(storage)
  const messages = format.kind === "store"
    ? await openConversationMessageStore({ ...storage, conversationId, storeId: format.marker.storeId }).readAll()
    : format.kind === "legacy" ? format.document.messages : []
  return selectConversationMessages(messages, conversationId)
}

function selectConversationMessages(messages: readonly CodevalancheWorkspaceRunConversationMessage[], conversationId: string) {
  return messages
    .filter((message) => normalizeConversationId(message.conversationId) === conversationId)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
}

/**
 * `listWorkspaceConversationMessages` split in two: a version naming exactly
 * the state the rows will be read from — this conversation's committed HEAD
 * (revision and batch, which are immutable once committed), or the digest of
 * the legacy ledger's bytes — and the read of those rows, which a caller that
 * already holds work derived from that version never has to make.
 */
/** The conversation moved after the version a conditional append named. */
export class CodevalancheConversationMessagesVersionConflict extends Error {
  constructor() {
    super("conversation_messages_version_conflict")
  }
}

function conversationMessageStoreVersion(storeId: string, head: { revision: number; batchId: string | null } | null): string {
  return `store:${storeId}:${head?.revision ?? 0}:${head?.batchId ?? ""}`
}

export async function openWorkspaceConversationMessagesVersioned(input: {
  workspaceId: string
  conversationId?: string | null
}): Promise<{ version: string; read: () => Promise<CodevalancheWorkspaceRunConversationMessage[]> }> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const conversationId = normalizeConversationId(input.conversationId)
  await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, conversationId, workspace.tenantId)
  const readVisible = async (read: () => Promise<CodevalancheWorkspaceRunConversationMessage[]>) => {
    await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, conversationId, workspace.tenantId)
    const messages = await read()
    await assertWorkspaceConversationNotPermanentlyDeleted(workspace.id, conversationId, workspace.tenantId)
    return messages
  }
  const storage = { workspaceId: workspace.id, workspaceRoot: workspace.rootDir }
  const format = await conversationMessageMigration.read(storage)
  if (format.kind === "absent") return { version: "absent", read: async () => [] }
  if (format.kind === "legacy") {
    const messages = format.document.messages
    return { version: `legacy:${sha256Hex(format.bytes)}`, read: () => readVisible(async () => selectConversationMessages(messages, conversationId)) }
  }
  const store = openConversationMessageStore({ ...storage, conversationId, storeId: format.marker.storeId })
  const head = await store.readHead()
  return {
    version: conversationMessageStoreVersion(format.marker.storeId, head),
    read: () => readVisible(async () => selectConversationMessages(await store.readAll({ head }), conversationId)),
  }
}

type WorkspaceMessagesReadInput = {
  workspaceId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}

async function readWorkspaceConversationMessageFormat(input: WorkspaceMessagesReadInput) {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const storage = { workspaceId: workspace.id, workspaceRoot: workspace.rootDir }
  return { storage, format: await conversationMessageMigration.read(storage) }
}

/**
 * Reads every persisted message of a workspace, without the per-conversation
 * filter. Server-side conversation search uses this so a whole-body search
 * covers every conversation; each conversation's HEAD is read once.
 */
export async function listAllWorkspaceConversationMessages(
  input: WorkspaceMessagesReadInput,
): Promise<CodevalancheWorkspaceRunConversationMessage[]> {
  return (await listAllWorkspaceConversationMessagesVersioned(input)).messages
}

/** `listAllWorkspaceConversationMessages`, with the version (see below) of exactly the state it read. */
export async function listAllWorkspaceConversationMessagesVersioned(input: WorkspaceMessagesReadInput): Promise<{
  version: string
  messages: CodevalancheWorkspaceRunConversationMessage[]
}> {
  const { storage, format } = await readWorkspaceConversationMessageFormat(input)
  if (format.kind === "absent") return { version: "absent", messages: [] }
  const visible = async (version: string, messages: CodevalancheWorkspaceRunConversationMessage[]) => {
    const deleted = await readWorkspaceArchiveDeletionRecords(input.workspaceId, input.session?.claims.tenantId ?? input.tenantContext?.tenantId)
    return { version: version + (deleted.length ? `:archive:${sha256Hex(JSON.stringify(deleted))}` : ""), messages: messages.filter((message) => !deleted.some((row) => row.conversationId === normalizeConversationId(message.conversationId))) }
  }
  if (format.kind === "legacy") return visible(`legacy:${sha256Hex(format.bytes)}`, format.document.messages)
  const read = await readAllConversationMessageStoreRows({
    ...storage,
    storeId: format.marker.storeId,
    parseMessage: (value) => CodevalancheWorkspaceRunConversationMessageSchema.parse(value),
    normalizeConversationId,
  })
  return visible(`store:${format.marker.storeId}:${read.version}`, read.messages)
}

/**
 * A change token for every persisted message of a workspace, from one HEAD
 * read per conversation and no transcript. Equal versions mean
 * `listAllWorkspaceConversationMessages` returns equal rows: a version names
 * each conversation's exact committed revision and batch.
 */
export async function readWorkspaceConversationMessagesVersion(input: WorkspaceMessagesReadInput): Promise<string> {
  const { storage, format } = await readWorkspaceConversationMessageFormat(input)
  if (format.kind === "absent") return "absent"
  const deleted = await readWorkspaceArchiveDeletionRecords(input.workspaceId, input.session?.claims.tenantId ?? input.tenantContext?.tenantId)
  const suffix = deleted.length ? `:archive:${sha256Hex(JSON.stringify(deleted))}` : ""
  if (format.kind === "legacy") return `legacy:${sha256Hex(format.bytes)}${suffix}`
  const version = await readConversationMessageStoreVersion({ ...storage, storeId: format.marker.storeId })
  return `store:${format.marker.storeId}:${version}${suffix}`
}

/**
 * One utterance, one row.
 *
 * A desktop run persists its own copy of the prompt under
 * `desktop-run-user:<runId>`, and the composer has usually already written the
 * same words under `desktop-user-<draftId>` with no run id. Appending both is
 * how one thing the user typed became two bubbles in the transcript -- measured
 * on the installed 0.2.6464 build, 2026-09-04, where the same prompt sat twice
 * under exactly those two id namespaces. No rendering fix can collapse that:
 * they are two records.
 *
 * So the run's copy ADOPTS the composer's -- same row, now carrying the run id
 * that binds it to its answer. Adoption is deliberately narrow: same
 * conversation, identical trimmed body, and the existing row must not already
 * be bound to a run, so two genuinely repeated prompts stay two rows.
 */
function adoptComposerPromptForDesktopRun<
  TExisting extends { id: string; role: string; body: string; conversationId?: string | null; runId?: string | null; promptOrigin?: string },
  TIncoming extends TExisting,
>(existing: readonly TExisting[], incoming: readonly TIncoming[]): (TExisting | TIncoming)[] {
  const merged: (TExisting | TIncoming)[] = [...existing]
  const appended: TIncoming[] = []
  const adopted = new Set<number>()
  for (const message of incoming) {
    const runId = message.runId?.trim()
    // #62: a turn Claude Code opened by itself adopts no prompt the person typed.
    if (message.role !== "user" || !runId || message.id !== `desktop-run-user:${runId}` || message.promptOrigin) {
      appended.push(message)
      continue
    }
    const body = message.body.trim()
    let index = -1
    for (let candidate = merged.length - 1; candidate >= 0; candidate -= 1) {
      const row = merged[candidate]
      if (adopted.has(candidate)) continue
      if (row.role !== "user" || row.runId?.trim()) continue
      if ((row.conversationId ?? null) !== (message.conversationId ?? null)) continue
      if (row.body.trim() !== body) continue
      index = candidate
      break
    }
    if (index < 0) {
      appended.push(message)
      continue
    }
    adopted.add(index)
    merged[index] = { ...merged[index], runId }
  }
  return [...merged, ...appended]
}

type AppendWorkspaceConversationMessagesInput = {
  workspaceId: string
  conversationId?: string | null
  messages: CodevalancheWorkspaceRunConversationMessageInput[]
  trustPersistedRunStatus?: boolean
  trustRuntimeProvenance?: boolean
  /** Internal fork materialization only; never enabled by a client route. */
  trustOriginConversation?: boolean
  /** Private synchronous effect fence; never a message field or a client authorization flag. */
  assertBeforeCommit?: () => void
  /**
   * The version (`openWorkspaceConversationMessagesVersioned`) a decision about
   * these messages was made on. Compared under the HEAD lock: when the
   * conversation moved since, nothing is written and the caller reads again.
   */
  expectedVersion?: string
  /** Opaque private publication custody, never accepted from a message/client JSON. */
  projectsAttentionPermit?: ProjectsAttentionMessagePermit
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}

export async function appendWorkspaceConversationMessages(
  input: AppendWorkspaceConversationMessagesInput,
): Promise<CodevalancheWorkspaceRunConversationMessage[]> {
  return (await writeWorkspaceConversationMessages(input, null)).retained
}

/**
 * F05 (owner, 9 Oct 2026): THE RUN'S END WRITES ITS TURN, ONCE. The rows and
 * their completion receipt (`projectionCompleted`, bound to the native terminal
 * event when there is one) used to be two store writes, and a stale body could
 * land between them (§9.2). They are one write now; the storage rule
 * (`rankCodevalancheConversationTurnCopy`) keeps every other copy below it,
 * whichever lands later. IDEMPOTENT: a second writer of the same end finds the
 * answer completed for the same terminal and writes nothing; only a receipt
 * that adds a native binding an earlier one lacked writes again.
 */
export async function commitWorkspaceConversationRunTerminalTurn(input: {
  workspaceId: string
  conversationId?: string | null
  runId: string
  messages: CodevalancheWorkspaceRunConversationMessageInput[]
  nativeTerminalEvidence?: CodevalancheAgentNativeTerminalEvidence
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<{ messages: CodevalancheWorkspaceRunConversationMessage[]; projectionCompleted: boolean }> {
  const runId = input.runId.trim()
  if (!runId) return { messages: [], projectionCompleted: false }
  const owner: TerminalTurnOwner = {
    runId,
    answerId: `desktop-run-assistant:${runId}`,
    nativeSettlement: readNativeProjectionSettlement({ ...input, runId }),
  }
  const { retained, persisted } = await writeWorkspaceConversationMessages({
    ...input,
    trustPersistedRunStatus: true,
    trustRuntimeProvenance: true,
  }, owner)
  return { messages: retained, projectionCompleted: persisted.some((message) => isOwnerTerminalAnswer(message, owner)) }
}

type NativeProjectionSettlement = NonNullable<CodevalancheWorkspaceRunConversationMessage["runtimeProvenance"]>["nativeSettlement"]

type TerminalTurnOwner = {
  runId: string
  answerId: string
  nativeSettlement: NativeProjectionSettlement
}

/** The receipt's native binding, from evidence the journal issued for exactly this run and conversation. */
function readNativeProjectionSettlement(input: {
  workspaceId: string
  conversationId?: string | null
  runId: string
  nativeTerminalEvidence?: CodevalancheAgentNativeTerminalEvidence
}): NativeProjectionSettlement {
  const terminal = input.nativeTerminalEvidence
  if (!terminal) return undefined
  if (!isCodevalancheAgentNativeTerminalEvidence(terminal)
    || terminal.binding.workspaceId !== input.workspaceId || terminal.binding.runId !== input.runId
    || terminal.binding.conversationId !== normalizeConversationId(input.conversationId)) {
    throw new Error("native_projection_terminal_mismatch")
  }
  return { binding: terminal.binding, terminalSequence: terminal.terminalSequence, terminalEventSha256: terminal.terminalEventSha256 }
}

function withProjectionCompletionReceipt(
  message: CodevalancheWorkspaceRunConversationMessage,
  runId: string,
  nativeSettlement: NativeProjectionSettlement,
): CodevalancheWorkspaceRunConversationMessage {
  return {
    ...message,
    runtimeProvenance: {
      v: 1,
      kind: "codevalanche_desktop_agent_run",
      runId,
      role: "assistant",
      projectionCompleted: true as const,
      ...(nativeSettlement ? { nativeSettlement } : {}),
    },
  }
}

/** The owner's answer is already in the row: completed, and bound to the same terminal when one is known. */
function isOwnerTerminalAnswer(message: CodevalancheWorkspaceRunConversationMessage, owner: TerminalTurnOwner): boolean {
  return message.id === owner.answerId
    && message.role === "assistant"
    && message.runId === owner.runId
    && hasCanonicalCodevalancheDesktopRunMessageProvenance(message)
    && message.runtimeProvenance?.projectionCompleted === true
    && (!owner.nativeSettlement || isDeepStrictEqual(message.runtimeProvenance.nativeSettlement, owner.nativeSettlement))
}

/**
 * F05: what the owner's write still has to change. An answer the owner already
 * completed for this terminal is not written again, nor is a row already stored
 * exactly as it is, so a second writer of the same end commits nothing.
 */
function withoutOwnerRepeats(
  existing: readonly CodevalancheWorkspaceRunConversationMessage[],
  incoming: readonly CodevalancheWorkspaceRunConversationMessage[],
  owner: TerminalTurnOwner,
): CodevalancheWorkspaceRunConversationMessage[] {
  const answered = existing.some((row) => isOwnerTerminalAnswer(row, owner))
  // As stored: a field the input left undefined is not a field of the row.
  const asStored = (message: CodevalancheWorkspaceRunConversationMessage): unknown => JSON.parse(JSON.stringify(message))
  return incoming.filter((message) => !(answered && message.id === owner.answerId)
    && !existing.some((row) => row.id === message.id && isDeepStrictEqual(asStored(row), asStored(message))))
}

async function writeWorkspaceConversationMessages(
  input: AppendWorkspaceConversationMessagesInput,
  owner: TerminalTurnOwner | null,
): Promise<{ retained: CodevalancheWorkspaceRunConversationMessage[]; persisted: CodevalancheWorkspaceRunConversationMessage[] }> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const conversationId = normalizeConversationId(input.conversationId)
  const parsedMessages = input.messages
    .map(({ promptOrigin, promptBodyKind, projectsAttentionBlock: _untrustedBlock, ...message }) => {
      if (isProjectsAttentionMessageId(message.id) && !input.projectsAttentionPermit) throw new Error("projects_attention_message_reserved")
      const block = input.projectsAttentionPermit ? projectsAttentionMessageAnnotation(input.projectsAttentionPermit) : undefined
      if (input.projectsAttentionPermit) assertProjectsAttentionMessageRow(input.projectsAttentionPermit, workspace.id,
        { ...message, conversationId, projectsAttentionBlock: block })
      return CodevalancheWorkspaceRunConversationMessageSchema.parse({
      ...message,
      conversationId,
      originConversationId: input.trustOriginConversation
        ? message.originConversationId
        : null,
      runStatus: input.trustPersistedRunStatus ? message.runStatus : undefined,
      hasRuntimeGeneratedNormalSuccessReceipt: input.trustPersistedRunStatus
        ? message.hasRuntimeGeneratedNormalSuccessReceipt
        : undefined,
      runtimeProvenance: input.trustRuntimeProvenance
        && typeof message.runId === "string"
        && message.id === `desktop-run-${message.role}:${message.runId}`
        ? {
            v: 1,
            kind: "codevalanche_desktop_agent_run",
            runId: message.runId,
            role: message.role,
          }
        : undefined,
      // #62: who opened the turn is the server's word, like the provenance above (absent otherwise).
      ...(promptOrigin && input.trustRuntimeProvenance && typeof message.runId === "string"
        && message.id === `desktop-run-user:${message.runId}` ? { promptOrigin } : {}),
      ...(promptBodyKind && promptOrigin === "harness_turn" && input.trustRuntimeProvenance
        && message.role === "user" && typeof message.runId === "string"
        && message.id === `desktop-run-user:${message.runId}` ? { promptBodyKind } : {}),
      ...(block ? { projectsAttentionBlock: block } : {}),
    }) })
    .filter((message) => message.body.trim().length > 0)
    // F05: the owner's answer carries its completion receipt from the first byte it writes.
    .map((message) => owner && message.id === owner.answerId && message.role === "assistant" && message.runId === owner.runId
      && hasCanonicalCodevalancheDesktopRunMessageProvenance(message)
      ? withProjectionCompletionReceipt(message, owner.runId, owner.nativeSettlement)
      : message)
  // A8: stamp the authoritative agent-loop verdict onto assistant messages so it
  // outlives the bounded run history. The just-completed run is still in history
  // at persist time; clients never have to send (or be trusted for) the verdict.
  const needsRunStatus = parsedMessages.some(
    (message) => message.role === "assistant" && message.runId && !message.runStatus,
  )
  if (needsRunStatus) {
    const history = await readWorkspaceAgentLoopHistory({
      workspaceId: workspace.id,
      workspaceRoot: workspace.rootDir,
    })
    const statusByRunId = new Map(history.runs.map((run) => [run.id, run.status]))
    for (const message of parsedMessages) {
      if (message.role === "assistant" && message.runId && !message.runStatus) {
        message.runStatus = statusByRunId.get(message.runId) ?? null
      }
    }
  }

  let retainedMessages: CodevalancheWorkspaceRunConversationMessage[] = []
  let persistedMessages: CodevalancheWorkspaceRunConversationMessage[] = []
  if (parsedMessages.length > 0) {
    await withCodevalancheWorkspaceMutationLock(
      buildWorkspaceConversationActivityMutationLockKey({
        workspaceId: workspace.id,
        conversationId,
      }),
      async () => {
        const store = await openWritableConversationMessageStore({
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootDir,
          conversationId,
        })
        let attentionRepeated = false
        persistedMessages = await store.update(
          selectRowsAffectedByAppend(parsedMessages),
          (existing) => {
            if (input.projectsAttentionPermit) {
              readProjectsAttentionMessagePermit(input.projectsAttentionPermit)
              if (parsedMessages.length !== 1) throw new Error("projects_attention_publication_invalid")
              const previous = existing.find(row => row.id === parsedMessages[0].id)
              if (previous) { assertProjectsAttentionMessageRow(input.projectsAttentionPermit, workspace.id, previous); attentionRepeated = true; return existing }
            }
            return adoptComposerPromptForDesktopRun(existing, owner ? withoutOwnerRepeats(existing, parsedMessages, owner) : parsedMessages)
          },
          input.assertBeforeCommit,
          input.expectedVersion === undefined ? undefined : (head) => {
            const version = conversationMessageStoreVersion(store.storeId, head)
            if (version !== input.expectedVersion) throw new CodevalancheConversationMessagesVersionConflict()
          },
        )
        if (attentionRepeated) return
        retainedMessages = selectRetainedAppendedConversationMessages(
          persistedMessages,
          parsedMessages,
        )
        if (retainedMessages.length === 0) return
        const latestMessage = retainedMessages[retainedMessages.length - 1]
        const latestRunId = [...retainedMessages].reverse().find((message) => message.runId)?.runId
        await touchWorkspaceConversation({
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootDir,
          conversationId,
          ...(latestRunId ? { lastRunId: latestRunId } : {}),
          acceptedMessage: {
            id: latestMessage.id,
            runId: latestMessage.runId,
            // Generic callers control message.createdAt; activity ordering uses
            // the server commit clock so a future-dated payload cannot pin it
            // (#86: a Studio annotation landing late keeps its own, earlier time).
            createdAt: resolveConversationMessageActivityAt(latestMessage, new Date().toISOString()),
            phase: latestMessage.role === "assistant" ? "terminal" : "started",
          },
        })
      },
    )
  }

  return { retained: retainedMessages, persisted: persistedMessages }
}

/**
 * Every stored row an append can change: rows sharing an incoming id or
 * (runId, role), and the newest unbound prompts a run copy may adopt.
 */
function selectRowsAffectedByAppend(messages: readonly CodevalancheWorkspaceRunConversationMessage[]): ConversationMessageSelection {
  const runIds = new Set<string>()
  const pendingBodies: string[] = []
  for (const message of messages) {
    const runId = message.runId?.trim()
    if (message.runId) runIds.add(message.runId)
    if (runId) runIds.add(runId)
    if (message.role === "user" && runId && message.id === `desktop-run-user:${runId}`) pendingBodies.push(message.body)
  }
  return { messageIds: messages.map((message) => message.id), runIds: [...runIds], pendingBodies }
}

export function beginWorkspaceConversationMessageTurn(
  input: CodevalancheWorkspaceConversationMessageTurnBeginInput,
) {
  return beginWorkspaceConversationMessageTurnCas(input, conversationMessageTurnLedgerSeam)
}

export function commitWorkspaceConversationMessageTurn(
  input: CodevalancheWorkspaceConversationMessageTurnCommitInput,
) {
  return commitWorkspaceConversationMessageTurnCas(input, conversationMessageTurnLedgerSeam)
}

/**
 * Completes the receipt of the canonical answer ALREADY in the row, in place.
 * No route writes through this: the run's end writes its turn, rows and receipt
 * together, through `commitWorkspaceConversationRunTerminalTurn` (F05). RETIRED
 * HERE (§9.2's `terminalMessage`): rebinding the receipt to an answer handed in,
 * which existed only because a stale body could land between the end's two
 * writes; there is one write now.
 */
export async function completeWorkspaceConversationMessageRuntimeProjection(input: {
  workspaceId: string
  conversationId?: string | null
  runId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
  nativeTerminalEvidence?: CodevalancheAgentNativeTerminalEvidence
}): Promise<boolean> {
  const nativeSettlement = readNativeProjectionSettlement(input)
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const conversationId = normalizeConversationId(input.conversationId)
  const runId = input.runId.trim()
  if (!runId) return false
  const owner: TerminalTurnOwner = { runId, answerId: `desktop-run-assistant:${runId}`, nativeSettlement }
  let completed = false
  const store = await openWritableConversationMessageStore({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    conversationId,
  })
  await store.update({ messageIds: [owner.answerId] }, (messages) => messages.map((message) => {
    if (
      normalizeConversationId(message.conversationId) !== conversationId
      || message.id !== owner.answerId
      || message.role !== "assistant"
      || message.runId !== runId
      || !hasCanonicalCodevalancheDesktopRunMessageProvenance(message)
    ) return message
    completed = true
    return isOwnerTerminalAnswer(message, owner) ? message : withProjectionCompletionReceipt(message, runId, nativeSettlement)
  }))
  return completed
}

// Removes every persisted message for a single turn (matched by conversation +
// runId) so a regenerate can replace that turn instead of appending a duplicate.
export async function removeWorkspaceConversationMessages(input: {
  workspaceId: string
  conversationId?: string | null
  runId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<{ removedCount: number }> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const conversationId = normalizeConversationId(input.conversationId)
  let removedCount = 0
  const store = await openWritableConversationMessageStore({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    conversationId,
  })
  await store.update({ runIds: [input.runId] }, (all) => {
    const remaining = all.filter(
      (message) =>
        !(normalizeConversationId(message.conversationId) === conversationId && message.runId === input.runId),
    )
    removedCount = all.length - remaining.length
    return remaining
  })
  return { removedCount }
}

// Turn CAS reads and writes only its own user/assistant pair (by run, plus the
// fence and terminal ids), under the conversation store's HEAD lock.
const conversationMessageTurnLedgerSeam: CodevalancheWorkspaceConversationMessageTurnLedgerSeam = {
  parseMessage: (value: unknown) => CodevalancheWorkspaceRunConversationMessageSchema.parse(value),
  normalizeConversationId,
  read: async (input) => (await openWritableConversationMessageStore(input))
    .withSelected({ runIds: [input.runId], messageIds: input.messageIds }, (messages) => messages),
  update: async (input) => (await openWritableConversationMessageStore(input))
    .update({ runIds: [input.runId], messageIds: input.messageIds }, input.updater),
}

// The storage rule every write applies, run to its fixpoint as a write runs it:
// a single pass can leave two rows holding one (runId, role).
function dedupeWorkspaceConversationMessagesForStorage(
  entries: CodevalancheWorkspaceRunConversationMessage[],
): CodevalancheWorkspaceRunConversationMessage[] {
  return planConversationMessageStorageDedupeToFixpoint(entries, normalizeConversationId).map((survivor) => survivor.message)
}

/**
 * THE HARNESS'S TITLE AFTER A CONVERSATION'S FIRST TURN (owner, 14 Oct 2026).
 *
 * Called by the one writer of a run's terminal turn, once that turn is
 * committed. It takes what the run's harness offered under the run id (only
 * Claude Code offers a title; every other harness leaves the prompt's) and
 * writes it when all of these hold:
 *  - the turn SUCCEEDED (a failed or stopped first turn keeps the prompt title);
 *  - it is the conversation's FIRST turn: every answer the conversation holds
 *    is this run's, so a later turn, a fork carrying its source's turns or an
 *    imported conversation never qualifies;
 *  - the title is still one nobody chose (`default` or `prompt`), decided
 *    again under the mutation lock, so a rename landing meanwhile wins.
 * The offer is taken (removed) whatever the outcome: one title per run, never
 * asked or applied twice. An answer still in flight (its child was neither
 * gone nor parked when the turn was written) is applied when it lands, best
 * effort. Never throws; the retitled row, or null.
 */
export async function applyWorkspaceConversationHarnessTitleAfterFirstTurn(input: {
  workspaceId: string
  conversationId: string
  runId: string
  succeeded: boolean
}): Promise<CodevalancheWorkspaceConversationSummary | null> {
  const offer = takeCodevalancheHarnessConversationTitle(input.runId)
  if (!offer || !input.succeeded) return null
  const apply = (title: string | null) => title
    ? applyHarnessGeneratedWorkspaceConversationTitle({ workspaceId: input.workspaceId, conversationId: input.conversationId, title })
    : Promise.resolve(null)
  try {
    const messages = await listWorkspaceConversationMessages({ workspaceId: input.workspaceId, conversationId: input.conversationId })
    const firstTurn = messages.some((message) => message.runId === input.runId)
      && messages.every((message) => message.runId === input.runId || (message.role === "user" && message.runId === null))
    if (!firstTurn) return null
    if (offer.settled) return await apply(offer.title)
    void offer.title.then(apply).catch(() => null)
    return null
  } catch {
    return null
  }
}

export { hasCanonicalCodevalancheDesktopRunMessageProvenance }

function selectRetainedAppendedConversationMessages(
  persistedMessages: CodevalancheWorkspaceRunConversationMessage[],
  appendedMessages: CodevalancheWorkspaceRunConversationMessage[],
): CodevalancheWorkspaceRunConversationMessage[] {
  const unmatched = [...appendedMessages]
  return persistedMessages.filter((persisted) => {
    // A steer cut the stored row carried over from another copy (#75) is not what was given.
    const matchIndex = unmatched.findIndex((appended) =>
      isDeepStrictEqual(
        withoutConversationMessageSteerSegments(withoutProjectionCompletionReceipt(persisted)),
        withoutConversationMessageSteerSegments(withoutProjectionCompletionReceipt(appended)),
      )
    )
    if (matchIndex < 0) return false
    unmatched.splice(matchIndex, 1)
    return true
  })
}

function withoutProjectionCompletionReceipt(
  message: CodevalancheWorkspaceRunConversationMessage,
): CodevalancheWorkspaceRunConversationMessage {
  if (message.runtimeProvenance?.projectionCompleted !== true) return message
  return {
    ...message,
    runtimeProvenance: {
      v: 1,
      kind: "codevalanche_desktop_agent_run",
      runId: message.runtimeProvenance.runId,
      role: message.runtimeProvenance.role,
    },
  }
}
