import assert from "node:assert/strict"
import test, { mock } from "node:test"

// The engine delivers neither files nor stop-and-redirect today, so the shipped
// capability is off (codevalancheHarnessRuntimeAdapterMetadata.ts). These tests keep
// the window's side of an engine that does; what ships now is in
// tests/chat/composer-send-stability-container-mounted.test.mts.
const observer = await import("../lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts")
mock.module("../lib/ai/codevalancheHarnessRuntimeAdapterObserver.ts", { namedExports: {
  hasCodevalancheHarnessNativeFollowUpInputAdapter: observer.hasCodevalancheHarnessNativeFollowUpInputAdapter,
  hasCodevalancheHarnessNativeQuestionResumeAdapter: observer.hasCodevalancheHarnessNativeQuestionResumeAdapter,
  hasCodevalancheHarnessNativeParameterWriter: observer.hasCodevalancheHarnessNativeParameterWriter,
  readCodevalancheHarnessLiveInputExtras: () => ({ steerAttachments: true, steerNow: true }),
} })
const { createAgentChatSubmitFixture } = await import("./_helpers/agentChatSubmitFixture.mts")

/**
 * Stop (or Esc) with words in the box stops the turn and sends them as the
 * next one. Where that message cannot go that way, Stop still stops: the run
 * stops and the words stay in the box -- never queued or steered while the run
 * keeps going.
 */
const file = (status: "ready" | "uploading" | "error") => ({
  localId: "shot-1", id: status === "ready" ? "att_1" : null, batchId: "batch_fixture", fileName: "shot.png",
  mimeType: "image/png", sizeBytes: 4, kind: "image" as const, previewUrl: null, status,
  error: status === "error" ? "Failed to upload chat attachment." : null,
})

function scenario(options: {
  files?: ReturnType<typeof file>[]; runId?: string | null
  registryRunId?: string
  currentRunId?: string
  delivery?: "delivered" | "refused" | "refused_queue_required" | "indeterminate"
}) {
  const seed = createAgentChatSubmitFixture()
  const chat = { ...seed.entryPorts.chat, agentPrompt: "stop, do Y instead", isRunningAgent: true, pendingChatAttachments: options.files ?? [] }
  let registryRunId = options.registryRunId ?? null
  const capturedAt = "2026-11-29T07:58:00.000Z"
  const stopPressedAt = "2026-11-29T08:00:00.123Z"
  const probe = { stops: 0, stopTargets: [] as unknown[], steers: [] as { runId: string; mode?: string }[],
    queued: [] as string[], queuedAt: [] as (string | undefined)[], stopsWhenQueued: [] as number[] }
  const fixture = createAgentChatSubmitFixture({
    entry: {
      chat,
      chatInputRef: { current: { value: "stop, do Y instead" } as HTMLTextAreaElement },
      agentChatRunActivity: { isRunning: true },
      followUpCapability: { steerSupported: true, effectiveBehavior: "queue", unsupportedReason: null },
      desktopAgentProjection: options.runId === null ? null : { runId: options.runId ?? "run_live", status: "running_external_agent" },
      activeStudioRunRegistry: { getServerRunId: () => registryRunId },
      readLiveRun: options.currentRunId ? () => ({ isRunning: true, runId: options.currentRunId! }) : undefined,
      stopAgentRun: (...targets: unknown[]) => { probe.stops += 1; probe.stopTargets.push(...targets) },
      steerRunningAgent: async (attempt) => { probe.steers.push({ runId: attempt.runId, mode: attempt.mode }); return options.delivery ?? "delivered" },
      queueFollowUpPrompt: async (reason, message, _fastMode, messageCapturedAt) => {
        probe.queued.push(`${reason}:${message}`)
        probe.queuedAt.push(messageCapturedAt)
        probe.stopsWhenQueued.push(probe.stops)
        registryRunId = "run_after_queue"
        return "accepted"
      },
    },
  })
  return { probe, capturedAt, stopPressedAt,
    stop: () => fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null, { redirect: true, capturedAt, stopPressedAt }) }
}

test("Stop with words the run can take: one stop-and-redirect, no separate stop", async () => {
  const s = scenario({ registryRunId: "run_after_render", currentRunId: "run_after_render" })
  assert.equal(await s.stop(), "accepted")
  assert.deepEqual(s.probe.steers, [{ mode: "now", runId: "run_live" }])
  assert.equal(s.probe.stops, 0)
})

test("Stop with words reads the current native target when the rendered projection has no run", async () => {
  const s = scenario({ runId: null, currentRunId: "run_native" })
  assert.equal(await s.stop(), "accepted")
  assert.deepEqual(s.probe.steers, [{ mode: "now", runId: "run_native" }])
  assert.equal(s.probe.stops, 0)
})

for (const [name, options] of [
  ["a file still uploading", { files: [file("uploading")] }],
  ["a file that failed to upload", { files: [file("error")] }],
  ["no run id yet", { runId: null }],
] as const) {
  test(`Stop with words and ${name}: the run stops, nothing is sent`, async () => {
    const s = scenario(options)
    assert.equal(await s.stop(), "refused")
    assert.equal(s.probe.stops, 1, "Stop must stop the run")
    assert.deepEqual(s.probe.steers, [], "the words are not steered into the turn being stopped")
  })
}

/**
 * The server refuses the stop-and-redirect before anything reaches the agent:
 * a Projects conversation that takes no live input (`queue_required`), or any
 * other definite refusal. The words go to the queue AND the run stops -- Stop
 * must not leave the agent working with the person's message waiting behind it.
 */
for (const delivery of ["refused_queue_required", "refused"] as const) {
  test(`Stop with words, redirect refused (${delivery}): words queued first, then the run stops`, async () => {
    const s = scenario({ delivery, registryRunId: "run_after_render" })
    assert.equal(await s.stop(), "accepted")
    assert.deepEqual(s.probe.steers, [{ mode: "now", runId: "run_live" }])
    assert.deepEqual(s.probe.queued, [`${delivery === "refused" ? "steer_refused" : "queue_required"}:stop, do Y instead`])
    assert.deepEqual(s.probe.stopsWhenQueued, [0], "the words are queued before the stop")
    assert.equal(s.probe.stops, 1, "Stop must stop the run")
    assert.deepEqual(s.probe.queuedAt, [s.capturedAt])
    const target = s.probe.stopTargets[0] as { requestId: string }
    assert.match(target.requestId, /^req_[0-9a-f]{12}$/u)
    assert.deepEqual(s.probe.stopTargets, [{
      runId: "run_live", pressedAtMs: Date.parse(s.stopPressedAt), requestId: target.requestId,
    }])
  })
}

test("Stop with words, redirect outcome unknown: nothing queued, no second stop", async () => {
  const s = scenario({ delivery: "indeterminate" })
  assert.equal(await s.stop(), "refused")
  assert.deepEqual(s.probe.queued, [])
  assert.equal(s.probe.stops, 0, "the redirect may already be stopping the run")
})
