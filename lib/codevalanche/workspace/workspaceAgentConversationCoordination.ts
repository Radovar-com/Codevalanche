import { createHash } from "node:crypto"
import { z } from "zod"
import type { ZodType } from "zod"

import { throwIfAborted } from "../../ai/abort.ts"
import { createBoundedJsonLedger } from "./workspaceLedger.ts"
import { appendWorkspaceConversationMessages } from "./workspaceConversationMessages.ts"
import {
  listWorkspaceConversations,
  normalizeConversationId,
} from "./workspaceConversations.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import type { CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"
import type { SessionContext } from "../session/sessionTypes.ts"

const AgentConversationCoordinationDraftSchema = z.object({
  toConversationId: z.string().min(1).max(160),
  body: z.string().min(1).refine((value) => value.trim().length > 0, "coordination_body_required"),
})

export type AgentConversationCoordinationDraft = z.infer<
  typeof AgentConversationCoordinationDraftSchema
>

export const AgentConversationCoordinationEntrySchema = z.object({
  id: z.string().min(1).max(160),
  workspaceId: z.string().min(1),
  fromConversationId: z.string().min(1).max(160),
  toConversationId: z.string().min(1).max(160),
  fromRunId: z.string().min(1).max(160),
  fromDriverRunId: z.string().min(1).max(160).nullable().prefault(null),
  modelId: z.string().min(1).max(160),
  body: z.string().min(1).refine((value) => value.trim().length > 0, "coordination_body_required"),
  createdAt: z.string().datetime(),
  deliveredAt: z.string().datetime(),
  runtimeDelivery: z.object({
    state: z.enum(["pending", "accepted", "uncertain"]),
    runId: z.string().nullable(),
    via: z.enum(["native_input", "inbox"]).nullable(),
    updatedAt: z.string().datetime(),
  }).optional(),
})

export type AgentConversationCoordinationEntry = z.infer<
  typeof AgentConversationCoordinationEntrySchema
>

const AgentConversationCoordinationPublicationPlanSchema = z.object({
  messages: z.array(AgentConversationCoordinationDraftSchema),
  newConversations: z.array(z.object({
    title: z.string().min(1).max(120),
    body: z.string().min(1),
  })),
})

export type AgentConversationCoordinationPublicationPlan = z.infer<
  typeof AgentConversationCoordinationPublicationPlanSchema
>

const AgentConversationCoordinationPublicationSchema = z.object({
  id: z.string().min(1).max(160),
  fingerprint: z.string().min(1).max(160),
  workspaceId: z.string().min(1),
  fromConversationId: z.string().min(1).max(160),
  fromRunId: z.string().min(1).max(160),
  modelId: z.string().min(1).max(160),
  plan: AgentConversationCoordinationPublicationPlanSchema,
  status: z.enum(["pending", "completed"]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().prefault(null),
  deliveredCount: z.number().int().min(0).prefault(0),
  createdConversationIds: z.array(z.string().min(1).max(160)).prefault([]),
})

export type AgentConversationCoordinationPublication = z.infer<
  typeof AgentConversationCoordinationPublicationSchema
>

const AgentConversationHarnessPlanChildSchema = z.object({
  title: z.string().min(1).max(120)
    .refine((value) => value.trim().length > 0, "harness_child_title_required")
    .transform((value) => value.trim()),
  body: z.string().min(1).max(50_000)
    .refine((value) => value.trim().length > 0, "harness_child_body_required")
    .nullable().prefault(null),
  runPrompt: z.string().min(1).max(100_000)
    .refine((value) => value.trim().length > 0, "harness_child_run_prompt_required")
    .nullable().prefault(null),
}).strict()

const AgentConversationHarnessPlanSchema = z.object({
  children: z.array(AgentConversationHarnessPlanChildSchema).min(1).max(8),
}).strict().superRefine((plan, context) => {
  const totalPromptChars = plan.children.reduce(
    (total, child) => total + (child.runPrompt?.length ?? 0),
    0,
  )
  if (totalPromptChars > 200_000) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["children"],
      message: "harness_plan_prompt_budget_exceeded",
    })
  }
})

export type AgentConversationHarnessPlan = z.infer<
  typeof AgentConversationHarnessPlanSchema
>

const AgentConversationHarnessChildStatusSchema = z.enum([
  "planned",
  "conversation_created",
  "running",
  "finished",
  "failed",
  "cancelled",
])

export type AgentConversationHarnessChildStatus = z.infer<
  typeof AgentConversationHarnessChildStatusSchema
>

const AgentConversationHarnessChildSchema = AgentConversationHarnessPlanChildSchema.extend({
  id: z.string().regex(/^cahc_[a-f0-9]{48}$/u),
  index: z.number().int().min(0).max(7),
  operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  status: AgentConversationHarnessChildStatusSchema,
  conversationId: z.string().min(1).max(160).nullable().prefault(null),
  runId: z.string().min(1).max(160).nullable().prefault(null),
  toolCallId: z.string().min(1).max(200).nullable().prefault(null),
  error: z.string().min(1).max(1_000).nullable().prefault(null),
  startedAt: z.string().datetime().nullable().prefault(null),
  completedAt: z.string().datetime().nullable().prefault(null),
}).strict()

type AgentConversationHarnessChild = z.infer<
  typeof AgentConversationHarnessChildSchema
>

const AgentConversationHarnessOperationSchema = z.object({
  id: z.string().regex(/^caho_[a-f0-9]{48}$/u),
  requestId: z.string().min(1).max(200),
  planHash: z.string().regex(/^cahp_[a-f0-9]{48}$/u),
  workspaceId: z.string().min(1),
  sourceConversationId: z.string().min(1).max(160),
  sourceRunId: z.string().min(1).max(160),
  modelId: z.string().min(1).max(160),
  status: z.enum(["pending", "running", "terminal"]),
  children: z.array(AgentConversationHarnessChildSchema).min(1).max(8),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().prefault(null),
}).strict()

export type AgentConversationHarnessOperation = z.infer<
  typeof AgentConversationHarnessOperationSchema
>

const AgentConversationHarnessOperationsSectionSchema = z.object({
  version: z.literal(1),
  operations: z.array(AgentConversationHarnessOperationSchema),
}).strict()

const AgentConversationCoordinationDocumentSchema = z.object({
  workspaceId: z.string().min(1),
  messages: z.array(AgentConversationCoordinationEntrySchema),
  publications: z.array(AgentConversationCoordinationPublicationSchema).prefault([]),
  harnessOperations: AgentConversationHarnessOperationsSectionSchema.prefault({
    version: 1,
    operations: [],
  }),
})

const agentConversationCoordinationLedger = createBoundedJsonLedger<
  AgentConversationCoordinationEntry,
  z.infer<typeof AgentConversationCoordinationDocumentSchema>
>({
  relativePath: ".creator/agent-conversation-coordination.json",
  entrySchema: AgentConversationCoordinationEntrySchema as unknown as ZodType<AgentConversationCoordinationEntry>,
  max: 500,
  dedupKey: (entry) => entry.id,
  retainEntries: retainAgentCoordinationMessages,
  document: {
    schema: AgentConversationCoordinationDocumentSchema as unknown as ZodType<
      z.infer<typeof AgentConversationCoordinationDocumentSchema>
    >,
    getEntries: (document) => document.messages,
    build: ({ workspaceId, entries, previousDocument }) => ({
      workspaceId: workspaceId ?? previousDocument?.workspaceId ?? "legacy:unknown",
      messages: entries,
      publications: previousDocument?.publications ?? [],
      harnessOperations: previousDocument?.harnessOperations ?? {
        version: 1 as const,
        operations: [],
      },
    }),
  },
})

const MAX_COORDINATION_PUBLICATIONS = 200
export const MAX_PENDING_NATIVE_PEER_MESSAGES = 200

/** Keep unacknowledged native messages; reject new work instead of losing it. */
export function retainAgentCoordinationMessages(entries: AgentConversationCoordinationEntry[], max: number) {
  const pending = entries.filter(entry => entry.runtimeDelivery?.state === "pending" || entry.runtimeDelivery?.state === "uncertain")
  if (pending.length > Math.min(max, MAX_PENDING_NATIVE_PEER_MESSAGES)) throw new Error("coordination_pending_capacity")
  const historySlots = max - pending.length
  const history = historySlots > 0
    ? entries.filter(entry => entry.runtimeDelivery?.state !== "pending" && entry.runtimeDelivery?.state !== "uncertain").slice(-historySlots)
    : []
  const retainedIds = new Set([...history, ...pending].map(entry => entry.id))
  return entries.filter(entry => retainedIds.has(entry.id))
}
const MAX_HARNESS_OPERATIONS = 100

export async function beginAgentConversationHarnessOperation(input: {
  workspaceId: string
  sourceConversationId?: string | null
  sourceRunId: string
  retryOfRunId?: string | null
  modelId: string
  requestId: string
  plan: AgentConversationHarnessPlan
  signal?: AbortSignal
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationHarnessOperation> {
  throwIfAborted(input.signal)
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  throwIfAborted(input.signal)
  const sourceConversationId = normalizeConversationId(input.sourceConversationId)
  const sourceRunId = requireHarnessIdentifier(input.sourceRunId, "source_run_id", 160)
  const retryOfRunId = input.retryOfRunId?.trim() || null
  const modelId = requireHarnessIdentifier(input.modelId, "model_id", 160)
  const requestId = requireHarnessIdentifier(input.requestId, "request_id", 200)
  const plan = AgentConversationHarnessPlanSchema.parse(input.plan)
  const planHash = buildHarnessPlanHash(plan)
  const operationId = buildHarnessOperationId({
    workspaceId: workspace.id,
    sourceConversationId,
    requestId,
  })
  let operation: AgentConversationHarnessOperation | null = null

  await agentConversationCoordinationLedger.updateDocument({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    signal: input.signal,
    updater: (document) => {
      throwIfAborted(input.signal)
      const existing = document.harnessOperations.operations.find((entry) =>
        entry.id === operationId)
      if (existing) {
        if (existing.planHash !== planHash) {
          throw new Error(`harness_request_plan_conflict:${requestId}`)
        }
        if (
          existing.sourceConversationId !== sourceConversationId
          || existing.modelId !== modelId
          || (
            existing.sourceRunId !== sourceRunId
            && existing.sourceRunId !== retryOfRunId
          )
        ) {
          throw new Error(`harness_request_owner_conflict:${requestId}`)
        }
        operation = existing
        return document
      }

      const now = new Date().toISOString()
      operation = AgentConversationHarnessOperationSchema.parse({
        id: operationId,
        requestId,
        planHash,
        workspaceId: workspace.id,
        sourceConversationId,
        sourceRunId: retryOfRunId ?? sourceRunId,
        modelId,
        status: "pending",
        children: plan.children.map((child, index) => ({
          ...child,
          id: buildHarnessChildId({ operationId, index }),
          index,
          operationId: buildHarnessChildOperationId({ operationId, index, planHash }),
          status: "planned",
          conversationId: null,
          runId: null,
          toolCallId: null,
          error: null,
          startedAt: null,
          completedAt: null,
        })),
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      })
      return {
        ...document,
        harnessOperations: {
          version: 1,
          operations: retainHarnessOperations([
            ...document.harnessOperations.operations,
            operation,
          ]),
        },
      }
    },
  })

  if (!operation) throw new Error("harness_operation_not_persisted")
  return operation
}

export async function bindAgentConversationHarnessChild(input: {
  workspaceId: string
  operationId: string
  childId: string
  binding: {
    conversationId?: string
    runId?: string
    toolCallId?: string
    status?: AgentConversationHarnessChildStatus
    error?: string | null
  }
  signal?: AbortSignal
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationHarnessOperation> {
  throwIfAborted(input.signal)
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const operationId = requireHarnessIdentifier(input.operationId, "operation_id", 160)
  const childId = requireHarnessIdentifier(input.childId, "child_id", 160)
  let operation: AgentConversationHarnessOperation | null = null

  await agentConversationCoordinationLedger.updateDocument({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    signal: input.signal,
    updater: (document) => {
      throwIfAborted(input.signal)
      const existing = document.harnessOperations.operations.find((entry) =>
        entry.id === operationId)
      if (!existing) throw new Error(`harness_operation_not_found:${operationId}`)
      const child = existing.children.find((entry) => entry.id === childId)
      if (!child) throw new Error(`harness_child_not_found:${childId}`)
      const nextChild = bindHarnessChild(child, input.binding)
      const now = new Date().toISOString()
      const nextChildren = existing.children.map((entry) =>
        entry.id === childId ? nextChild : entry)
      const status = deriveHarnessOperationStatus(nextChildren)
      const updated = AgentConversationHarnessOperationSchema.parse({
        ...existing,
        status,
        children: nextChildren,
        updatedAt: now,
        completedAt: status === "terminal" ? existing.completedAt ?? now : null,
      })
      operation = updated
      return {
        ...document,
        harnessOperations: {
          version: 1,
          operations: document.harnessOperations.operations.map((entry) =>
            entry.id === operationId ? updated : entry),
        },
      }
    },
  })

  if (!operation) throw new Error(`harness_operation_not_found:${operationId}`)
  return operation
}

export async function readAgentConversationHarnessOperation(input: {
  workspaceId: string
  operationId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationHarnessOperation> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const operationId = requireHarnessIdentifier(input.operationId, "operation_id", 160)
  const document = await agentConversationCoordinationLedger.readDocument({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
  })
  const operation = document.harnessOperations.operations.find((entry) =>
    entry.id === operationId)
  if (!operation) throw new Error(`harness_operation_not_found:${operationId}`)
  return operation
}

export async function listAgentConversationHarnessOperations(input: {
  workspaceId: string
  sourceConversationId?: string | null
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationHarnessOperation[]> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const sourceConversationId = normalizeConversationId(input.sourceConversationId)
  const document = await agentConversationCoordinationLedger.readDocument({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
  })
  return document.harnessOperations.operations
    .filter((operation) => operation.sourceConversationId === sourceConversationId)
    .sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
}

export async function beginAgentConversationCoordinationPublication(input: {
  workspaceId: string
  fromConversationId?: string | null
  fromRunId: string
  retryOfRunId?: string | null
  modelId: string
  plan: AgentConversationCoordinationPublicationPlan
  signal?: AbortSignal
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationCoordinationPublication> {
  throwIfAborted(input.signal)
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  throwIfAborted(input.signal)
  const fromConversationId = normalizeConversationId(input.fromConversationId)
  const fromRunId = input.fromRunId.trim()
  const retryOfRunId = input.retryOfRunId?.trim() || null
  const modelId = input.modelId.trim()
  const plan = AgentConversationCoordinationPublicationPlanSchema.parse(input.plan)
  const fingerprint = buildCoordinationPublicationFingerprint({
    workspaceId: workspace.id,
    fromConversationId,
    modelId,
    plan,
  })
  const publicationId = buildCoordinationPublicationId({
    workspaceId: workspace.id,
    fromConversationId,
    fromRunId,
    fingerprint,
  })
  let publication: AgentConversationCoordinationPublication | null = null
  await agentConversationCoordinationLedger.updateDocument({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    signal: input.signal,
    updater: (document) => {
      throwIfAborted(input.signal)
      const sameRun = document.publications.find((entry) => entry.id === publicationId)
      if (sameRun) {
        publication = sameRun
        return document
      }
      const resumable = retryOfRunId
        ? document.publications.find((entry) =>
            entry.status === "pending"
            && entry.fromRunId === retryOfRunId
            && entry.fingerprint === fingerprint
            && entry.fromConversationId === fromConversationId
            && entry.modelId === modelId
            && plansMatch(entry.plan, plan))
        : null
      if (resumable) {
        publication = resumable
        return document
      }
      const now = new Date().toISOString()
      publication = AgentConversationCoordinationPublicationSchema.parse({
        id: publicationId,
        fingerprint,
        workspaceId: workspace.id,
        fromConversationId,
        fromRunId,
        modelId,
        plan,
        status: "pending",
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        deliveredCount: 0,
        createdConversationIds: [],
      })
      return {
        ...document,
        publications: retainCoordinationPublications([
          ...document.publications,
          publication,
        ]),
      }
    },
  })
  if (!publication) {
    throw new Error("codevalanche_native_coordination_publication_not_persisted")
  }
  return publication
}

export async function completeAgentConversationCoordinationPublication(input: {
  workspaceId: string
  publicationId: string
  deliveredCount: number
  createdConversationIds: readonly string[]
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationCoordinationPublication> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  let publication: AgentConversationCoordinationPublication | null = null
  await agentConversationCoordinationLedger.updateDocument({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    updater: (document) => {
      const existing = document.publications.find((entry) => entry.id === input.publicationId)
      if (!existing) {
        throw new Error(`codevalanche_native_coordination_publication_missing:${input.publicationId}`)
      }
      if (existing.status === "completed") {
        publication = existing
        return document
      }
      const now = new Date().toISOString()
      const completed = AgentConversationCoordinationPublicationSchema.parse({
        ...existing,
        status: "completed",
        updatedAt: now,
        completedAt: now,
        deliveredCount: input.deliveredCount,
        createdConversationIds: [...input.createdConversationIds],
      })
      publication = completed
      return {
        ...document,
        publications: document.publications.map((entry) =>
          entry.id === completed.id ? completed : entry),
      }
    },
  })
  if (!publication) {
    throw new Error(`codevalanche_native_coordination_publication_missing:${input.publicationId}`)
  }
  return publication
}

export async function listAgentConversationCoordinationMessages(input: {
  workspaceId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationCoordinationEntry[]> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const entries = await agentConversationCoordinationLedger.read({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
  })
  return entries.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
}

/** Select and acknowledge one inbox page in the same locked ledger write. */
export async function readAgentConversationCoordinationInbox(input: {
  workspaceId: string; conversationId: string; runId: string
  tenantContext?: CodevalancheWorkspaceTenantContext; session?: SessionContext; signal?: AbortSignal
}): Promise<{ conversationId: string; messages: AgentConversationCoordinationEntry[]; total: number }> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, input), conversationId = normalizeConversationId(input.conversationId)
  let messages: AgentConversationCoordinationEntry[] = [], total = 0
  await agentConversationCoordinationLedger.update({
    workspaceId: workspace.id, workspaceRoot: workspace.rootDir, signal: input.signal,
    updater: entries => {
      const addressed = entries.filter(entry => entry.toConversationId === conversationId); total = addressed.length
      const oldestFirst = (left: AgentConversationCoordinationEntry, right: AgentConversationCoordinationEntry) => left.createdAt.localeCompare(right.createdAt)
      const pending = addressed.filter(entry => entry.runtimeDelivery?.state === "pending").sort(oldestFirst),
        uncertain = addressed.filter(entry => entry.runtimeDelivery?.state === "uncertain").sort(oldestFirst)
      const history = addressed.filter(entry => entry.runtimeDelivery?.state !== "pending" && entry.runtimeDelivery?.state !== "uncertain").slice(-30)
      const selected = [...pending, ...uncertain, ...history].slice(0, 30)
      const acknowledged = new Map(selected.filter(entry => entry.runtimeDelivery?.state === "pending" || entry.runtimeDelivery?.state === "uncertain")
        .map(entry => [entry.id, { ...entry, runtimeDelivery: { state: "accepted" as const, runId: input.runId, via: "inbox" as const, updatedAt: new Date().toISOString() } }]))
      messages = selected.map(entry => acknowledged.get(entry.id) ?? entry); return entries.map(entry => acknowledged.get(entry.id) ?? entry)
    },
  })
  return { conversationId, messages, total }
}

export async function deliverAgentConversationCoordinationMessages(input: {
  workspaceId: string
  fromConversationId?: string | null
  fromRunId: string
  fromDriverRunId?: string | null
  modelId: string
  messages: readonly AgentConversationCoordinationDraft[]
  publicationId?: string | null
  nativeDelivery?: boolean
  /** Also leave the "To <title>" line in the sender's own chat (peer messaging, 30 Oct 2026). */
  senderLine?: boolean
  signal?: AbortSignal
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<AgentConversationCoordinationEntry[]> {
  throwIfAborted(input.signal)
  if (input.messages.length === 0) return []
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  throwIfAborted(input.signal)
  const fromConversationId = normalizeConversationId(input.fromConversationId)
  const conversations = await listWorkspaceConversations({
    workspaceId: workspace.id,
    archived: "exclude",
    tenantContext: input.tenantContext,
    session: input.session,
  })
  throwIfAborted(input.signal)
  const validConversationIds = new Set(conversations.map((conversation) => conversation.id))
  const fromConversation = conversations.find((conversation) => conversation.id === fromConversationId)
  const now = new Date().toISOString()
  const delivered: AgentConversationCoordinationEntry[] = []

  for (const [index, draft] of input.messages.entries()) {
    const parsed = AgentConversationCoordinationDraftSchema.parse(draft)
    const toConversationId = normalizeConversationId(parsed.toConversationId)
    if (toConversationId === fromConversationId || !validConversationIds.has(toConversationId)) {
      continue
    }
    const entry: AgentConversationCoordinationEntry = {
      id: buildCoordinationEntryId({
        workspaceId: workspace.id,
        fromRunId: input.fromRunId,
        publicationId: input.publicationId,
        index,
        fromConversationId,
        toConversationId,
        body: parsed.body,
      }),
      workspaceId: workspace.id,
      fromConversationId,
      toConversationId,
      fromRunId: input.fromRunId,
      fromDriverRunId: input.fromDriverRunId?.trim() || null,
      modelId: input.modelId,
      body: parsed.body,
      createdAt: now,
      deliveredAt: now,
      ...(input.nativeDelivery ? { runtimeDelivery: { state: "pending" as const, runId: null, via: null, updatedAt: now } } : {}),
    }
    delivered.push(entry)
  }

  if (delivered.length === 0) return []

  await agentConversationCoordinationLedger.update({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    signal: input.signal,
    updater: (existing) => {
      throwIfAborted(input.signal)
      const existingIds = new Set(existing.map(entry => entry.id))
      return [...existing, ...delivered.filter(entry => !existingIds.has(entry.id))]
    },
  })

  for (const entry of delivered) {
    await appendWorkspaceConversationMessages({
      workspaceId: workspace.id,
      conversationId: entry.toConversationId,
      messages: [{
        id: `agent-coordination:${entry.id}`,
        conversationId: entry.toConversationId,
        role: "assistant",
        title: "Agent coordination message",
        body: [
          `From ${fromConversation?.title || "another conversation"} (${entry.fromConversationId}), run ${entry.fromRunId}:`,
          "",
          entry.body,
        ].join("\n"),
        createdAt: entry.deliveredAt,
        modelId: entry.modelId,
        runId: null,
      }],
      tenantContext: input.tenantContext,
      session: input.session,
    })
    // The same message, seen from the side that sent it: one line in each chat.
    if (input.senderLine && fromConversation) {
      const toConversation = conversations.find((conversation) => conversation.id === entry.toConversationId)
      await appendWorkspaceConversationMessages({
        workspaceId: workspace.id,
        conversationId: entry.fromConversationId,
        messages: [{
          id: `${AGENT_COORDINATION_SENT_ENTRY_PREFIX}${entry.id}`,
          conversationId: entry.fromConversationId,
          role: "assistant",
          title: "Agent coordination message",
          body: [
            `To ${toConversation?.title || "another conversation"} (${entry.toConversationId}), run ${entry.fromRunId}:`,
            "",
            entry.body,
          ].join("\n"),
          createdAt: entry.deliveredAt,
          modelId: entry.modelId,
          runId: null,
        }],
        tenantContext: input.tenantContext,
        session: input.session,
      })
    }
  }

  return delivered
}

/** The id of the line a sent message leaves in its sender's chat; still an `agent-coordination:` row. */
export const AGENT_COORDINATION_SENT_ENTRY_PREFIX = "agent-coordination:sent:"

export function buildCoordinationEntryId(input: {
  workspaceId: string
  fromRunId: string
  publicationId?: string | null
  index: number
  fromConversationId: string
  toConversationId: string
  body: string
}) {
  const digest = createHash("sha256")
    .update(JSON.stringify(input.publicationId?.trim()
      ? {
          workspaceId: input.workspaceId,
          publicationId: input.publicationId.trim(),
          index: input.index,
          fromConversationId: input.fromConversationId,
          toConversationId: input.toConversationId,
          body: input.body,
        }
      : input))
    .digest("hex")
    .slice(0, 32)
  return `cacc_${digest}`
}

function buildCoordinationPublicationFingerprint(input: {
  workspaceId: string
  fromConversationId: string
  modelId: string
  plan: AgentConversationCoordinationPublicationPlan
}) {
  return `capf_${createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 48)}`
}

function buildCoordinationPublicationId(input: {
  workspaceId: string
  fromConversationId: string
  fromRunId: string
  fingerprint: string
}) {
  return `cap_${createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 48)}`
}

function plansMatch(
  left: AgentConversationCoordinationPublicationPlan,
  right: AgentConversationCoordinationPublicationPlan,
) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function retainCoordinationPublications(
  publications: AgentConversationCoordinationPublication[],
) {
  const pending = publications.filter((publication) => publication.status === "pending")
  if (pending.length > MAX_COORDINATION_PUBLICATIONS) {
    throw new Error(
      `codevalanche_native_coordination_pending_publication_capacity:${MAX_COORDINATION_PUBLICATIONS}:explicit_recovery_required`,
    )
  }
  const completedCapacity = MAX_COORDINATION_PUBLICATIONS - pending.length
  const completed = completedCapacity === 0
    ? []
    : publications
        .filter((publication) => publication.status === "completed")
        .slice(-completedCapacity)
  const retainedIds = new Set([...pending, ...completed].map((publication) => publication.id))
  return publications.filter((publication) => retainedIds.has(publication.id))
}

function buildHarnessPlanHash(plan: AgentConversationHarnessPlan) {
  return `cahp_${createHash("sha256")
    .update(JSON.stringify(plan))
    .digest("hex")
    .slice(0, 48)}`
}

function buildHarnessOperationId(input: {
  workspaceId: string
  sourceConversationId: string
  requestId: string
}) {
  return `caho_${createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 48)}`
}

function buildHarnessChildId(input: {
  operationId: string
  index: number
}) {
  return `cahc_${createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 48)}`
}

function buildHarnessChildOperationId(input: {
  operationId: string
  index: number
  planHash: string
}) {
  return createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
}

function requireHarnessIdentifier(value: string, field: string, max: number) {
  const normalized = value.trim()
  if (!normalized || normalized.length > max) {
    throw new Error(`harness_${field}_invalid`)
  }
  return normalized
}

function bindHarnessChild(
  child: AgentConversationHarnessChild,
  binding: {
    conversationId?: string
    runId?: string
    toolCallId?: string
    status?: AgentConversationHarnessChildStatus
    error?: string | null
  },
) {
  const status = binding.status
    ? AgentConversationHarnessChildStatusSchema.parse(binding.status)
    : child.status
  assertHarnessChildStatusTransition(child.status, status)
  const now = new Date().toISOString()
  return AgentConversationHarnessChildSchema.parse({
    ...child,
    conversationId: bindHarnessChildIdentifier({
      current: child.conversationId,
      next: binding.conversationId,
      field: "conversationId",
      max: 160,
    }),
    runId: bindHarnessChildIdentifier({
      current: child.runId,
      next: binding.runId,
      field: "runId",
      max: 160,
    }),
    toolCallId: bindHarnessChildIdentifier({
      current: child.toolCallId,
      next: binding.toolCallId,
      field: "toolCallId",
      max: 200,
    }),
    status,
    error: binding.error === undefined
      ? child.error
      : binding.error === null
        ? null
        : requireHarnessIdentifier(binding.error, "child_error", 1_000),
    startedAt: status === "running" && !child.startedAt ? now : child.startedAt,
    completedAt: isHarnessChildTerminal(status)
      ? child.completedAt ?? now
      : child.completedAt,
  })
}

function bindHarnessChildIdentifier(input: {
  current: string | null
  next?: string
  field: "conversationId" | "runId" | "toolCallId"
  max: number
}) {
  if (input.next === undefined) return input.current
  const next = requireHarnessIdentifier(input.next, `child_${input.field}`, input.max)
  if (input.current && input.current !== next) {
    throw new Error(`harness_child_binding_conflict:${input.field}`)
  }
  return next
}

function assertHarnessChildStatusTransition(
  current: AgentConversationHarnessChildStatus,
  next: AgentConversationHarnessChildStatus,
) {
  if (current === next) return
  if (isHarnessChildTerminal(current)) {
    throw new Error(`harness_child_status_conflict:${current}:${next}`)
  }
  const ranks: Record<AgentConversationHarnessChildStatus, number> = {
    planned: 0,
    conversation_created: 1,
    running: 2,
    finished: 3,
    failed: 3,
    cancelled: 3,
  }
  if (ranks[next] < ranks[current]) {
    throw new Error(`harness_child_status_conflict:${current}:${next}`)
  }
}

function isHarnessChildTerminal(status: AgentConversationHarnessChildStatus) {
  return status === "finished" || status === "failed" || status === "cancelled"
}

function deriveHarnessOperationStatus(
  children: readonly AgentConversationHarnessChild[],
): AgentConversationHarnessOperation["status"] {
  if (children.every((child) => isHarnessChildTerminal(child.status))) return "terminal"
  if (children.every((child) => child.status === "planned")) return "pending"
  return "running"
}

function retainHarnessOperations(operations: AgentConversationHarnessOperation[]) {
  const active = operations.filter((operation) => operation.status !== "terminal")
  if (active.length > MAX_HARNESS_OPERATIONS) {
    throw new Error(
      `harness_pending_operation_capacity:${MAX_HARNESS_OPERATIONS}:explicit_recovery_required`,
    )
  }
  const terminalCapacity = MAX_HARNESS_OPERATIONS - active.length
  const terminal = terminalCapacity === 0
    ? []
    : operations.filter((operation) => operation.status === "terminal").slice(-terminalCapacity)
  const retainedIds = new Set([...active, ...terminal].map((operation) => operation.id))
  return operations.filter((operation) => retainedIds.has(operation.id))
}
