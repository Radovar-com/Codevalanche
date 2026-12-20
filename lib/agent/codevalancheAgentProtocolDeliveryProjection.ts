import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import {
  classifyCodevalancheAgentEventDelivery,
  type CodevalancheAgentDelivery,
  type CodevalancheAgentLagged,
} from "./codevalancheAgentEventDeliveryQos.ts"

export const CODEVALANCHE_AGENT_PROTOCOL_DELIVERY_HIGH_WATER_MARK = 64

export type CodevalancheAgentProtocolDeliveryProjectionState = Readonly<{
  lastObservedSeq: number
  replayRequired: boolean
  replayFromSeq: number | null
  replayThroughSeq: number
}>

export type CodevalancheAgentProtocolDeliveryProjection = Readonly<{
  state: CodevalancheAgentProtocolDeliveryProjectionState
  deliveries: readonly CodevalancheAgentDelivery[]
}>

export function createCodevalancheAgentProtocolDeliveryProjectionState(
  afterSeq: number,
): CodevalancheAgentProtocolDeliveryProjectionState {
  assertSequence(afterSeq, "after_seq", true)
  return {
    lastObservedSeq: afterSeq,
    replayRequired: false,
    replayFromSeq: null,
    replayThroughSeq: 0,
  }
}

export function planCodevalancheAgentProtocolDeliveryProjection(input: {
  state: CodevalancheAgentProtocolDeliveryProjectionState
  runId: string
  logId: string
  events: readonly CodevalancheAgentEvent[]
  availableSlots: number
}): CodevalancheAgentProtocolDeliveryProjection {
  const state = validateState(input.state)
  const runId = assertIdentity(input.runId, "run_id")
  const logId = assertIdentity(input.logId, "log_id")
  if (!Number.isSafeInteger(input.availableSlots) || input.availableSlots < 0) {
    throw new Error(`codevalanche_agent_protocol_projection_invalid_capacity:${input.availableSlots}`)
  }
  if (input.availableSlots === 0 || input.events.length === 0) {
    return { state, deliveries: [] }
  }

  const events = input.events.map((event) => structuredClone(event))
  let expectedSeq = state.lastObservedSeq + 1
  for (const event of events) {
    if (event.runId !== runId) {
      throw new Error(`codevalanche_agent_protocol_projection_run_mismatch:${runId}:${event.runId}`)
    }
    assertSequence(event.seq, "event_seq", false)
    if (event.seq !== expectedSeq) {
      throw new Error(`codevalanche_agent_protocol_projection_sequence_gap:${expectedSeq}:${event.seq}`)
    }
    expectedSeq += 1
  }

  const lastObservedSeq = events.at(-1)!.seq
  if (state.replayRequired) {
    return {
      state: {
        ...state,
        lastObservedSeq,
        replayThroughSeq: lastObservedSeq,
      },
      deliveries: [],
    }
  }

  const availableSlots = Math.min(
    input.availableSlots,
    CODEVALANCHE_AGENT_PROTOCOL_DELIVERY_HIGH_WATER_MARK,
  )
  if (events.length <= availableSlots) {
    return {
      state: {
        ...state,
        lastObservedSeq,
      },
      deliveries: events.map((event) => ({
        type: "event",
        event,
        deliveryClass: classifyCodevalancheAgentEventDelivery(event.kind),
      })),
    }
  }

  const directlyProjectedCount = Math.max(0, availableSlots - 1)
  const directlyProjected = events.slice(0, directlyProjectedCount)
  const omitted = events.slice(directlyProjectedCount)
  const fromSeq = omitted[0]!.seq
  const toSeq = omitted.at(-1)!.seq
  const lagged: CodevalancheAgentLagged = {
    runId,
    logId,
    fromSeq,
    toSeq,
    count: toSeq - fromSeq + 1,
    recovery: "durable_replay_required",
  }

  return {
    state: {
      lastObservedSeq,
      replayRequired: true,
      replayFromSeq: fromSeq,
      replayThroughSeq: toSeq,
    },
    deliveries: [
      ...directlyProjected.map((event) => ({
        type: "event" as const,
        event,
        deliveryClass: classifyCodevalancheAgentEventDelivery(event.kind),
      })),
      { type: "lagged", lagged },
    ],
  }
}

export function isCodevalancheAgentProtocolLagged(value: unknown): value is CodevalancheAgentLagged {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const expected = ["count", "fromSeq", "logId", "recovery", "runId", "toSeq"].sort()
  if (keys.length !== expected.length || !keys.every((key, index) => key === expected[index])) return false
  if (
    typeof record.runId !== "string"
    || !record.runId.trim()
    || typeof record.logId !== "string"
    || !record.logId.trim()
    || record.recovery !== "durable_replay_required"
  ) return false
  if (
    !Number.isSafeInteger(record.fromSeq)
    || !Number.isSafeInteger(record.toSeq)
    || !Number.isSafeInteger(record.count)
  ) return false
  const fromSeq = Number(record.fromSeq)
  const toSeq = Number(record.toSeq)
  return fromSeq > 0 && toSeq >= fromSeq && Number(record.count) === toSeq - fromSeq + 1
}

function validateState(
  value: CodevalancheAgentProtocolDeliveryProjectionState,
): CodevalancheAgentProtocolDeliveryProjectionState {
  assertSequence(value.lastObservedSeq, "last_observed_seq", true)
  assertSequence(value.replayThroughSeq, "replay_through_seq", true)
  if (typeof value.replayRequired !== "boolean") {
    throw new Error("codevalanche_agent_protocol_projection_invalid_replay_required")
  }
  if (value.replayRequired) {
    assertSequence(value.replayFromSeq, "replay_from_seq", false)
    if (
      value.replayFromSeq! > value.replayThroughSeq
      || value.replayThroughSeq > value.lastObservedSeq
    ) {
      throw new Error("codevalanche_agent_protocol_projection_invalid_replay_range")
    }
  } else if (value.replayFromSeq !== null || value.replayThroughSeq !== 0) {
    throw new Error("codevalanche_agent_protocol_projection_unexpected_replay_range")
  }
  return structuredClone(value)
}

function assertIdentity(value: string, field: "run_id" | "log_id"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`codevalanche_agent_protocol_projection_invalid_${field}`)
  }
  return value
}

function assertSequence(
  value: number | null,
  field: string,
  allowZero: boolean,
): asserts value is number {
  if (
    !Number.isSafeInteger(value)
    || (allowZero ? Number(value) < 0 : Number(value) <= 0)
  ) {
    throw new Error(`codevalanche_agent_protocol_projection_invalid_${field}:${value}`)
  }
}
