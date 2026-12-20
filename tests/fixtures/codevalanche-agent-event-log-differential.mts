/**
 * Differential checking of the incremental run-log validator (lane C9,
 * 25 Sep 2026), and the journals it is checked on.
 *
 * The durable store no longer validates `[...every event of the run, event]`
 * on each append: it keeps the validator's fold of the run and asks
 * `validateNextCodevalancheAgentEvent`. The claim is that nothing observable
 * moved -- the same appends accepted, the same refused, the same error list in
 * the same order, the same exception where the whole-log check throws. The
 * checks here compare the two answers prefix by prefix. The whole-log
 * validator is a parameter so a proof run can plug in an older copy of it.
 *
 * The journals: the journal fuzzer's legacy runs, runs written by the real run
 * owner (operation envelopes, restarts, approvals, streamed output, budgets,
 * cancels), and both after one to three kinds of damage -- gaps, duplicates,
 * swaps, foreign or late events, a second start, a terminal in the middle,
 * orphan tool/approval/evidence/question events, unknown kinds, bad payloads,
 * tampered envelopes.
 */
import assert from "node:assert/strict"

import {
  advanceCodevalancheAgentEventLogValidationState,
  createCodevalancheAgentEventLogValidationState,
  foldCodevalancheAgentEventLogValidationState,
  validateCodevalancheAgentEventLog,
  validateNextCodevalancheAgentEvent,
  type CodevalancheAgentEventLogValidationState,
} from "../../lib/agent/codevalancheAgentEventLogValidation.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
  type CodevalancheAgentProviderExecutor,
  type CodevalancheAgentRunOwner,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { CODEVALANCHE_AGENT_EVENT_KINDS } from "../../lib/agent/codevalancheAgentEventKinds.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createJournalRng,
  generateJournalScenario,
  renderJournalScenario,
  type JournalRng,
} from "./codevalanche-agent-journal-fuzzer.mts"

export type Verdict = { ok: boolean; errors: string[] } | { threw: string }

export type WholeLogValidator = (events: readonly CodevalancheAgentEvent[]) => { ok: boolean; errors: string[] }

export function verdictOf(read: () => { ok: boolean; errors: string[] }): Verdict {
  try {
    const verdict = read()
    return { ok: verdict.ok, errors: [...verdict.errors] }
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : `non-error: ${String(error)}` }
  }
}

export function isAccepted(verdict: Verdict): boolean {
  return "ok" in verdict && verdict.ok
}

/** Every field of the fold, in a form two folds can be compared by. */
export function dumpValidationState(state: CodevalancheAgentEventLogValidationState): string {
  assert.equal(state.undo, null, "a step left its undo log on the fold")
  return JSON.stringify({
    cursor: state.cursor,
    errors: state.errors,
    lifecycleDiagnostics: state.lifecycleDiagnostics,
    runIds: [...state.runIds],
    toolLifecycle: [...state.toolLifecycle],
    toolRequestsById: [...state.toolRequestsById],
    approvalRequestsById: [...state.approvalRequestsById],
    toolOperationById: [...state.toolOperationById],
    toolOperationModeById: [...state.toolOperationModeById],
  }, (_key, value: unknown) => {
    if (value === undefined) return "<undefined>"
    if (typeof value === "number" && !Number.isFinite(value)) return `<number:${value}>`
    return value
  })
}

/** The event as the journal holds it: its line, parsed back. */
export function writtenForm(event: CodevalancheAgentEvent): CodevalancheAgentEvent {
  return JSON.parse(JSON.stringify(event)) as CodevalancheAgentEvent
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

export type DifferentialTally = {
  journals: number
  verdicts: number
  trials: number
  refused: number
  threw: number
  codes: Map<string, number>
}

export function createDifferentialTally(): DifferentialTally {
  return { journals: 0, verdicts: 0, trials: 0, refused: 0, threw: 0, codes: new Map() }
}

function count(tally: DifferentialTally, verdict: Verdict): void {
  tally.verdicts += 1
  if ("threw" in verdict) {
    tally.threw += 1
    return
  }
  if (!verdict.ok) tally.refused += 1
  for (const error of verdict.errors) {
    const code = error.split(":")[0] as string
    tally.codes.set(code, (tally.codes.get(code) ?? 0) + 1)
  }
}

function where(label: string, position: number, events: readonly CodevalancheAgentEvent[]): string {
  const around = events.slice(Math.max(0, position - 3), position + 1)
    .map((event) => `${String(event?.seq)}:${String(event?.kind)}`)
    .join(" ")
  return `${label} at event ${position + 1}/${events.length} (… ${around})`
}

/**
 * A trial must answer what the whole-log check answers for the folded events
 * plus the candidate, and leave the fold exactly as it found it -- accepted,
 * refused or thrown.
 */
function checkTrial(
  wholeLog: WholeLogValidator,
  state: CodevalancheAgentEventLogValidationState,
  folded: readonly CodevalancheAgentEvent[],
  candidate: CodevalancheAgentEvent,
  tally: DifferentialTally,
  context: string,
): Verdict {
  const before = dumpValidationState(state)
  const expected = verdictOf(() => wholeLog([...folded, candidate]))
  const actual = verdictOf(() => validateNextCodevalancheAgentEvent(state, candidate))
  assert.deepEqual(actual, expected, `incremental verdict differs from the whole-log verdict: ${context}`)
  assert.equal(dumpValidationState(state), before, `a trial moved the fold: ${context}`)
  tally.trials += 1
  count(tally, expected)
  return expected
}

/**
 * THE LOG AS WRITTEN, whatever it holds. Every event is folded in -- as a
 * journal written before a rule existed, or by another writer, would be -- and
 * at every prefix the incremental verdict for the next event must be the
 * whole-log verdict. Where folding an event throws, the whole-log check throws
 * for every longer prefix too; the store then has no fold and folds the run
 * from its events at every append, which is compared instead.
 */
export function checkEveryPrefix(
  events: readonly CodevalancheAgentEvent[],
  rng: JournalRng,
  tally: DifferentialTally,
  label: string,
  wholeLog: WholeLogValidator = validateCodevalancheAgentEventLog,
): void {
  tally.journals += 1
  let state: CodevalancheAgentEventLogValidationState | null = createCodevalancheAgentEventLogValidationState()
  for (let position = 0; position < events.length; position += 1) {
    const folded = events.slice(0, position)
    const next = events[position] as CodevalancheAgentEvent
    const context = where(label, position, events)
    if (!state) {
      const expected = verdictOf(() => wholeLog([...folded, next]))
      const actual = verdictOf(() => validateNextCodevalancheAgentEvent(foldCodevalancheAgentEventLogValidationState(folded), next))
      assert.deepEqual(actual, expected, `after a throwing event: ${context}`)
      count(tally, expected)
      continue
    }
    for (const candidate of trialCandidates(rng, events, position)) {
      checkTrial(wholeLog, state, folded, candidate, tally, `${context} (trial)`)
    }
    checkTrial(wholeLog, state, folded, next, tally, context)
    const before = dumpValidationState(state)
    try {
      advanceCodevalancheAgentEventLogValidationState(state, next)
    } catch {
      assert.equal(dumpValidationState(state), before, `a fold step that threw moved the fold: ${context}`)
      state = null
      continue
    }
    if (position < 48 || rng.chance(0.08) || position === events.length - 1) {
      assert.equal(
        dumpValidationState(state),
        dumpValidationState(foldCodevalancheAgentEventLogValidationState(events.slice(0, position + 1))),
        `the fold moved one event at a time is not the fold built from the first event: ${context}`,
      )
    }
  }
}

/**
 * THE STORE'S LOOP. Each candidate is offered as an append; an accepted one is
 * folded in as it would be WRITTEN (its JSON), a refused one is not. The
 * verdict must be the whole-log verdict over what was written plus the
 * candidate -- which is what the store computed before lane C9.
 */
export function checkAppendLoop(
  candidates: readonly CodevalancheAgentEvent[],
  rng: JournalRng,
  tally: DifferentialTally,
  label: string,
  wholeLog: WholeLogValidator = validateCodevalancheAgentEventLog,
): void {
  tally.journals += 1
  const written: CodevalancheAgentEvent[] = []
  const state = createCodevalancheAgentEventLogValidationState()
  for (let position = 0; position < candidates.length; position += 1) {
    const candidate = candidates[position] as CodevalancheAgentEvent
    const context = where(`${label} (append loop)`, position, candidates)
    if (rng.chance(0.25)) {
      for (const extra of trialCandidates(rng, candidates, position)) {
        checkTrial(wholeLog, state, written, extra, tally, `${context} (trial)`)
      }
    }
    const verdict = checkTrial(wholeLog, state, written, candidate, tally, context)
    if (!isAccepted(verdict)) continue
    const line = writtenForm(candidate)
    written.push(line)
    advanceCodevalancheAgentEventLogValidationState(state, line)
  }
  assert.equal(
    dumpValidationState(state),
    dumpValidationState(foldCodevalancheAgentEventLogValidationState(written)),
    `${label}: the store's fold is not the fold of what it wrote`,
  )
}

// ---------------------------------------------------------------------------
// Journals.

export const RUNTIME_A = { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "11111111-1111-4111-8111-111111111111" } as const
export const RUNTIME_B = { ownerId: "codevalanche-agent-run-owner", runtimeInstanceId: "22222222-2222-4222-8222-222222222222" } as const

export function legacyJournal(seed: number): CodevalancheAgentEvent[] {
  return renderJournalScenario(generateJournalScenario(createJournalRng(seed), { maxSteps: 10 })).events
}

/**
 * A run with operation envelopes on every tool event, written by the REAL run
 * owner (restarts, approvals, streamed output, budgets, cancels) through a
 * store that validates every append -- so every journal it returns is one the
 * owner can produce and the gate accepts.
 */
export async function ownerJournal(seed: number): Promise<CodevalancheAgentEvent[]> {
  const rng = createJournalRng(seed)
  const store = createInMemoryCodevalancheAgentEventStore()
  let tick = 0
  const now = () => new Date(Date.UTC(2026, 8, 25, 9, 0, 0) + (tick++) * 1000).toISOString()
  let ids = 0
  const newId = (prefix: string) => `${prefix}_${++ids}`
  const providers: Record<string, CodevalancheAgentProviderExecutor> = {
    read: {
      id: "read",
      transport: "in_process",
      async execute() {
        return rng.chance(0.8)
          ? { ok: true, output: { content: "hello" } }
          : { ok: false, error: { code: rng.pick(["provider_timeout", "operation_cancelled", "tool_failed", "permission_not_granted"]), message: "no" } }
      },
      async executeStreaming(_request, emit) {
        emit.started()
        for (let chunk = 0, chunks = rng.int(0, 5); chunk < chunks; chunk += 1) {
          if (rng.chance(0.8)) emit.stdout(`chunk ${chunk}\n`)
          else emit.stderr(`warn ${chunk}\n`)
        }
        if (rng.chance(0.3)) emit.exited(rng.pick([0, 1]))
        return rng.chance(0.85)
          ? { ok: true, output: { content: "streamed" } }
          : { ok: false, error: { code: rng.pick(["tool_failed", "provider_timeout"]), message: "no" } }
      },
    },
    write: {
      id: "write",
      transport: "in_process",
      async execute() {
        return rng.chance(0.9) ? { ok: true, output: { bytesWritten: 3 } } : { ok: false, error: { code: "tool_failed", message: "no" } }
      },
    },
  }
  const createOwner = (runtimeIdentity: typeof RUNTIME_A | typeof RUNTIME_B): CodevalancheAgentRunOwner =>
    createCodevalancheAgentRunOwner({ store, providers, now, newId, runtimeIdentity })
  let owner = createOwner(RUNTIME_A)
  const started = owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_c9", rootRef: "local:C:/repo" },
    permissionSnapshot: [
      { scope: "fs.read", grant: "auto", boundary: "run" },
      { scope: "fs.write", grant: rng.chance(0.6) ? "ask" : "auto", boundary: "run" },
    ],
  })
  const runId = started.runId as string
  for (let step = 0, steps = rng.int(1, 7); step < steps; step += 1) {
    const roll = rng.next()
    try {
      if (roll < 0.4) {
        owner.requestTool({
          capabilityId: "fs.read_file",
          providerId: "read",
          toolInput: { relativePath: "a.txt", ...(rng.chance(0.5) ? { timeoutMs: 60_000 } : {}) },
          cancelPolicy: "boundary_only",
        })
      } else if (roll < 0.65) {
        owner.requestTool({
          capabilityId: "fs.write_file",
          providerId: "write",
          toolInput: { relativePath: "b.txt", content: "new" },
          cancelPolicy: "reversible",
        })
      } else if (roll < 0.77) {
        owner.recordBudgetUpdated({
          budgetId: rng.pick(["tokens", "tools"]),
          metric: "tokens",
          current: rng.int(0, 1200),
          limit: rng.chance(0.5) ? 1000 : null,
          severity: rng.pick(["info", "warning"] as const),
          message: null,
        })
      } else if (roll < 0.86) {
        owner = createOwner(rng.chance(0.6) ? RUNTIME_B : RUNTIME_A)
        owner.resumeRun(runId)
      } else if (roll < 0.92) {
        owner.requestCancel({ autoCancelIfSafe: rng.chance(0.5), reason: "user_stopped" })
      } else {
        const requested = owner.events().filter((event) => event.kind === "tool.requested")
        const tool = requested.length > 0 ? rng.pick(requested).payload as { toolCallId: string; capabilityId: string; providerId: string } : null
        if (tool) {
          owner.recordEvidence({
            toolCallId: tool.toolCallId,
            capabilityId: tool.capabilityId,
            providerId: tool.providerId,
            kind: "summary",
            content: "checked",
          })
        }
      }
      await owner.runNextActions()
      for (const approvalId of owner.replay().pendingApprovalIds) {
        if (rng.chance(0.65)) owner.grantApproval({ approvalId, scope: "fs.write", grant: "auto", batched: rng.chance(0.3) })
        else owner.rejectApproval({ approvalId, scope: "fs.write", reason: "no" })
        await owner.runNextActions()
      }
    } catch {
      // The owner refused this action in this phase of the run; nothing was written.
    }
  }
  try {
    if (rng.chance(0.7)) owner.finishRun({ reason: "completed" })
  } catch {
    // Not finishable in this phase; the journal is a prefix.
  }
  return store.list(runId)
}

// ---------------------------------------------------------------------------
// Damage.

const OTHER_RUN_ID = "run_c9_other"

function renumber(events: CodevalancheAgentEvent[]): CodevalancheAgentEvent[] {
  return events.map((event, index) => ({ ...event, seq: index + 1 }))
}

function readOperation(event: CodevalancheAgentEvent): Record<string, unknown> | null {
  const operation = (event.payload as { operation?: unknown } | null)?.operation
  return operation && typeof operation === "object" ? operation as Record<string, unknown> : null
}

function withPayload(event: CodevalancheAgentEvent, payload: unknown): CodevalancheAgentEvent {
  return { ...event, payload }
}

function patchPayload(event: CodevalancheAgentEvent, patch: Record<string, unknown>): CodevalancheAgentEvent {
  const payload = event.payload && typeof event.payload === "object" ? event.payload as Record<string, unknown> : {}
  return withPayload(event, { ...clone(payload), ...patch })
}

function patchOperation(rng: JournalRng, event: CodevalancheAgentEvent): CodevalancheAgentEvent {
  const operation = readOperation(event)
  if (!operation) return patchPayload(event, { operation: { schemaVersion: 1 } })
  const next = clone(operation) as Record<string, any>
  // An earlier mutation may already have broken the envelope's shape.
  if (!next.payload || typeof next.payload !== "object" || Array.isArray(next.payload)) next.payload = {}
  if (!next.payload.budget || typeof next.payload.budget !== "object") next.payload.budget = { snapshotEventSeq: null, exhausted: false }
  switch (rng.int(0, 15)) {
    case 0: next.seq = String(Number(next.seq) + 1); break
    case 1: next.generation = String(Number(next.generation) + 1); break
    case 2: next.ownerId = "someone-else"; break
    case 3: next.runtimeInstanceId = RUNTIME_B.runtimeInstanceId; break
    case 4: next.occurredAt = "2026-01-01T00:00:00.000Z"; break
    case 5: next.payload.operationId = "tool_elsewhere"; break
    case 6: next.payload.cancelEpoch = String(Number(next.payload.cancelEpoch) + 1); break
    case 7: next.payload.budget = { ...next.payload.budget, snapshotEventSeq: next.payload.budget.snapshotEventSeq === null ? "1" : null }; break
    case 8: next.payload.budget = { ...next.payload.budget, exhausted: !next.payload.budget.exhausted }; break
    case 9: next.payload.authority = rng.pick([
      { state: "not_required", grantRef: null },
      { state: "not_evaluated", grantRef: null },
      { state: "granted", grantRef: "approval-event:forged:9" },
      { state: "denied", grantRef: null },
    ]); break
    case 10: next.payload.outcome = rng.pick(["pending", "success", "failed", "rejected", "cancelled", "timed_out", "interrupted"]); break
    case 11: next.payload.deadlineAt = next.payload.deadlineAt === null ? "2026-09-25T10:00:00.000Z" : null; break
    case 12: next.extra = true; break
    case 13: delete next.payload; break
    case 14: return patchPayload(event, { operation: rng.pick([null, "operation", 7, []]) })
    default: return patchPayload(event, { operation: undefined })
  }
  return patchPayload(event, { operation: next })
}

/** One event, changed the way a bug, a stale writer or a tamper could change it. */
export function mutateEvent(rng: JournalRng, event: CodevalancheAgentEvent, journal: readonly CodevalancheAgentEvent[]): CodevalancheAgentEvent {
  const other = rng.pick(journal)
  switch (rng.int(0, 27)) {
    case 0: return { ...event, seq: event.seq + rng.pick([1, -1, 2]) }
    case 1: return { ...event, seq: rng.pick([0, 1]) }
    case 2: return { ...event, v: 2 as unknown as 1 }
    case 3: return { ...event, payloadV: rng.pick([0, 2]) }
    case 4: return { ...event, ts: rng.pick(["", undefined as unknown as string]) }
    case 5: return { ...event, kind: rng.pick(CODEVALANCHE_AGENT_EVENT_KINDS) }
    case 6: return { ...event, kind: "tool.bogus" as CodevalancheAgentEvent["kind"] }
    case 7: return withPayload(event, rng.pick([null, 7, "text", [], {}]))
    case 8: return { ...event, runId: OTHER_RUN_ID }
    case 9: return patchPayload(event, { toolCallId: rng.pick(["tool_orphan", "", "   ", 5, undefined]) })
    case 10: return patchPayload(event, { capabilityId: rng.pick(["fs.write_file", "terminal.exec", "other.capability", undefined]) })
    case 11: return patchPayload(event, { providerId: rng.pick(["other-provider", undefined]) })
    case 12: return patchPayload(event, { approvalId: rng.pick(["approval_orphan", "", undefined]) })
    case 13: return patchPayload(event, { scope: rng.pick(["fs.read", "terminal.exec", "network"]) })
    case 14: return patchPayload(event, { nativeRequest: rng.pick([{ harnessId: "codex", method: "exec" }, { harnessId: "claude-code", method: "tool_use" }, null]) })
    case 15: return patchPayload(event, { requestId: rng.pick(["uq_other", "bad id!", "", undefined]) })
    case 16: return patchPayload(event, { questions: rng.pick([[], null, "q"]) })
    case 17: return patchPayload(event, { error: rng.pick([{ code: "operation_cancelled", message: "x" }, { code: "authority.denied", message: "x" }, null]) })
    case 18: return patchPayload(event, { authorityGrant: rng.pick([{}, { backing: { kind: "approval-event", ref: "forged", eventSeq: 3 } }, null]) })
    case 19: return patchPayload(event, { runtimeContractVersion: rng.pick([1, 2, "1", undefined]) })
    case 20: return patchPayload(event, { reason: rng.pick(["takeover", "renewed", undefined]) })
    case 21: return patchPayload(event, { ownerId: rng.pick(["", undefined]), previousOwnerId: rng.pick(["", undefined, "owner#1"]) })
    case 22: return patchPayload(event, { claimId: rng.pick(["", "claim_1"]), actor: rng.pick([{ id: "", kind: "local_user" }, { id: "x", kind: "robot" }, null]) })
    case 23: return patchPayload(event, { current: rng.pick([Number.NaN, 5000, -1]), limit: rng.pick([0, 1000, null]), severity: rng.pick(["blocked", "info"]) })
    case 24: return patchOperation(rng, event)
    case 25: return patchOperation(rng, event)
    case 26: return { ...other, seq: event.seq }
    default: return { ...event, seq: event.seq }
  }
}

export function foreignEvent(rng: JournalRng, kind: CodevalancheAgentEvent["kind"], seq: number, runId: string, ts: string): CodevalancheAgentEvent {
  const payloads: Record<string, unknown> = {
    "run.started": { actor: { id: "local-user", kind: "local_user" }, workspace: { id: "w", rootRef: "local:C:/repo" }, permissionSnapshot: [], ...(rng.chance(0.3) ? { runtimeContractVersion: rng.pick([1, 2]) } : {}) },
    "run.cancel.requested": { reason: "user_stopped" },
    "run.cancelled": { reason: "safe_boundary_reached" },
    "run.finished": { reason: "completed" },
    "run.failed": { reason: "tool_failed" },
    "budget.updated": rng.chance(0.1) ? null : { budgetId: "tokens-run", metric: "tokens", current: rng.int(0, 1500), limit: rng.pick([1000, null]), severity: rng.pick(["info", "warning", "blocked"]), message: null },
    "claim.waived": { claimId: rng.pick(["claim_1", ""]), reason: "ok", createdAt: ts, actor: { id: "u", kind: rng.pick(["local_user", "robot"]) } },
    "lease.takeover": { ownerId: "owner#2", previousOwnerId: rng.pick(["owner#1", ""]), acquiredAt: ts, heartbeatAt: ts, expiresAt: ts, reason: rng.pick(["takeover", "acquired", "bogus"]) },
    "evidence.added": { toolCallId: rng.pick(["tool_1", "tool_orphan"]), capabilityId: "fs.read_file", providerId: "read", kind: "summary", content: "c" },
    "approval.granted": { approvalId: rng.pick(["approval_fs_write_1", "approval_orphan"]), scope: "fs.write", grant: "auto", boundary: "run" },
    "user_question.requested": { requestId: rng.pick(["uq_9", "bad id"]), toolCallId: rng.pick(["tool_1", "tool_orphan"]), providerId: "desktop-agent-provider", questions: rng.pick([[{ id: "q" }], []]) },
    "user_question.answered": { requestId: "uq_1", toolCallId: "tool_1", providerId: "desktop-agent-provider", answers: {} },
    "tool.stdout": { toolCallId: rng.pick(["tool_1", "tool_orphan", ""]), capabilityId: "fs.read_file", providerId: "read", chunk: "late\n" },
    "tool.resolved": { toolCallId: rng.pick(["tool_1", "tool_orphan"]), capabilityId: "fs.read_file", providerId: "read", output: {} },
    "tool.requested": { toolCallId: rng.pick(["tool_1", "tool_new"]), capabilityId: "fs.read_file", providerId: "read", input: {}, cancelPolicy: "boundary_only" },
  }
  const chosen = kind in payloads ? kind : rng.pick(Object.keys(payloads)) as CodevalancheAgentEvent["kind"]
  return { v: 1, runId, seq, ts, kind: chosen, payloadV: 1, payload: clone(payloads[chosen]) }
}

/** A whole journal with one to three things wrong in it. */
export function mutateJournal(rng: JournalRng, base: readonly CodevalancheAgentEvent[]): { events: CodevalancheAgentEvent[]; label: string } {
  let events = base.map((event) => clone(event))
  const labels: string[] = []
  for (let round = 0, rounds = rng.int(1, 3); round < rounds && events.length > 0; round += 1) {
    const position = rng.int(0, events.length - 1)
    const runId = events[0]?.runId ?? "run_c9"
    const ts = events[position]?.ts ?? "2026-09-25T09:00:00.000Z"
    switch (rng.int(0, 9)) {
      case 0: {
        labels.push(`drop@${position}`)
        events.splice(position, 1)
        if (rng.chance(0.5)) events = renumber(events)
        break
      }
      case 1: {
        labels.push(`duplicate@${position}`)
        events.splice(position, 0, clone(events[position] as CodevalancheAgentEvent))
        if (rng.chance(0.5)) events = renumber(events)
        break
      }
      case 2: {
        if (position + 1 >= events.length) break
        labels.push(`swap@${position}`)
        const left = events[position] as CodevalancheAgentEvent
        events[position] = events[position + 1] as CodevalancheAgentEvent
        events[position + 1] = left
        if (rng.chance(0.5)) events = renumber(events)
        break
      }
      case 3:
      case 4: {
        labels.push(`mutate@${position}`)
        events[position] = mutateEvent(rng, events[position] as CodevalancheAgentEvent, events)
        break
      }
      case 5: {
        const kind = rng.pick(["run.started", "run.cancel.requested", "run.cancelled", "run.finished", "run.failed", "budget.updated", "claim.waived", "lease.takeover", "evidence.added", "approval.granted", "user_question.requested", "user_question.answered", "tool.stdout", "tool.resolved", "tool.requested"] as const)
        labels.push(`insert-${kind}@${position}`)
        events.splice(position, 0, foreignEvent(rng, kind, position + 1, runId, ts))
        events = renumber(events)
        break
      }
      case 6: {
        const kind = rng.pick(["run.finished", "tool.stdout", "tool.resolved", "run.cancelled", "budget.updated"] as const)
        labels.push(`append-${kind}`)
        events.push(foreignEvent(rng, kind, events.length + 1, runId, ts))
        break
      }
      case 7: {
        // A terminal run event in the middle: anything after it is late, any
        // tool still open is missing its end.
        labels.push(`terminal@${position}`)
        events.splice(position, 0, foreignEvent(rng, rng.pick(["run.finished", "run.failed", "run.cancelled"] as const), position + 1, runId, ts))
        events = renumber(events)
        break
      }
      case 8: {
        labels.push(`envelope@${position}`)
        const lifecycle = events.map((event, index) => ({ event, index })).filter(({ event }) => String(event.kind).startsWith("tool."))
        if (lifecycle.length === 0) break
        const target = rng.pick(lifecycle)
        events[target.index] = patchOperation(rng, target.event)
        break
      }
      default: {
        labels.push(`truncate@${position}`)
        events = events.slice(0, Math.max(1, position))
        break
      }
    }
  }
  return { events, label: labels.join("+") || "unchanged" }
}

/** Events offered at `position` and taken back: the next one damaged, a gap, a stray terminal or tool end. */
export function trialCandidates(rng: JournalRng, events: readonly CodevalancheAgentEvent[], position: number): CodevalancheAgentEvent[] {
  const next = events[position] as CodevalancheAgentEvent
  const candidates: CodevalancheAgentEvent[] = [mutateEvent(rng, next, events)]
  if (rng.chance(0.35)) candidates.push({ ...next, seq: next.seq + 1 })
  if (rng.chance(0.2)) {
    candidates.push(foreignEvent(rng, rng.pick(["run.finished", "run.cancelled", "tool.resolved", "budget.updated"] as const), next.seq, next.runId, next.ts))
  }
  return candidates
}
