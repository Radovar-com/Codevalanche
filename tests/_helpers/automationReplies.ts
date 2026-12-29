/** What the engine sends for one automation (AutomationWire and ItemReply), with the fields a test cares about on top. */
export const automationReply = (fields: object) => ({
  kind: "agent", id: "automation", slug: "automation", name: "Automation", description: "", instructions: "Review the project.",
  workspaceId: "w", workspaceRoot: "/w", executionLocality: "local", runMode: "local", trigger: { type: "manual" },
  modelId: "auto", connectionId: null, harnessId: null, reasoningEffort: null, nativePermission: null, enabled: true,
  retryPolicy: { strategy: "none", maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, retryCanceled: false }, misfirePolicy: "skip",
  cooldown: { enabled: false, afterConsecutiveFailures: 3, cooldownMs: 3_600_000 }, revision: 1,
  createdAt: "2026-12-01T09:00:00Z", updatedAt: "2026-12-01T09:00:00Z", ...fields,
})

/** A run as the engine stores it. */
export const automationRunReply = (fields: object) => ({
  runId: "run", automationId: "automation", triggerFired: "manual", startedAt: "2026-12-01T10:00:00Z", mode: "local",
  outcome: "success", findings: [], changedPaths: [], ...fields,
})

export const automationRowReply = (automation: object, fields: object = {}) => ({
  automation, scheduleLabel: "", nextRunAt: null, running: false, runningRunId: null, cancelRequested: false, lastRun: null,
  currentAttempt: 1, pendingRetry: null, retryAttemptsExhausted: false, cooldownUntil: null, schedulerError: null, evidenceErrors: [],
  ...fields,
})

/** The saved definition a run was started from: only a run that has one can be retried. */
export const automationDefinitionReply = (automation: ReturnType<typeof automationReply>) => ({
  automationId: automation.id, revision: automation.revision, digest: "d".repeat(64), name: automation.name, instructions: automation.instructions,
  modelId: automation.modelId, connectionId: null, harnessId: null, reasoningEffort: null, nativePermission: null, kind: automation.kind,
  runMode: automation.runMode, trigger: automation.trigger, retryPolicy: automation.retryPolicy, misfirePolicy: automation.misfirePolicy,
})
