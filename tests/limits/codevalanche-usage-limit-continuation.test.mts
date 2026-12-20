import assert from "node:assert/strict"
import test from "node:test"

import {
  announceAlternateModelQuotaPause,
  createAlternateModelContinuationController,
  subscribeAlternateModelQuotaPause,
} from "../../app/studio/_components/containers/agentChatAlternateModelContinuation.ts"
import * as continuationModule from "../../app/studio/_components/containers/agentChatAlternateModelContinuation.ts"

type Controller = ReturnType<typeof createAlternateModelContinuationController>
type Offer = Parameters<Controller["continue"]>[0]
type Candidate = Parameters<Controller["continue"]>[1]
type Ports = Parameters<Controller["continue"]>[2]
type Submission = Parameters<Ports["submit"]>[0]

const NOW = "2026-10-25T12:00:00.000Z"
const PERMISSION = { contractId: "claude-code", value: "plan", native: { permissionMode: "plan" } } as const

function offer(): Offer {
  return {
    id: "offer-1", runId: "run-paused", workspaceId: "workspace-1", conversationId: "conversation-1",
    failedModelId: "codex:gpt-5-codex",
    draft: {
      id: "draft-original", conversationId: "conversation-1", body: "Continue the task with these exact words.\nKeep the second line.",
      displayBody: "Visible original task", createdAt: "2026-10-25T11:00:00.000Z", workspaceRevision: "revision-1",
      attachments: [{ localId: "local-file", id: "attachment-1", name: "reference.png", status: "ready", mimeType: "image/png", size: 42 }],
      attachmentBatchId: "batch-original", references: ["thread://previous-turn", "quote://selected-text"],
      executionContext: { kind: "workspace", workspaceId: "workspace-1", selection: { source: "user", detail: ["all", "context"] } },
      modelId: "codex:gpt-5-codex", modelChoice: { driverId: "codex", connectionId: "source-account", modelId: "gpt-5-codex", harnessId: "codex" },
      nativePermission: { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } },
      nativeParameter: { field: "service_tier", value: "fast" }, nativeParameterBindingKey: "source-fast-binding",
      reasoningEffort: "high", mode: "chat",
    },
  } as unknown as Offer
}

function candidate(): Candidate {
  return {
    id: "claude:claude-sonnet-5", label: "Claude Sonnet", providerStatus: "ready", defaultReasoningEffort: "medium",
    modelChoice: { driverId: "anthropic-cli", connectionId: "target-account", modelId: "claude-sonnet-5", harnessId: "claude-code" },
  } as Candidate
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function harness(overrides: Partial<Ports> = {}) {
  const events: string[] = []
  const submissions: Submission[] = []
  const ports: Ports = {
    isCurrent: () => true,
    isCandidateCurrent: () => true,
    cancel: async () => { events.push("cancel"); return { ok: true, status: "cancelled", queuePaused: true } },
    select: () => { events.push("select") },
    awaitPermission: async () => { events.push("permission"); return { permission: PERMISSION, isCurrent: () => true } },
    submit: async (submission) => { events.push("submit"); submissions.push(submission); return true },
    newId: () => "new-draft",
    now: () => NOW,
    ...overrides,
  }
  return { events, submissions, ports }
}

test("continues only after source cancellation, queue pause and target permission admission", async () => {
  const { ports, events, submissions } = harness()
  assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), true)
  assert.deepEqual(events, ["cancel", "select", "permission", "submit"])
  assert.equal(submissions[0].submittedModelId, candidate().id)
  assert.deepEqual(submissions[0].submittedModel, candidate())
  assert.equal(submissions[0].isPermissionPolicyCurrent(), true)
})

test("the continuation keeps the complete original task and materials without mutating the source draft", async () => {
  const original = offer()
  const before = structuredClone(original)
  const target = candidate()
  const { ports, submissions } = harness()
  assert.equal(await createAlternateModelContinuationController().continue(original, target, ports), true)
  const draft = submissions[0].draft
  assert.match(draft.id, /^usage-limit-continuation-/u)
  assert.notEqual(draft.id, original.draft.id)
  assert.equal(draft.createdAt, NOW)
  assert.equal(draft.modelId, target.id)
  assert.deepEqual(draft.modelChoice, target.modelChoice)
  assert.equal(draft.reasoningEffort, target.defaultReasoningEffort)
  assert.deepEqual(draft.nativePermission, PERMISSION)
  assert.equal(draft.nativeParameter, undefined)
  assert.equal(draft.nativeParameterBindingKey, undefined)
  for (const key of ["conversationId", "body", "displayBody", "workspaceRevision", "attachments", "attachmentBatchId", "references", "executionContext", "mode"] as const) {
    assert.deepEqual(draft[key], original.draft[key], key)
  }
  assert.notEqual(draft.attachments, original.draft.attachments)
  assert.notEqual(draft.executionContext, original.draft.executionContext)
  assert.deepEqual(original, before)
})

test("does not carry unsupported reasoning effort to a target with no declared default", async () => {
  const target = candidate()
  delete target.defaultReasoningEffort
  const { ports, submissions } = harness()
  assert.equal(await createAlternateModelContinuationController().continue(offer(), target, ports), true)
  assert.equal(submissions[0].draft.reasoningEffort, null)
})

for (const result of [
  { ok: false, status: "cancelled", queuePaused: true },
  { ok: true, status: "cancel_requested", queuePaused: true },
  { ok: true, status: "running", queuePaused: true },
  { ok: true, status: "paused_quota", queuePaused: true },
  { ok: true, status: "finished", queuePaused: true },
  { ok: true, status: "cancelled", queuePaused: false },
]) {
  test(`does not start after unconfirmed stop or queue pause: ${JSON.stringify(result)}`, async () => {
    const { ports, events } = harness({ cancel: async () => result })
    assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
    assert.deepEqual(events, [])
  })
}

test("concurrent clicks launch at most one continuation", async () => {
  const gate = deferred<{ ok: boolean; status: string; queuePaused: boolean }>()
  let cancels = 0
  const { ports, submissions } = harness({ cancel: () => { cancels++; return gate.promise } })
  const controller = createAlternateModelContinuationController()
  const source = offer()
  const first = controller.continue(source, candidate(), ports)
  assert.equal(await controller.continue(source, candidate(), ports), false)
  gate.resolve({ ok: true, status: "cancelled", queuePaused: true })
  assert.equal(await first, true)
  assert.equal(await controller.continue(source, candidate(), ports), false)
  assert.equal(cancels, 1)
  assert.equal(submissions.length, 1)
})

test("a stale conversation or disconnected candidate is refused before cancelling the source", async () => {
  for (const overrides of [{ isCurrent: () => false }, { isCandidateCurrent: () => false }]) {
    const { ports, events } = harness(overrides)
    assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
    assert.deepEqual(events, [])
  }
})

test("a conversation change while cancellation is pending cannot select or submit elsewhere", async () => {
  let current = true
  const { ports, events } = harness({
    isCurrent: () => current,
    cancel: async () => { current = false; return { ok: true, status: "cancelled", queuePaused: true } },
  })
  assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
  assert.deepEqual(events, [])
})

test("candidate removal during cancellation prevents the replacement run", async () => {
  let connected = true
  const { ports, events } = harness({
    isCandidateCurrent: () => connected,
    cancel: async () => { connected = false; return { ok: true, status: "cancelled", queuePaused: true } },
  })
  assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
  assert.deepEqual(events, [])
})

test("missing or stale target permission prevents submission", async () => {
  for (const permission of [null, { permission: PERMISSION, isCurrent: () => false }]) {
    const { ports, submissions } = harness({ awaitPermission: async () => permission })
    assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
    assert.equal(submissions.length, 0)
  }
})

test("a conversation change while the target policy loads prevents submission", async () => {
  let current = true
  const { ports, submissions } = harness({
    isCurrent: () => current,
    awaitPermission: async () => { current = false; return { permission: PERMISSION, isCurrent: () => true } },
  })
  assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
  assert.equal(submissions.length, 0)
})

test("the submitted permission check retains the live policy guard", async () => {
  let policyCurrent = true
  const { ports, submissions } = harness({
    awaitPermission: async () => ({ permission: PERMISSION, isCurrent: () => policyCurrent }),
  })
  assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), true)
  policyCurrent = false
  assert.equal(submissions[0].isPermissionPolicyCurrent(), false)
})

test("a refused submission can be retried without cancelling the already stopped source again", async () => {
  let cancels = 0
  let submissions = 0
  const { ports } = harness({
    cancel: async () => { cancels++; return { ok: true, status: "cancelled", queuePaused: true } },
    submit: async () => ++submissions > 1,
  })
  const controller = createAlternateModelContinuationController()
  const source = offer()
  assert.equal(await controller.continue(source, candidate(), ports), false)
  assert.equal(await controller.continue(source, candidate(), ports), true)
  assert.equal(cancels, 1)
  assert.equal(submissions, 2)
})

test("retrying an uncertain submission reuses its admission identity for the same target binding", async () => {
  let nextId = 0
  let attempts = 0
  const admittedIds: string[] = []
  const { ports } = harness({
    newId: () => String(++nextId),
    submit: async ({ draft }) => {
      admittedIds.push(draft.id)
      if (++attempts === 1) throw new Error("response lost after admission")
      return true
    },
  })
  const controller = createAlternateModelContinuationController()
  const source = offer()
  assert.equal(await controller.continue(source, candidate(), ports), false)
  assert.equal(await controller.continue(source, candidate(), ports), true)
  assert.equal(admittedIds.length, 2)
  assert.equal(admittedIds[1], admittedIds[0])
  assert.match(admittedIds[0], /^usage-limit-continuation-/u)
})

test("a different explicitly chosen target gets a different continuation admission identity", async () => {
  let nextId = 0
  const admittedIds: string[] = []
  const { ports } = harness({
    newId: () => String(++nextId),
    submit: async ({ draft }) => { admittedIds.push(draft.id); return false },
  })
  const controller = createAlternateModelContinuationController()
  const source = offer()
  const firstTarget = candidate()
  const secondTarget = candidate()
  secondTarget.modelChoice = { ...secondTarget.modelChoice!, connectionId: "another-connected-account" as NonNullable<Candidate["modelChoice"]>["connectionId"] }
  assert.equal(await controller.continue(source, firstTarget, ports), false)
  assert.equal(await controller.continue(source, secondTarget, ports), false)
  assert.equal(admittedIds.length, 2)
  assert.notEqual(admittedIds[1], admittedIds[0])
})

test("transport or policy failures never launch the replacement and release the click lock", async () => {
  for (const boundary of ["cancel", "awaitPermission", "submit"] as const) {
    const source = offer()
    const controller = createAlternateModelContinuationController()
    const { ports } = harness({ [boundary]: async () => { throw new Error("temporarily unavailable") } })
    assert.equal(await controller.continue(source, candidate(), ports), false)
    const next = harness()
    assert.equal(await controller.continue(source, candidate(), next.ports), true)
  }
})

test("a new continuation never inherits replacement or queue delivery lineage", async () => {
  const source = offer()
  source.draft.replaceRunId = "run-being-regenerated"
  source.draft.retryOfRunId = "run-before-retry"
  source.draft.queueDelivery = { state: "delivery_unknown" }
  const before = structuredClone(source)
  const { ports, submissions } = harness()
  assert.equal(await createAlternateModelContinuationController().continue(source, candidate(), ports), true)
  assert.equal(submissions[0].draft.replaceRunId, undefined)
  assert.equal(submissions[0].draft.retryOfRunId, undefined)
  assert.equal(submissions[0].draft.queueDelivery, undefined)
  assert.deepEqual(source, before)
})

test("a permission for another harness or no permission cannot authorize a required target harness", async () => {
  const wrong = { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } } as const
  for (const permission of [null, wrong]) {
    const { ports, submissions } = harness({ awaitPermission: async () => ({ permission, isCurrent: () => true }) })
    assert.equal(await createAlternateModelContinuationController().continue(offer(), candidate(), ports), false)
    assert.equal(submissions.length, 0)
  }
})

test("the quota channel captures task context independently of later editor mutations", () => {
  const source = offer()
  const before = structuredClone(source.draft)
  const seen: Offer[] = []
  const unsubscribe = subscribeAlternateModelQuotaPause((value) => { seen.push(value) })
  try {
    announceAlternateModelQuotaPause({
      draft: source.draft, runId: source.runId,
      runContext: { workspaceId: source.workspaceId, conversationId: source.conversationId },
      checkpoint: { status: "paused_quota" },
    })
    source.draft.body = "A later, unrelated edit"
    source.draft.attachments.length = 0
    assert.equal(seen.length, 1)
    assert.equal(seen[0].runId, source.runId)
    assert.equal(seen[0].workspaceId, source.workspaceId)
    assert.equal(seen[0].conversationId, source.conversationId)
    assert.equal(seen[0].failedModelId, source.failedModelId)
    assert.deepEqual(seen[0].draft, before)
  } finally { unsubscribe() }
})

test("the quota channel ignores unconfirmed statuses and missing source runs", () => {
  const source = offer()
  const seen: Offer[] = []
  const unsubscribe = subscribeAlternateModelQuotaPause((value) => { seen.push(value) })
  const input = { draft: source.draft, runId: source.runId, runContext: { workspaceId: source.workspaceId, conversationId: source.conversationId } }
  try {
    for (const status of ["running", "allowed_warning", "failed", "ambiguous", "claimed", "completed"]) {
      announceAlternateModelQuotaPause({ ...input, checkpoint: { status } })
    }
    for (const runId of [undefined, null, ""]) {
      announceAlternateModelQuotaPause({ ...input, runId, checkpoint: { status: "paused_quota" } })
    }
    announceAlternateModelQuotaPause({ ...input, checkpoint: null })
    assert.deepEqual(seen, [])
  } finally { unsubscribe() }
})

test("quota listeners unsubscribe and a broken listener cannot prevent another offer", () => {
  const source = offer()
  const input = { draft: source.draft, runId: source.runId, runContext: { workspaceId: source.workspaceId, conversationId: source.conversationId }, checkpoint: { status: "paused_quota" } }
  let delivered = 0
  const removeBroken = subscribeAlternateModelQuotaPause(() => { throw new Error("unmounted view") })
  const removeActive = subscribeAlternateModelQuotaPause(() => { delivered++ })
  try {
    assert.doesNotThrow(() => announceAlternateModelQuotaPause(input))
    assert.equal(delivered, 1)
    removeActive()
    announceAlternateModelQuotaPause(input)
    assert.equal(delivered, 1)
  } finally { removeBroken(); removeActive() }
})

const usageFailureCodes = ["codex_cli_usage_limit_reached", "claude_cli_rate_limited", "subscription_quota_exhausted"]

test("only exact terminal usage-limit failures emit an alternate-model offer", () => {
  const announce = (continuationModule as unknown as { announceAlternateModelUsageFailure: (input: {
    draft: Offer["draft"]; runId: string | null; runContext: { workspaceId: string; conversationId: string };
    failedReason: string; status: string;
  }) => void }).announceAlternateModelUsageFailure
  assert.equal(typeof announce, "function")
  const source = offer()
  const seen: Array<Offer & { failureCode?: string }> = []
  const unsubscribe = subscribeAlternateModelQuotaPause(value => { seen.push(value) })
  const base = { draft: source.draft, runId: source.runId, runContext: { workspaceId: source.workspaceId, conversationId: source.conversationId }, status: "failed" }
  try {
    for (const failedReason of usageFailureCodes) announce({ ...base, failedReason })
    assert.deepEqual(seen.map(value => value.failureCode), usageFailureCodes)
    for (const value of seen) {
      assert.deepEqual(value.draft, source.draft)
      assert.notEqual(value.draft, source.draft)
    }
    for (const failedReason of ["network_error", "HTTP 429 usage limit", "rate_limit", "workspace_subscription_quota_key_corrupt", "workspace_subscription_quota_pause_not_written", "prefix_codex_cli_usage_limit_reached", "claude_cli_rate_limited_suffix"]) {
      announce({ ...base, failedReason })
    }
    for (const status of ["running", "cancelled", "finished", "interrupted"]) announce({ ...base, status, failedReason: usageFailureCodes[0] })
    announce({ ...base, runId: null, failedReason: usageFailureCodes[0] })
    assert.equal(seen.length, usageFailureCodes.length)
  } finally { unsubscribe() }
})

test("confirmed terminal failure can continue only for recognized usage-limit offers", async () => {
  for (const failureCode of usageFailureCodes) {
    const source = { ...offer(), failureCode }
    const { ports, submissions } = harness({ cancel: async () => ({ ok: true, status: "failed", queuePaused: true }) })
    assert.equal(await createAlternateModelContinuationController().continue(source, candidate(), ports), true, failureCode)
    assert.equal(submissions.length, 1)
  }
  for (const failureCode of [undefined, "network_error", "HTTP 429 usage limit", "workspace_subscription_quota_pause_not_written"]) {
    const source = { ...offer(), failureCode }
    const { ports, submissions } = harness({ cancel: async () => ({ ok: true, status: "failed", queuePaused: true }) })
    assert.equal(await createAlternateModelContinuationController().continue(source, candidate(), ports), false)
    assert.equal(submissions.length, 0)
  }
})

test("continuation retains the captured goal rather than a later active goal", async () => {
  for (const activeGoal of [{ id: "goal-original", objective: "Finish the original objective", conversationId: "conversation-1", status: "active" }, null]) {
    const source = { ...offer(), activeGoal } as Offer
    const { ports, submissions } = harness()
    assert.equal(await createAlternateModelContinuationController().continue(source, candidate(), ports), true)
    const submitted = submissions[0] as Submission & { activeGoalOverride?: unknown }
    assert.deepEqual(submitted.activeGoalOverride, activeGoal)
    if (activeGoal) assert.notEqual(submitted.activeGoalOverride, activeGoal)
  }
})

test("quota announcements snapshot the original goal and preserve explicit absence", () => {
  const source = offer()
  const goal = { id: "goal-original", objective: "Original objective", conversationId: "conversation-1", status: "active" }
  const seen: Array<Offer & { activeGoal?: unknown }> = []
  const unsubscribe = subscribeAlternateModelQuotaPause(value => { seen.push(value) })
  try {
    const input = { draft: source.draft, runId: source.runId, runContext: { workspaceId: source.workspaceId, conversationId: source.conversationId }, checkpoint: { status: "paused_quota" } }
    announceAlternateModelQuotaPause({ ...input, activeGoal: goal } as Parameters<typeof announceAlternateModelQuotaPause>[0])
    goal.objective = "Changed later"
    assert.deepEqual(seen[0].activeGoal, { ...goal, objective: "Original objective" })
    announceAlternateModelQuotaPause(input)
    assert.equal(seen[1].activeGoal, null)
  } finally { unsubscribe() }
})

test("a continuation with no captured goal cannot adopt a later active goal", () => {
  const resolve = (continuationModule as unknown as { resolveAlternateModelContinuationGoal: (
    draft: { id: string }, override: unknown, resolver: (value: unknown) => unknown,
  ) => unknown }).resolveAlternateModelContinuationGoal
  assert.equal(typeof resolve, "function")
  let calls = 0
  const currentGoal = { id: "later-active-goal" }
  assert.equal(resolve({ id: "usage-limit-continuation-new" }, null, () => { calls++; return currentGoal }), null)
  assert.equal(calls, 0)
})

test("ordinary drafts and captured continuation goals keep the existing goal resolver", () => {
  const resolve = (continuationModule as unknown as { resolveAlternateModelContinuationGoal: (
    draft: { id: string }, override: unknown, resolver: (value: unknown) => unknown,
  ) => unknown }).resolveAlternateModelContinuationGoal
  assert.equal(typeof resolve, "function")
  const goal = { id: "captured-original-goal" }
  const resolved = { id: "validated-goal" }
  for (const [id, override] of [["ordinary-draft", null], ["ordinary-draft", undefined], ["usage-limit-continuation-new", goal]]) {
    const received: unknown[] = []
    assert.equal(resolve({ id: id as string }, override, value => { received.push(value); return resolved }), resolved)
    assert.deepEqual(received, [override])
  }
})
