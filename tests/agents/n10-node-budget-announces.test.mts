/**
 * n10 I2, the Node twin (Maintainer's native rule and decision A2, 15 Nov 2026): a
 * run that reaches its own step or token limit, or its project's token budget,
 * is ANNOUNCED (one `budget.updated` line in the turn) and keeps going. Nothing
 * asks the run to stop: no Stop request, no abort, no cancelled run. The words
 * on screen say so, in all 18 languages, and never promise a stop.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  createCodevalancheAgentRunOwner,
  createInMemoryCodevalancheAgentEventStore,
  type CodevalancheAgentRunOwnerStreamEmitter,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"
import { observeCodevalancheAgentRunLimits } from "../../lib/agent/codevalancheAgentRunLimits.ts"
import { createCodevalancheWorkspaceTokenBudget } from "../../lib/agent/codevalancheWorkspaceTokenBudget.ts"
import { WORKSPACE_TOKEN_BUDGET_ENV_PREFIX } from "../../lib/ai-usage/workspaceTokenBudgetConfig.ts"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { listCodevalancheMessagePlaceholders } from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

const RUNTIME = {
  ownerId: "codevalanche-agent-run-owner",
  runtimeInstanceId: "33333333-3333-4333-8333-333333333333",
} as const

const STOP_WORDS = /\bstop/iu

/**
 * A host that still hands the owner a stop callback (an older desktop runtime):
 * the owner must never call it for a limit or a budget.
 */
function legacyStop() {
  const calls: unknown[][] = []
  return { calls, deps: { stopRunForLimit: (...args: unknown[]) => { calls.push(args) } } as Record<string, unknown> }
}

function ownerWith(extra: Record<string, unknown>, emitAll: (emit: CodevalancheAgentRunOwnerStreamEmitter) => void) {
  return createCodevalancheAgentRunOwner({
    store: createInMemoryCodevalancheAgentEventStore(),
    now: () => "2026-11-15T10:00:00.000Z",
    newId: deterministicId(),
    runtimeIdentity: RUNTIME,
    providers: {
      stream: {
        id: "stream",
        transport: "in_process",
        async execute() {
          return { ok: true, output: { content: "unused" } }
        },
        async executeStreaming(_request, emit: CodevalancheAgentRunOwnerStreamEmitter) {
          emit.started()
          emitAll(emit)
          return { ok: true, output: { content: "done" } }
        },
      },
    },
    ...extra,
  } as Parameters<typeof createCodevalancheAgentRunOwner>[0])
}

async function drive(owner: ReturnType<typeof createCodevalancheAgentRunOwner>, runId: string) {
  owner.startRun({
    runId,
    actor: { id: "local-user", kind: "local_user" as const },
    workspace: { id: "workspace_n10", rootRef: "local:C:/repo" },
    permissionSnapshot: [{ scope: "fs.read" as const, grant: "auto" as const, boundary: "run" as const }],
  })
  owner.requestTool({
    capabilityId: "fs.read_file",
    providerId: "stream",
    toolCallId: "tool_stream_1",
    toolInput: { relativePath: "README.md", timeoutMs: 60_000 },
    cancelPolicy: "boundary_only",
  })
  const state = await owner.runNextActions()
  await new Promise((resolve) => setImmediate(resolve))
  return state
}

test("a run that reaches its step limit is announced and keeps going: nothing asks it to stop", async () => {
  const legacy = legacyStop()
  const owner = ownerWith({ ...legacy.deps, runLimits: { maxSteps: 3, maxTokens: null, warnRatio: 0.6 } }, (emit) => {
    for (let index = 1; index <= 6; index += 1) emit.evidence({ kind: "stream_json", content: claudeToolUse(`toolu_${index}`) })
  })
  const state = await drive(owner, "run_n10_steps")
  const budgets = owner.events().filter((event) => event.kind === "budget.updated").map((event) => event.payload as Record<string, unknown>)
  assert.deepEqual(budgets.map((payload) => [payload.budgetId, payload.severity, payload.current, payload.limit]), [
    ["run.steps", "warning", 2, 3],
    ["run.steps", "blocked", 3, 3],
  ], "announced once at 80% and once at 100%")
  assert.deepEqual(legacy.calls, [], "no Stop request for a reached limit")
  assert.ok(!owner.events().some((event) => event.kind === "run.cancel.requested" || event.kind === "run.cancelled"), "the run is not cancelled")
  assert.notEqual(state.status, "cancelled")
  for (const payload of budgets) assert.doesNotMatch(String(payload.message), STOP_WORDS, `the turn's line never says the run is stopped: ${payload.message}`)
  const narration = foldCodevalancheAgentRunSteps(owner.events()).narration.filter((item) => item.kind === "warning")
  assert.equal(narration.length, 2)
  assert.match(narration[1]!.text, /reached its steps limit \(3\/3 steps\)/u)
  assert.match(narration[1]!.text, /keeps going/u)
})

test("a run that uses up its project's token budget is announced and keeps going: nothing asks it to stop", async () => {
  const legacy = legacyStop()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cv-n10-node-budget-"))
  const owner = ownerWith({
    ...legacy.deps,
    runLimits: { maxSteps: null, maxTokens: null, warnRatio: 0.8 },
    workspaceTokenBudget: createCodevalancheWorkspaceTokenBudget({ rootDir: root, env: { [WORKSPACE_TOKEN_BUDGET_ENV_PREFIX]: "1000" }, resolveTenantId: () => "t1" }),
  }, (emit) => {
    for (let index = 0; index < 8; index += 1) {
      emit.evidence({ kind: "stream_json", content: codexTokenUsage({ inputTokens: 250, cachedInputTokens: 50, outputTokens: 0 }) })
    }
  })
  const state = await drive(owner, "run_n10_workspace")
  const budgets = owner.events().filter((event) => event.kind === "budget.updated").map((event) => event.payload as Record<string, unknown>)
  assert.deepEqual(budgets.map((payload) => [payload.severity, payload.current]), [["warning", 800], ["blocked", 1000]])
  assert.deepEqual(legacy.calls, [], "no Stop request for a used-up budget")
  assert.ok(!owner.events().some((event) => event.kind === "run.cancel.requested" || event.kind === "run.cancelled"), "the run is not cancelled")
  assert.notEqual(state.status, "cancelled")
  for (const payload of budgets) assert.doesNotMatch(String(payload.message), STOP_WORDS, `the turn's line never says the run is stopped: ${payload.message}`)
  assert.match(String(budgets[1]!.message), /keeps going/u)
})

test("a run starting in a project that used its budget is told so, and is not told it was not started", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cv-n10-node-budget-start-"))
  const budget = createCodevalancheWorkspaceTokenBudget({ rootDir: root, env: { [WORKSPACE_TOKEN_BUDGET_ENV_PREFIX]: "100" }, resolveTenantId: () => "t1" })
  budget.observe({ runId: "run_earlier", workspaceId: "w1", runTokens: 150 })
  const said = budget.assessStart({ runId: "run_next", workspaceId: "w1" })
  assert.deepEqual(said.map((signal) => signal.severity), ["blocked"])
  assert.doesNotMatch(said[0]!.message, /not started|\bstop/iu)
  assert.match(said[0]!.message, /starts anyway|keeps going/u)
})

test("the limit watch asks for nothing: its signals carry no stop reason", () => {
  const legacy = legacyStop()
  const appended: Array<Record<string, unknown>> = []
  let seq = 0
  for (let index = 1; index <= 5; index += 1) {
    seq += 1
    observeCodevalancheAgentRunLimits(
      { ...legacy.deps, runLimits: { maxSteps: 2, maxTokens: null, warnRatio: 0.5 } } as Parameters<typeof observeCodevalancheAgentRunLimits>[0],
      { v: 1, runId: "run_n10_watch", seq, ts: "2026-11-15T10:00:00.000Z", kind: "evidence.added", payloadV: 1, payload: { kind: "stream_json", content: claudeToolUse(`toolu_w_${index}`) } } as never,
      (_kind, payload) => { appended.push(payload as Record<string, unknown>) },
    )
  }
  return new Promise<void>((resolve) => setImmediate(() => {
    assert.deepEqual(appended.map((payload) => payload.severity), ["warning", "blocked"])
    assert.deepEqual(legacy.calls, [])
    resolve()
  }))
})

test("the words for a reached limit or budget say it keeps going, in all 18 languages; no key promises a stop", async () => {
  const reached = ["studio.steps.runLimit.stepsReached", "studio.steps.runLimit.tokensReached", "studio.steps.workspaceBudget.tokensReached"]
  const warnings = ["studio.steps.runLimit.stepsWarning", "studio.steps.runLimit.tokensWarning", "studio.steps.workspaceBudget.tokensWarning"]
  const gone = ["studio.steps.runLimit.stepsStopped", "studio.steps.runLimit.tokensStopped", "studio.steps.workspaceBudget.tokensStopped"]
  const bundles = await listCodevalancheLocaleBundles()
  assert.equal(bundles.length, 18)
  const english = bundles.find((bundle) => bundle.locale === "en")!
  for (const bundle of bundles) {
    for (const key of [...reached, ...warnings]) {
      const message = bundle.messages[key]
      assert.equal(typeof message, "string", `${bundle.locale}/${key} is present`)
      const expected = key.includes("workspaceBudget") ? ["current", "limit"] : ["current", "limit", "where"]
      assert.deepEqual(listCodevalancheMessagePlaceholders(message!).sort(), expected.sort(), `${bundle.locale}/${key} placeholders`)
      if (bundle.locale !== "en") assert.notEqual(message, english.messages[key], `${bundle.locale}/${key} is translated`)
    }
    for (const key of gone) assert.equal(bundle.messages[key], undefined, `${bundle.locale}/${key} is gone`)
  }
  for (const key of [...reached, ...warnings]) assert.doesNotMatch(english.messages[key]!, STOP_WORDS, `en/${key}: ${english.messages[key]}`)
  const ui = ["CodevalancheAgentRunSteps.tsx", "codevalancheAgentRunNotice.ts"]
    .map((file) => fs.readFileSync(path.resolve(import.meta.dirname, "../../app/studio/_components", file), "utf8")).join("\n")
  for (const key of reached) assert.ok(ui.includes(key), `the turn's line uses ${key}`)
  for (const key of gone) assert.ok(!ui.includes(key), `the turn's line no longer uses ${key}`)
})

function claudeToolUse(id: string): string {
  return JSON.stringify({
    type: "assistant",
    message: { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls", description: "List files" } }] },
    parent_tool_use_id: null,
  })
}

function codexTokenUsage(last: Record<string, number>): string {
  return JSON.stringify({
    schema: "codevalanche.harness_semantic_event.v1",
    harnessId: "codex",
    eventType: "thread/tokenUsage/updated",
    raw: { tokenUsage: { last, total: last } },
  })
}

function deterministicId() {
  const counts = new Map<string, number>()
  return (prefix: string) => {
    const next = (counts.get(prefix) || 0) + 1
    counts.set(prefix, next)
    return `${prefix}_${next}`
  }
}
