import { isDeepStrictEqual } from "node:util"

import type {
  CodevalancheAgentEvent,
  CodevalancheAgentEventKind,
} from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

export const TEST_RUN_ID = "run_qos"
export const TEST_LOG_ID = "log_qos"

export const CODEVALANCHE_AGENT_EVENT_KINDS = [
  "run.started",
  "run.checkpointed",
  "run.cancel.requested",
  "run.finished",
  "run.failed",
  "run.cancelled",
  "plan.proposed",
  "tool.requested",
  "tool.started",
  "tool.stdout",
  "tool.stderr",
  "tool.exited",
  "tool.resolved",
  "tool.failed",
  "approval.requested",
  "approval.granted",
  "approval.rejected",
  "approval.batched",
  "evidence.added",
  "budget.updated",
  "claim.waived",
  "lease.takeover",
  "authority.denied",
  "external_diff.decision_requested",
  "external_diff.decided",
] as const satisfies readonly CodevalancheAgentEventKind[]

export function codevalancheAgentEvent(
  seq: number,
  kind: CodevalancheAgentEventKind,
  payload: unknown = {},
  runId = TEST_RUN_ID,
): CodevalancheAgentEvent {
  return {
    v: 1,
    runId,
    seq,
    ts: new Date(seq * 1_000).toISOString(),
    kind,
    payloadV: 1,
    payload,
  }
}
export function createDurableEventOracle() {
  const persisted = new Map<string, CodevalancheAgentEvent>()
  const events: Array<{ logId: string; event: CodevalancheAgentEvent }> = []
  const replayedThrough = new Map<string, number>()

  const keyFor = (logId: string, runId: string, seq: number) => JSON.stringify([logId, runId, seq])
  const replayKeyFor = (consumerId: string, logId: string, runId: string) => (
    JSON.stringify([consumerId, logId, runId])
  )

  return {
    append(logId: string, event: CodevalancheAgentEvent): void {
      const key = keyFor(logId, event.runId, event.seq)
      if (persisted.has(key)) throw new Error(`duplicate_test_durable_event:${logId}:${event.runId}:${event.seq}`)
      const clone = structuredClone(event)
      persisted.set(key, clone)
      events.push({ logId, event: clone })
    },

    verifyPersisted(input: { runId: string; logId: string; event: CodevalancheAgentEvent }): boolean {
      return isDeepStrictEqual(
        persisted.get(keyFor(input.logId, input.runId, input.event.seq)),
        input.event,
      )
    },

    readPersistedHead(input: { runId: string; logId: string }): number {
      return events
        .filter((entry) => entry.logId === input.logId && entry.event.runId === input.runId)
        .reduce((head, entry) => Math.max(head, entry.event.seq), 0)
    },

    recordReplay(input: { consumerId: string; runId: string; logId: string; throughSeq: number }): void {
      replayedThrough.set(replayKeyFor(input.consumerId, input.logId, input.runId), input.throughSeq)
    },

    verifyReplayCoverage(input: {
      consumerId: string
      runId: string
      logId: string
      fromSeq: number
      toSeq: number
      throughSeq: number
    }): boolean {
      if (input.throughSeq < input.toSeq) return false
      if (replayedThrough.get(replayKeyFor(input.consumerId, input.logId, input.runId)) !== input.throughSeq) {
        return false
      }
      for (let seq = input.fromSeq; seq <= input.toSeq; seq += 1) {
        if (!persisted.has(keyFor(input.logId, input.runId, seq))) return false
      }
      return true
    },

    list(input: { runId: string; logId: string }): CodevalancheAgentEvent[] {
      return events
        .filter((entry) => entry.logId === input.logId && entry.event.runId === input.runId)
        .map((entry) => structuredClone(entry.event))
        .sort((left, right) => left.seq - right.seq)
    },
  }
}
