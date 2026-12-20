/**
 * Item 5 (owner's run-trace, 2 Nov 2026, run_a957918231e0): STOP STOPS A RUN
 * STILL PREPARING ITS HARNESS.
 *
 * `workspace_observation.done` at 20:24:12, then nothing: the turn's
 * preparation waited on a step that never answered. Stop at 20:26:48
 * (`stop.requested`), and the run sat "stopping" until the app was quit at
 * 20:31:17 -- the run owner waited for a provider that does not listen to the
 * abort before its process exists. Now the person's Stop closes such a turn at
 * once, as stopped; a turn whose process exists still ends by that process.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { CodevalancheAgentProviderResult } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
  type CodevalancheAgentProviderExecutor,
  type CodevalancheAgentRunOwnerStreamEmitter,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

function startNativeTurn(stops: Map<string, { reason: string }>, prepare: (emit: CodevalancheAgentRunOwnerStreamEmitter) => Promise<CodevalancheAgentProviderResult>) {
  let tick = 0
  let id = 0
  const provider: CodevalancheAgentProviderExecutor = {
    id: "external-agent",
    transport: "in_process",
    execute: () => new Promise<CodevalancheAgentProviderResult>(() => {}),
    executeStreaming: (_request, emit) => prepare(emit),
  }
  const owner = createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    providers: { "external-agent": provider },
    now: () => new Date(Date.UTC(2026, 10, 2, 20, 24, 12) + (tick++) * 10).toISOString(),
    newId: (prefix: string) => `${prefix}_${++id}`,
    readRunStopRequest: (runId) => stops.get(runId) ?? null,
  })
  const runId = owner.startRun({
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: "workspace_1", rootRef: "local:C:/repo", conversationId: "cwc_item5" },
    engine: { selectedModelId: "codex:gpt-6-luna", source: "manual" },
    permissionMode: "ask",
    permissionSnapshot: [{ scope: "fs.read", grant: "auto", boundary: "run" }, { scope: "fs.write", grant: "auto", boundary: "run" }],
  }).runId!
  owner.requestTool({
    capabilityId: "external_agent.run", providerId: "external-agent", toolCallId: "tool_1",
    toolInput: { workspaceRoot: "C:/repo", prompt: "Fix the header.", selectedModelId: "codex:gpt-6-luna" },
  })
  return { owner, runId, running: owner.runNextActions() }
}

test("a Stop while the harness is still being prepared ends the run as stopped at once", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const stops = new Map<string, { reason: string }>()
  // The preparation never answers and ignores the abort, as the measured one did.
  const preparing = Promise.withResolvers<void>()
  const run = startNativeTurn(stops, () => {
    preparing.resolve()
    return new Promise(() => {})
  })
  await preparing.promise
  assert.equal(run.owner.replay().status, "running")

  stops.set(run.runId, { reason: "user" }) // the cancel route records the Stop with the abort
  t.mock.timers.tick(199)
  assert.equal(run.owner.replay().status, "running", "the next stop check has not fired yet")
  t.mock.timers.tick(1)
  await run.running
  assert.equal(run.owner.replay().status, "cancelled")
  const kinds = run.owner.events().map((event) => event.kind)
  assert.deepEqual(kinds.slice(-3), ["run.cancel.requested", "tool.failed", "run.cancelled"])
  assert.equal(kinds.includes("run.failed"), false, "a Stop is never recorded as a failure")
})

test("once the harness process exists, a Stop waits for that process's own end, as before", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const stops = new Map<string, { reason: string }>()
  const started = Promise.withResolvers<void>()
  const end = Promise.withResolvers<CodevalancheAgentProviderResult>()
  const run = startNativeTurn(stops, (emit) => {
    emit.started()
    started.resolve()
    return end.promise
  })
  await started.promise
  stops.set(run.runId, { reason: "user" })
  let settled = false
  void run.running.then(() => { settled = true })
  t.mock.timers.tick(600)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(settled, false, "the live process decides how its turn ends")
  end.resolve({ ok: false, error: { code: "codex_cli_cancelled", message: "Codex CLI was cancelled." } })
  await run.running
  assert.equal(run.owner.replay().status, "cancelled")
})

test("with no Stop, a preparation that answers is untouched", { timeout: 3000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const preparing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const run = startNativeTurn(new Map(), async (emit) => {
    preparing.resolve()
    await release.promise
    emit.started()
    return { ok: false, error: { code: "codex_cli_usage_limit_reached", message: "Limit." } }
  })
  await preparing.promise
  t.mock.timers.tick(400)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(run.owner.replay().status, "running")
  release.resolve()
  await run.running
  const state = run.owner.replay()
  assert.equal(state.status, "failed")
  assert.equal(state.failedReason, "codex_cli_usage_limit_reached")
})
