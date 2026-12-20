import type {
  CodevalancheAgentEvent,
  CodevalancheAgentEventKind,
} from "./codevalancheAgentPlatformKernel.ts"

export type CodevalancheAgentEventDeliveryClass = "required" | "best_effort"

export type CodevalancheAgentLagged = {
  runId: string
  logId: string
  fromSeq: number
  toSeq: number
  count: number
  recovery: "durable_replay_required"
}

export type CodevalancheAgentDelivery =
  | {
      type: "event"
      event: CodevalancheAgentEvent
      deliveryClass: CodevalancheAgentEventDeliveryClass
    }
  | {
      type: "lagged"
      lagged: CodevalancheAgentLagged
    }

const DELIVERY_CLASS_BY_KIND = {
  "project.created": "required",
  "project.transition": "required",
  "run.started": "required",
  "run.checkpointed": "required",
  "run.cancel.requested": "required",
  "run.recovery.decision": "required",
  "run.finished": "required",
  "run.failed": "required",
  "run.cancelled": "required",
  "plan.proposed": "required",
  "tool.requested": "required",
  "tool.started": "required",
  "tool.provider_entered": "required",
  "tool.stdout": "best_effort",
  "tool.stderr": "best_effort",
  "tool.exited": "required",
  "tool.resolved": "required",
  "tool.failed": "required",
  "user_question.requested": "required",
  "user_question.answered": "required",
  "user_question.resume_started": "required",
  "user_question.cancelled": "required",
  "user_question.timed_out": "required",
  "approval.requested": "required",
  "approval.granted": "required",
  "approval.rejected": "required",
  "approval.batched": "required",
  "evidence.added": "required",
  "budget.updated": "required",
  "claim.waived": "required",
  "lease.takeover": "required",
  "authority.denied": "required",
  "external_diff.decision_requested": "required",
  "external_diff.decided": "required",
} as const satisfies Record<CodevalancheAgentEventKind, CodevalancheAgentEventDeliveryClass>

export function classifyCodevalancheAgentEventDelivery(
  kind: CodevalancheAgentEventKind,
): CodevalancheAgentEventDeliveryClass {
  const deliveryClass = (DELIVERY_CLASS_BY_KIND as Partial<Record<string, CodevalancheAgentEventDeliveryClass>>)[kind]
  if (!deliveryClass) throw new Error(`unknown_codevalanche_agent_event_kind:${kind}`)
  return deliveryClass
}

type DeliveryQosOptions = {
  verifyPersisted(input: { runId: string; logId: string; event: CodevalancheAgentEvent }): boolean
  readPersistedHead(input: { runId: string; logId: string }): number
  verifyReplayCoverage(input: {
    consumerId: string
    runId: string
    logId: string
    fromSeq: number
    toSeq: number
    throughSeq: number
  }): boolean
}

type StreamState = {
  runId: string
  logId: string
  headSeq: number
}

type ConsumerState = {
  consumerId: string
  runId: string
  logId: string
  capacity: number
  queue: Array<Extract<CodevalancheAgentDelivery, { type: "event" }>>
  maxQueuedCount: number
  lagged: {
    fromSeq: number
    toSeq: number
    notifiedThroughSeq: number
  } | null
}

function streamKey(runId: string, logId: string): string {
  return JSON.stringify([logId, runId])
}

export function createCodevalancheAgentEventDeliveryQos(options: DeliveryQosOptions) {
  const streams = new Map<string, StreamState>()
  const consumers = new Map<string, ConsumerState>()
  let oracleCallActive = false

  function assertNotInOracleCallback(): void {
    if (oracleCallActive) throw new Error("codevalanche_agent_event_delivery_reentrant_oracle_call")
  }

  function invokeOracle<T>(callback: () => T): T {
    assertNotInOracleCallback()
    oracleCallActive = true
    try {
      return callback()
    } finally {
      oracleCallActive = false
    }
  }

  function subscribe(input: {
    consumerId: string
    runId: string
    logId: string
    afterSeq: number
    capacity: number
  }): void {
    assertNotInOracleCallback()
    const subscription = structuredClone(input)
    assertNonEmptyIdentity(subscription.consumerId, "consumer_id")
    assertNonEmptyIdentity(subscription.runId, "run_id")
    assertNonEmptyIdentity(subscription.logId, "log_id")
    if (!Number.isSafeInteger(subscription.afterSeq) || subscription.afterSeq < 0) {
      throw new Error(`codevalanche_agent_event_delivery_invalid_after_seq:${subscription.afterSeq}`)
    }
    if (!Number.isSafeInteger(subscription.capacity) || subscription.capacity <= 0) {
      throw new Error(`codevalanche_agent_event_delivery_invalid_capacity:${subscription.capacity}`)
    }
    if (consumers.has(subscription.consumerId)) {
      throw new Error(`codevalanche_agent_event_delivery_duplicate_consumer:${subscription.consumerId}`)
    }

    const key = streamKey(subscription.runId, subscription.logId)
    const durableHead = readDurableHead(subscription.runId, subscription.logId)
    if (subscription.afterSeq > durableHead) {
      throw new Error(`codevalanche_agent_event_delivery_cursor_ahead_of_durable_head:${subscription.afterSeq}:${durableHead}`)
    }
    const existingStream = streams.get(key)
    const hasActiveConsumers = [...consumers.values()].some(
      (consumer) => consumer.runId === subscription.runId && consumer.logId === subscription.logId,
    )
    if (existingStream && durableHead < existingStream.headSeq) {
      throw new Error(`codevalanche_agent_event_delivery_stream_head_regression:${existingStream.headSeq}:${durableHead}`)
    }
    if (existingStream && durableHead > existingStream.headSeq && hasActiveConsumers) {
      throw new Error(`codevalanche_agent_event_delivery_stream_head_mismatch:${existingStream.headSeq}:${durableHead}`)
    }
    const stream = existingStream || {
      runId: subscription.runId,
      logId: subscription.logId,
      headSeq: durableHead,
    }
    stream.headSeq = durableHead
    streams.set(key, stream)
    consumers.set(subscription.consumerId, {
      consumerId: subscription.consumerId,
      runId: subscription.runId,
      logId: subscription.logId,
      capacity: subscription.capacity,
      queue: [],
      maxQueuedCount: 0,
      lagged: subscription.afterSeq < durableHead
        ? {
            fromSeq: subscription.afterSeq + 1,
            toSeq: durableHead,
            notifiedThroughSeq: subscription.afterSeq,
          }
        : null,
    })
  }

  function publishPersisted(input: {
    runId: string
    logId: string
    event: CodevalancheAgentEvent
  }): void {
    assertNotInOracleCallback()
    const publication = structuredClone(input)
    const event = publication.event
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0) {
      throw new Error(`codevalanche_agent_event_delivery_invalid_event_seq:${event.seq}`)
    }
    if (publication.runId !== event.runId) {
      throw new Error(`codevalanche_agent_event_delivery_run_identity_mismatch:${publication.runId}:${event.runId}`)
    }
    let persisted = false
    try {
      persisted = invokeOracle(() => options.verifyPersisted(structuredClone(publication)))
    } catch {
      throw new Error(`codevalanche_agent_event_delivery_persistence_unverified:${publication.logId}:${event.seq}`)
    }
    if (persisted !== true) {
      throw new Error(`codevalanche_agent_event_not_durably_persisted:${publication.logId}:${event.seq}`)
    }

    const key = streamKey(publication.runId, publication.logId)
    const stream = streams.get(key) || {
      runId: publication.runId,
      logId: publication.logId,
      headSeq: event.seq - 1,
    }
    if (event.seq !== stream.headSeq + 1) {
      throw new Error(`codevalanche_agent_event_delivery_out_of_order:${stream.headSeq}:${event.seq}`)
    }
    const deliveryClass = classifyCodevalancheAgentEventDelivery(event.kind)
    const durableHead = readDurableHead(publication.runId, publication.logId)
    if (durableHead !== event.seq) {
      throw new Error(`codevalanche_agent_event_delivery_durable_head_mismatch:${durableHead}:${event.seq}`)
    }

    stream.headSeq = event.seq
    streams.set(key, stream)
    for (const consumer of consumers.values()) {
      if (consumer.runId !== publication.runId || consumer.logId !== publication.logId) continue
      if (consumer.lagged) {
        consumer.lagged.toSeq = event.seq
        continue
      }
      if (consumer.queue.length >= consumer.capacity) {
        consumer.lagged = {
          fromSeq: event.seq,
          toSeq: event.seq,
          notifiedThroughSeq: event.seq - 1,
        }
        continue
      }
      consumer.queue.push({ type: "event", event: structuredClone(event), deliveryClass })
      consumer.maxQueuedCount = Math.max(consumer.maxQueuedCount, consumer.queue.length)
    }
  }

  function acknowledgeDurableReplay(input: {
    consumerId: string
    runId: string
    logId: string
    throughSeq: number
  }): void {
    assertNotInOracleCallback()
    const acknowledgment = structuredClone(input)
    const consumer = consumers.get(acknowledgment.consumerId)
    if (!consumer) throw new Error(`codevalanche_agent_event_delivery_consumer_not_found:${acknowledgment.consumerId}`)
    if (consumer.runId !== acknowledgment.runId || consumer.logId !== acknowledgment.logId) {
      throw new Error(
        `codevalanche_agent_event_delivery_replay_identity_mismatch:${acknowledgment.runId}:${acknowledgment.logId}:${consumer.runId}:${consumer.logId}`,
      )
    }
    if (!Number.isSafeInteger(acknowledgment.throughSeq) || acknowledgment.throughSeq < 0) {
      throw new Error(`codevalanche_agent_event_delivery_invalid_replay_cursor:${acknowledgment.throughSeq}`)
    }
    if (!consumer.lagged) {
      throw new Error(`codevalanche_agent_event_delivery_replay_not_required:${acknowledgment.consumerId}`)
    }
    if (consumer.queue.length > 0 || consumer.lagged.notifiedThroughSeq < consumer.lagged.toSeq) {
      throw new Error(`codevalanche_agent_event_delivery_replay_before_lag_notification:${acknowledgment.consumerId}`)
    }
    if (acknowledgment.throughSeq < consumer.lagged.toSeq) {
      throw new Error(`codevalanche_agent_event_delivery_replay_incomplete:${acknowledgment.throughSeq}:${consumer.lagged.toSeq}`)
    }
    const key = streamKey(acknowledgment.runId, acknowledgment.logId)
    const stream = streams.get(key)
    if (!stream) {
      throw new Error(
        `codevalanche_agent_event_delivery_stream_not_found:${acknowledgment.logId}:${acknowledgment.runId}`,
      )
    }
    if (acknowledgment.throughSeq > stream.headSeq) {
      throw new Error(`codevalanche_agent_event_delivery_replay_cursor_ahead:${acknowledgment.throughSeq}:${stream.headSeq}`)
    }
    const durableHead = readDurableHead(acknowledgment.runId, acknowledgment.logId)
    if (durableHead !== stream.headSeq) {
      throw new Error(`codevalanche_agent_event_delivery_durable_head_mismatch:${durableHead}:${stream.headSeq}`)
    }
    const lagged = consumer.lagged
    const expectedLag = {
      fromSeq: lagged.fromSeq,
      toSeq: lagged.toSeq,
      notifiedThroughSeq: lagged.notifiedThroughSeq,
    }

    let verified = false
    try {
      verified = invokeOracle(() => options.verifyReplayCoverage({
        consumerId: acknowledgment.consumerId,
        runId: acknowledgment.runId,
        logId: acknowledgment.logId,
        fromSeq: lagged.fromSeq,
        toSeq: lagged.toSeq,
        throughSeq: acknowledgment.throughSeq,
      }))
    } catch {
      verified = false
    }
    if (verified !== true) {
      throw new Error(
        `codevalanche_agent_event_delivery_replay_unverified:${acknowledgment.logId}:${lagged.fromSeq}:${lagged.toSeq}`,
      )
    }
    const durableHeadAfterVerification = readDurableHead(acknowledgment.runId, acknowledgment.logId)
    if (
      consumers.get(acknowledgment.consumerId) !== consumer
      || streams.get(key) !== stream
      || consumer.lagged !== lagged
      || consumer.queue.length !== 0
      || lagged.fromSeq !== expectedLag.fromSeq
      || lagged.toSeq !== expectedLag.toSeq
      || lagged.notifiedThroughSeq !== expectedLag.notifiedThroughSeq
      || stream.headSeq !== durableHead
      || durableHeadAfterVerification !== durableHead
    ) {
      throw new Error(`codevalanche_agent_event_delivery_replay_fence_changed:${acknowledgment.consumerId}`)
    }

    consumer.queue = []
    consumer.lagged = null
  }

  function poll(consumerId: string): CodevalancheAgentDelivery | null {
    assertNotInOracleCallback()
    const consumer = consumers.get(consumerId)
    if (!consumer) throw new Error(`codevalanche_agent_event_delivery_consumer_not_found:${consumerId}`)
    const queued = consumer.queue.shift()
    if (queued) return queued
    if (!consumer.lagged || consumer.lagged.notifiedThroughSeq >= consumer.lagged.toSeq) return null
    consumer.lagged.notifiedThroughSeq = consumer.lagged.toSeq
    return {
      type: "lagged",
      lagged: toLagged(consumer),
    }
  }

  function snapshot(consumerId: string) {
    assertNotInOracleCallback()
    const consumer = consumers.get(consumerId)
    if (!consumer) throw new Error(`codevalanche_agent_event_delivery_consumer_not_found:${consumerId}`)
    const stream = streams.get(streamKey(consumer.runId, consumer.logId))
    return {
      consumerId: consumer.consumerId,
      runId: consumer.runId,
      logId: consumer.logId,
      status: consumer.lagged ? "awaiting_replay" as const : "live" as const,
      queuedCount: consumer.queue.length,
      maxQueuedCount: consumer.maxQueuedCount,
      streamHeadSeq: stream?.headSeq ?? 0,
      lagged: consumer.lagged ? toLagged(consumer) : null,
    }
  }

  function unsubscribe(consumerId: string): boolean {
    assertNotInOracleCallback()
    return consumers.delete(consumerId)
  }

  function readDurableHead(runId: string, logId: string): number {
    let durableHead: number
    try {
      durableHead = invokeOracle(() => options.readPersistedHead({ runId, logId }))
    } catch {
      throw new Error(`codevalanche_agent_event_delivery_durable_head_unverified:${logId}:${runId}`)
    }
    if (!Number.isSafeInteger(durableHead) || durableHead < 0) {
      throw new Error(`codevalanche_agent_event_delivery_durable_head_unverified:${logId}:${runId}`)
    }
    return durableHead
  }

  return {
    acknowledgeDurableReplay,
    poll,
    publishPersisted,
    snapshot,
    subscribe,
    unsubscribe,
  }
}

function assertNonEmptyIdentity(value: string, field: "consumer_id" | "run_id" | "log_id"): void {
  if (!value.trim()) throw new Error(`codevalanche_agent_event_delivery_invalid_${field}`)
}

function toLagged(consumer: ConsumerState): CodevalancheAgentLagged {
  if (!consumer.lagged) throw new Error("codevalanche_agent_event_delivery_lag_state_missing")
  return {
    runId: consumer.runId,
    logId: consumer.logId,
    fromSeq: consumer.lagged.fromSeq,
    toSeq: consumer.lagged.toSeq,
    count: consumer.lagged.toSeq - consumer.lagged.fromSeq + 1,
    recovery: "durable_replay_required",
  }
}
