import assert from "node:assert/strict"
import test from "node:test"
import { addCodevalancheConfiguredKeyModels } from "../../lib/desktop/codevalancheDesktopConfiguredKeyModels.ts"
import { createCodevalancheDesktopCliAutoUpdateLifecycle } from "../../lib/desktop/codevalancheDesktopCliAutoUpdateLifecycle.ts"
import { buildAiConnectionLimitsLeft } from "../../app/studio/settings/_components/aiConnectionLimitsLeftModel.ts"

// Owner, 22 Dec 2026: a model a provider releases appears on its own, without an app release.

const row = (id: string, more = {}) => {
  const [driverId, modelId] = id.split(/:(.*)/su)
  return { id, label: id, provider: driverId, providerStatus: "ready", reasoningEfforts: ["high"], isDefault: true,
    harnessAvailability: [{ harnessId: "claude-code", executable: true }],
    modelChoice: { connectionId: "legacy", driverId, modelId, harnessId: "claude-code" }, ...more }
}
const key = (driverId: string, ids: string[], more = {}) => ({ kind: "api_key", connectionId: "uuid", driverId,
  modelReferences: ids.map(modelId => ({ modelId, source: "live-discovery", scope: "connection" })), ...more })
const offered = (answer: object) => addCodevalancheConfiguredKeyModels(structuredClone(answer) as never) as unknown as {
  models: ReturnType<typeof row>[]; catalogModels: ReturnType<typeof row>[] }
const ids = (rows: { id: string }[]) => rows.map(value => value.id)

test("a chat model the saved key lists is offered in the chat, bound like the provider's other rows", () => {
  const rows = [row("deepseek:deepseek-v4-pro")]
  const answer = offered({ models: rows, catalogModels: rows, configuredConnectionInventory: { entries: [
    key("deepseek", ["deepseek:deepseek-v4-pro", "deepseek:deepseek-v9-pro", "deepseek:deepseek-embedding-2"])] } })
  assert.deepEqual(ids(answer.models), ["deepseek:deepseek-v4-pro", "deepseek:deepseek-v9-pro"])
  assert.deepEqual(ids(answer.catalogModels), ids(answer.models))
  const added = answer.models[1]!
  assert.equal(added.label, "Deepseek V9 Pro")
  assert.deepEqual(added.modelChoice, { connectionId: "legacy", driverId: "deepseek", modelId: "deepseek-v9-pro", harnessId: "claude-code" })
  assert.equal("reasoningEfforts" in added || "isDefault" in added, false)
})

test("a hidden model stays hidden, and nothing is offered where nothing says how it would run", () => {
  const rows = [row("anthropic:claude-opus-5-5")]
  const listed = ["anthropic:claude-opus-9", "anthropic:claude-opus-5-5"]
  const hidden = offered({ models: rows, catalogModels: rows, configuredConnectionInventory: { entries: [
    key("anthropic", listed, { modelPresentation: { hiddenModelIds: ["anthropic:claude-opus-9"] } })] } })
  assert.deepEqual([ids(hidden.models), ids(hidden.catalogModels)], [["anthropic:claude-opus-5-5"], ["anthropic:claude-opus-5-5", "anthropic:claude-opus-9"]])
  const stopped = row("anthropic:claude-opus-5-5", { harnessAvailability: [{ harnessId: "claude-code", executable: false }] })
  assert.deepEqual(ids(offered({ models: [stopped], configuredConnectionInventory: { entries: [key("anthropic", listed)] } }).models), ["anthropic:claude-opus-5-5"])
  for (const entry of [key("grok", ["grok:grok-9"]), key("anthropic", listed, { managedConfiguration: { enabledForNewRuns: false } }),
    { ...key("anthropic", listed), kind: "native_account" }]) {
    assert.deepEqual(ids(offered({ models: rows, configuredConnectionInventory: { entries: [entry] } }).models), ["anthropic:claude-opus-5-5"])
  }
})

test("an OpenAI key offers only what Codex runs", () => {
  const answer = offered({ models: [row("openai:gpt-6-sol"), row("codex:gpt-9-sol")], configuredConnectionInventory: { entries: [
    key("openai", ["openai:gpt-9-sol", "openai:gpt-9-luna"])] } })
  assert.deepEqual(ids(answer.models), ["openai:gpt-6-sol", "codex:gpt-9-sol", "openai:gpt-9-sol"])
})

const claude = (update: object | undefined, kind = "claude_native_self_update") => ({ providers: [{ cli: { cliId: "claude", updateRoute: { kind }, update } }] }) as never
const behind = { kind: "update_available", installedVersion: "2.1.353", latestVersion: "2.1.355", channel: "claude-code-release" }

test("a Claude Code behind its own channel is updated in the background, and nothing else about it is", async () => {
  const run = async (inventory: ReturnType<typeof claude>) => {
    let now = 0
    const lifecycle = createCodevalancheDesktopCliAutoUpdateLifecycle({ now: () => now, readEnabled: async () => ({ ok: true, enabled: true }),
      readInventory: async () => inventory, readInUse: async () => false, apply: async candidate => ({ kind: "updated", version: candidate.target }) })
    now = 60_000
    const answer = await lifecycle.tick()
    assert.ok(answer.outcome === "ran")
    return answer
  }
  assert.deepEqual((await run(claude(behind))).attempts.map(({ cliId, target }) => ({ cliId, target })), [{ cliId: "claude", target: "2.1.355" }])
  for (const [inventory, reason] of [
    [claude({ ...behind, kind: "up_to_date" }), "up_to_date"],
    [claude({ kind: "unknown", reason: "no_release_channel", detail: "" }), "not_qualified"],
    [claude(undefined), "not_qualified"],
    [claude(behind, "unavailable"), "route_unavailable"],
  ] as const) {
    const answer = await run(inventory)
    assert.deepEqual([answer.attempts.length, answer.skipped[0]?.reason], [0, reason])
  }
})

test("a Claude Code in use waits; idle, it is updated once", async () => {
  let now = 0, inUse = true
  const applied: unknown[] = []
  const lifecycle = createCodevalancheDesktopCliAutoUpdateLifecycle({ now: () => now,
    readEnabled: async () => ({ ok: true, enabled: true }), readInventory: async () => claude(behind), readInUse: async () => inUse,
    apply: async candidate => { applied.push(candidate); return { kind: "updated", version: candidate.target } } })
  now = 60_000; await lifecycle.tick()
  assert.equal(applied.length, 0)
  inUse = false; now += 2 * 60_000; await lifecycle.tick()
  now += 24 * 60 * 60_000; await lifecycle.tick()
  assert.deepEqual(applied, [{ cliId: "claude", target: "2.1.355" }])
})

test("the Limits left bar draws what is left, like the text beside it", () => {
  const nowMs = Date.parse("2026-12-22T06:00:00Z")
  const { rows } = buildAiConnectionLimitsLeft({ providerId: "codex", nowMs, usage: { rateLimitObservedAt: nowMs, rateLimitWindows: [
    { windowName: "five_hour", usedPercent: 4, resetsAt: nowMs + 3_600_000 }, { windowName: "seven_day", usedPercent: 92, resetsAt: nowMs + 3_600_000 },
  ] } as never })
  assert.deepEqual(rows.map(value => [value.percentText, value.percentValue, value.tone]), [["96% left", 96, "ok"], ["8% left", 8, "danger"]])
})
