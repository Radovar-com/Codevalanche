import { z } from "zod"
import { normalizeCodevalancheNativePermission, type CodevalancheNativePermission } from "../ai/codevalancheNativePermission.ts"
import type { StudioRequestResult } from "../client-runtime/studioRequest.ts"
import { unknownRows } from "../core/replyRows.ts"
import {
  automationWriteStatus, ChangeCheckWire, firstRetryAttempt,
  AcceptedReply, CancelledReply, CheckedReply, DeclinedReply, DeletedReply, EntryReply, EvidenceReply,
  HeartbeatReply, HistoryReply, ItemReply, LaunchedReply, OwnerReply, OwnershipReply, PageReply, PendingReply,
  RefusedReply, SavedReply,
  AutomationWire, historyDefault, historyMaximum, MisfireWire, ownershipDepth, RetryWire, RunOutcomeWire, ScheduleWire, TriggerFiredWire,
  WatchResultWire, WatchWire,
} from "../generated/contracts/workspace-routes/automation-reads.ts"
import { AUTOMATION_OWNERSHIP_PROJECTS } from "../generated/contracts/wire-constants/wire-constants.ts"

// A narrower field must still be one the engine declares: a renamed one stops the type check.
type Of<Reply extends z.ZodObject> = Partial<Record<keyof Reply["shape"], z.ZodType>>
const text = z.string()
const id = text.refine(value => value.trim().length > 0)
const date = text.refine(value => Number.isFinite(Date.parse(value)))
const count = z.number().int().nonnegative()
const flag = z.boolean()
const absent = z.never().optional()
const noErrors = { error: absent, code: absent, errorCode: absent, errorInfo: absent,
  status: absent, statusCode: absent }
// Older transport errors can lack the domain's negative flag.
const error = RefusedReply.strip().partial({ ok: true })
const succeeded = (result: StudioRequestResult) => result.ok && result.status === automationWriteStatus
const failure = (result: StudioRequestResult) => {
  const stated = error.safeParse(result.body).data?.error
  if (stated) return { ok: false as const, error: stated }
  if (result.status !== null && (!result.body || typeof result.body !== "object")) {
    return { ok: false as const, error: "invalid_response_" + result.status }
  }
  return { ok: false as const }
}
const unique = (values: string[]) => new Set(values).size === values.length

const kind = z.enum(["agent", "thread_retention"])
const mode = z.enum(["local", "worktree"])
const trigger = z.discriminatedUnion("type", [
  z.object({ type: z.literal("manual") }),
  z.object({ type: z.literal("schedule"), preset: ScheduleWire, weekday: count.min(1).max(7).optional(),
    time: text.regex(/^(?:[01]?\d|2[0-3])(?::[0-5]\d)?$/u).optional() }),
])
const permission = z.custom<CodevalancheNativePermission>(value => normalizeCodevalancheNativePermission(value) !== null).nullish()
const definition = z.object({
  automationId: id, revision: count.positive(), digest: id, name: text, instructions: text, modelId: text,
  connectionId: text.nullish(), harnessId: text.nullish(), reasoningEffort: text.nullish(),
  nativePermission: permission, kind: kind.optional(), runMode: mode, trigger, retryPolicy: RetryWire,
  misfirePolicy: MisfireWire, watchFile: text.optional(),
})
const watch = WatchWire.extend({
  file: id, pendingId: id.optional(), declined: flag.optional(),
  result: WatchResultWire.extend({ checkedAt: date } satisfies Of<typeof WatchResultWire>).optional(),
} satisfies Of<typeof WatchWire>)
const automation = AutomationWire.extend({
  id, workspaceId: id, workspaceRoot: id, executionLocality: z.enum(["local", "cloud"]), kind, runMode: mode,
  trigger, watch: watch.optional(), nativePermission: permission,
} satisfies Of<typeof AutomationWire>)
// The engine checks the first eight members of a stored run and passes the rest on as they were
// written, maybe by an older version. A damaged optional member is left out; the run stays visible.
const kept = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined)
const run = z.object({
  runId: id, automationId: id, triggerFired: TriggerFiredWire, startedAt: id, mode,
  outcome: RunOutcomeWire,
  findings: z.array(z.object({ id, title: text, severity: z.enum(["high", "medium", "low", "info"]),
    path: kept(text), detail: kept(text) })), changedPaths: z.array(text),
  conversationId: kept(id), finishedAt: kept(date), admissionState: kept(z.enum(["pending", "admitted"])), worktreePath: kept(text),
  skipReason: kept(z.enum(["computer_asleep", "previous_run_running", "another_automation_running", "app_closed", "cooldown_active"])),
  scheduledFor: kept(date), interruptedByRestart: kept(flag), changeReviewId: kept(id),
  changeCheck: kept(ChangeCheckWire), recoveryUnconfirmed: kept(flag),
  cancelRequestedAt: kept(date), canceledAt: kept(date), cancelEscalated: kept(flag),
  definition: kept(definition), attempt: kept(count.positive()), rootRunId: kept(id), retryOfRunId: kept(id),
  deliveryResolution: kept(z.enum(["source_succeeded", "source_waiting_review"])),
  retryScheduledFor: kept(date), retryAttemptsExhausted: kept(flag), manualRetry: kept(flag),
  agentRunId: kept(id), summary: kept(text), error: kept(text), pendingDiffApprovalId: kept(id),
  stopDecision: kept(z.union([z.object({ decision: z.literal("invalid") }),
    z.object({ decision: z.enum(["continue", "stop"]), reason: text })])),
  retentionUndoReceipt: kept(z.object({ expiresAt: date, archived: z.array(z.object({ threadId: id, updatedAt: date })) })),
  nativeAuthority: kept(z.object({ authorityId: id })), nativeDelivery: kept(z.object({ deliveryId: id })),
  nativeRoot: kept(z.object({ rootOccurrenceId: id })), nativeProjections: kept(z.array(z.object({ projectionId: id }))),
  resolvedModelId: kept(text),
})

const diagnostic = z.object({ code: text, at: text })
const evidence = z.array(EvidenceReply.strip().extend({
  runId: id.nullable(), operation: z.enum(["record", "read", "cleanup"]),
  code: z.enum(["success_evidence_capacity", "success_evidence_corrupt", "success_evidence_io",
    "success_evidence_diagnostics_capacity", "success_evidence_store_unconfirmed"]),
} satisfies Of<typeof EvidenceReply>))
const health = z.object({
  schedulerAlive: flag, lastTickAt: date.nullable(), lastTickFired: count, lastTickSkipped: count,
  lastTickError: diagnostic.extend({ resumeAt: date.optional() }).nullish(),
  automationErrors: z.array(diagnostic.extend({ automationId: id, workspaceRoot: id })).optional(),
  evidenceErrors: evidence.optional(), runningCount: count, runningRunIds: z.array(id),
}).refine(value => value.runningCount === value.runningRunIds.length && unique(value.runningRunIds))
const heartbeat = HeartbeatReply.strip().partial({ backgroundScheduler: true }).extend({ ...noErrors, health } satisfies Of<typeof HeartbeatReply>)
export function readAutomationHealth(result: StudioRequestResult) {
  const body = succeeded(result) && heartbeat.safeParse(result.body).data
  return body ? { ok: body.ok, health: body.health } : { ok: false, health: null }
}

const pending = PendingReply.strip().extend({ runId: id, attempt: count.positive(), at: text } satisfies Of<typeof PendingReply>)
const item = ItemReply.strip().extend({
  automation, nextRunAt: date.nullable(), runningRunId: id.nullable(),
  admissionPending: flag.optional(), recoveryUnconfirmed: flag.optional(),
  lastRun: run.nullable(), currentAttempt: count.positive(), pendingRetry: pending.nullable(),
  cooldownUntil: date.nullable(), schedulerError: diagnostic.nullish(), evidenceErrors: evidence.optional(),
} satisfies Of<typeof ItemReply>).refine(value => value.running === (value.runningRunId !== null) &&
  (!value.lastRun || (value.lastRun.automationId === value.automation.id && value.lastRun.outcome !== "running")))
const page = PageReply.strip().partial({ timeZone: true }).extend({
  ...noErrors, workspaceRoot: id.optional(), items: unknownRows, health: health.nullish(),
} satisfies Of<typeof PageReply>)
// The engine resolves the folder and answers with the registered spelling. A stored automation can
// still name the folder or the project it was made in, so neither is compared with the request.
export function readAutomationList(result: StudioRequestResult) {
  const body = succeeded(result) && page.safeParse(result.body).data
  const items = body ? readRows(item, body.items) : []
  if (!body || (body.items.length && !items.length) || !unique(items.map(row => row.automation.id))) return { ...failure(result), items: [] }
  // A hidden automation can still run: the screen says that the list is not whole.
  return { ...body, items, ...(items.length < body.items.length ? { incomplete: true } : {}) }
}

const note = z.object({
  projectionId: id, authorityId: id, automationId: id, scheduledForMs: z.number().int(), occurredAtMs: z.number().int(),
  skipReason: z.enum(["previous_run_running", "misfire_policy", "cooldown"]), disposition: z.enum(["deferred", "skipped"]),
}).refine(value => (value.skipReason === "previous_run_running") === (value.disposition === "deferred"))
// One row that cannot be read hides itself, never the rows saved beside it.
function readRows<T>(schema: z.ZodType<T>, rows: readonly unknown[]): T[] {
  return rows.flatMap(row => schema.safeParse(row).data ?? [])
}
// Decode the two independent ledgers separately so a broken note cannot erase a run.
const history = HistoryReply.strip().extend({ ...noErrors, runs: unknownRows, occurrences: z.unknown() } satisfies Of<typeof HistoryReply>)
export function readAutomationHistory(result: StudioRequestResult, input: { automationId?: string; limit?: number }) {
  const body = succeeded(result) && history.safeParse(result.body).data
  const limit = Math.max(1, Math.min(historyMaximum, input.limit || historyDefault))
  const filter = input.automationId?.trim()
  const runs = body ? readRows(run, body.runs) : []
  if (!body || body.runs.length > limit || (body.runs.length && !runs.length) || !unique(runs.map(row => row.runId)) ||
      runs.some(row => filter && row.automationId !== filter)) return { ...failure(result), runs: [], occurrences: [] }
  const saved = unknownRows.safeParse(body.occurrences).data
  const notes = saved ? readRows(note, saved) : []
  if (!saved || body.occurrencesError !== undefined || saved.length > limit || (saved.length && !notes.length) ||
      !unique(notes.map(row => row.projectionId)) || notes.some(row => filter && row.automationId !== filter)) {
    return { ok: false, error: body.occurrencesError, runs, occurrences: [] }
  }
  // A run that failed may be the one hidden: the screen says that the history is not whole.
  const incomplete = runs.length < body.runs.length || notes.length < saved.length
  return { ok: true, runs, occurrences: notes, ...(incomplete ? { incomplete } : {}) }
}

const ownership = OwnershipReply.strip().extend({
  ...noErrors, workspaces: z.array(z.unknown()).max(AUTOMATION_OWNERSHIP_PROJECTS),
} satisfies Of<typeof OwnershipReply>)
const workspace = z.object({ workspaceId: id })
const owner = OwnerReply.strip().extend({ ...noErrors, workspaceId: id, workspaceRoot: id.optional(),
  runs: z.array(EntryReply.strip().extend({
    automationId: id, conversationId: kept(id), kind: kept(kind),
  } satisfies Of<typeof EntryReply>)).max(ownershipDepth),
} satisfies Of<typeof OwnerReply>)
export function readAutomationOwnership(result: StudioRequestResult, requested: readonly { id: string; rootDir: string }[]) {
  const entries = new Map<string, z.infer<typeof owner>["runs"] | null>()
  const batch = succeeded(result) && ownership.safeParse(result.body).data
  if (!batch) return entries
  const roots = new Map(requested.map(project => [project.id, project.rootDir]))
  for (const raw of batch.workspaces) {
    const key = workspace.safeParse(raw).data?.workspaceId
    if (!key || !roots.has(key)) continue
    const row = owner.safeParse(raw).data
    entries.set(key, !entries.has(key) && row && (!row.workspaceRoot || row.workspaceRoot === roots.get(key)) ? row.runs : null)
  }
  return entries
}

const saved = SavedReply.strip().extend({ ...noErrors, automation } satisfies Of<typeof SavedReply>)
const receipt = DeclinedReply.extend({ runId: id } satisfies Of<typeof DeclinedReply>)
const cancelled = CancelledReply.extend({ runId: id } satisfies Of<typeof CancelledReply>)
const launched = LaunchedReply.extend({ runId: id, conversationId: id.nullable() } satisfies Of<typeof LaunchedReply>)
const checked = CheckedReply.extend({ runId: id, changeCheck: ChangeCheckWire } satisfies Of<typeof CheckedReply>)
const approved = AcceptedReply.extend({ runId: id, conversationId: id.nullable(), attempt: count.positive() } satisfies Of<typeof AcceptedReply>)
const retried = approved.extend({ attempt: count.min(firstRetryAttempt) })
const runKey = (value: string) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")

export function readAutomationWrite<T extends { ok: true }>(result: StudioRequestResult, decode: (body: unknown) => T | undefined) {
  if (succeeded(result)) {
    const reply = decode(result.body)
    if (reply) return reply
  }
  return failure(result)
}

export function readAutomationSaved(body: unknown, expected: { id?: string; enabled?: boolean }) {
  const page = saved.safeParse(body).data
  if (!page) return undefined
  const value = page.automation
  if ((expected.id !== undefined && value.id !== expected.id) ||
      (expected.enabled !== undefined && value.enabled !== expected.enabled)) return undefined
  return page
}

export const readAutomationDeleted = (body: unknown) => DeletedReply.safeParse(body).data

export function readAutomationStarted(body: unknown, decision?: { id: string; allow: boolean }) {
  if (decision && !decision.allow) {
    const reply = receipt.safeParse(body).data
    return reply?.runId === decision.id ? reply : undefined
  }
  if (!decision) {
    const local = checked.safeParse(body).data
    if (local) return local
  }
  const reply = (decision ? approved : launched).safeParse(body).data
  if (!reply || reply.runId === decision?.id) return undefined
  return { ok: true as const, runId: reply.runId, ...(reply.conversationId ? { conversationId: reply.conversationId } : {}) }
}

export function readAutomationCancelled(body: unknown, runId: string) {
  const reply = cancelled.safeParse(body).data
  return reply?.runId === runKey(runId) ? reply : undefined
}

export function readAutomationRetried(body: unknown, runId: string) {
  const reply = retried.safeParse(body).data
  return reply && reply.runId !== runKey(runId) ? reply : undefined
}
