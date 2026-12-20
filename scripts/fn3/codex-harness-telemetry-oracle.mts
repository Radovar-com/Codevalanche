// L5h: the harness telemetry lines of a managed local Codex run, for
// desktop/native/rust/codevalanche-agent-runtime/src/provider_routes/harness_telemetry.rs.
// Runs Node's real envelope builders, the real generation-progress poller (with
// a scripted fetch and a recording timer) and the real model-loading notice
// (`createManagedLocalPreparation`'s progress handler, with a scripted wait and
// clock). Nothing real is read: no engine, no network. Writes
// tests/fixtures/fn3-agent-runtime/codex-harness-telemetry-node.json.
//
//   node scripts/fn3/codex-harness-telemetry-oracle.mts
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

assert.equal(process.version, "v24.18.1")
const root = path.resolve(import.meta.dirname, "../..")
const out = path.join(root, "tests/fixtures/fn3-agent-runtime/codex-harness-telemetry-node.json")
const telemetry = await import("../../lib/agent/codevalancheAgentHarnessTelemetry.ts")
const progress = await import("../../lib/desktop/codexCliLocalGenerationProgress.ts")
const preparation = await import("../../lib/desktop/local-models/codexCliManagedLocalPreparation.ts")
const instance = await import("../../lib/desktop/local-models/codexCliManagedLocalInstance.ts")

// ---------------------------------------------------------------- envelopes
const counts: unknown[] = [null, 0, 1, 12345, -3, 1.5, 9_007_199_254_740_991, 9_007_199_254_740_992, 1e300]
const elapsed: unknown[] = [0, 5000, 10_000, -1, 1.5, 9_007_199_254_740_991, 9_007_199_254_740_992, 1e300]
const waiting = counts.flatMap((promptTokens) => elapsed.map((elapsedMs) => ({
  promptTokens, elapsedMs, line: telemetry.buildCodevalancheHarnessWaitingEnvelope({ source: "codex_cli", promptTokens, elapsedMs }),
})))
const labels: unknown[] = ["Qwen3 27B", "  A \n\t B  ", "", "  ", null, "x".repeat(130), "日本".repeat(80), "😀".repeat(70), "a\u00a0b\u2003c\ufeffd", "tab\tsep", "\u200bzero", "a\u0085b", "\u0085lead", "x\u2028y\u2029z\u180ew"]
const loading = labels.flatMap((modelLabel) => [0, 5000, 7, -2, 2.5].map((elapsedMs) => ({
  modelLabel, elapsedMs, line: telemetry.buildCodevalancheHarnessModelLoadingEnvelope({ source: "codex_cli", modelLabel, elapsedMs }),
})))
const ext = (over: Record<string, unknown>) => ({ codevalanche: { promptTokens: 12, promptMs: 34, predictedTokens: 56, predictedMs: 78, ...over } })
const usages: unknown[] = [
  null, 7, "x", [], {}, { codevalanche: null }, { codevalanche: [] }, { codevalanche: "x" },
  ext({}), ext({ promptTokens: 0 }), ext({ promptMs: 0 }), ext({ predictedTokens: 0 }), ext({ predictedMs: 0 }),
  ext({ promptTokens: -1 }), ext({ promptMs: 1.5 }), ext({ predictedTokens: "5" }), ext({ predictedMs: null }), ext({ promptTokens: undefined }),
  ext({ promptTokens: 9_007_199_254_740_991 }), ext({ predictedMs: 9_007_199_254_740_992 }), ext({ promptMs: -0 }),
  { ...ext({}), total: 5 }, { codevalanche: { promptTokens: 1, promptMs: 2, predictedTokens: 3 } },
]
const speeds = usages.map((usage) => ({ usage, line: telemetry.buildCodevalancheHarnessGenerationSpeedEnvelope({ source: "codex_cli", usage }) }))

// ---------------------------------------------------------------- the poller
type Step = { kind: "json"; body: unknown } | { kind: "status"; status: number } | { kind: "throw" } | { kind: "badjson" }
const speedBody = (n: number) => ({ codevalanche: { promptTokens: 10 + n, promptMs: 20, predictedTokens: 30, predictedMs: 40 } })
const scenarios: Array<{ name: string; steps: Step[] }> = [
  { name: "changing then repeating", steps: [{ kind: "json", body: speedBody(1) }, { kind: "json", body: speedBody(1) }, { kind: "json", body: speedBody(2) }, { kind: "json", body: speedBody(2) }, { kind: "json", body: speedBody(1) }] },
  { name: "bodies with no measurement are answered polls", steps: [{ kind: "json", body: {} }, { kind: "json", body: null }, { kind: "json", body: [] }, { kind: "json", body: ext({ predictedMs: 0 }) }, { kind: "json", body: speedBody(3) }] },
  { name: "a failure backs off and an answer resets it", steps: [{ kind: "status", status: 503 }, { kind: "throw" }, { kind: "json", body: speedBody(1) }, { kind: "badjson" }, { kind: "json", body: speedBody(2) }] },
  { name: "six failures in a row end the poller", steps: Array.from({ length: 9 }, () => ({ kind: "status", status: 500 }) as Step) },
  { name: "five failures then an answer keep it alive", steps: [...Array.from({ length: 5 }, () => ({ kind: "throw" }) as Step), { kind: "json", body: speedBody(1) }, { kind: "throw" }, { kind: "json", body: speedBody(1) }] },
  { name: "mixed failure kinds count alike", steps: [{ kind: "status", status: 404 }, { kind: "badjson" }, { kind: "throw" }, { kind: "status", status: 502 }, { kind: "badjson" }, { kind: "throw" }, { kind: "json", body: speedBody(9) }] },
  { name: "answer, then six failures", steps: [{ kind: "json", body: speedBody(1) }, ...Array.from({ length: 7 }, () => ({ kind: "throw" }) as Step)] },
]
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout
const poller: unknown[] = []
for (const intervalMs of [1000, 250]) {
  for (const scenario of scenarios) {
    const delays: number[] = []
    const live = new Set<number>()
    let next = 1
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = next++
      delays.push(ms as number)
      live.add(id)
      queueMicrotask(() => { if (live.delete(id)) fn() })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id?: number) => { live.delete(id as number) }) as typeof clearTimeout
    const outer = new AbortController()
    const lines: string[] = []
    const calls: Array<{ url: string; auth: string | undefined }> = []
    const steps = [...scenario.steps]
    const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, auth: init.headers.Authorization })
      const step = steps.shift()
      if (!step) { outer.abort(); throw new Error("script exhausted") }
      if (step.kind === "throw") throw new Error("down")
      if (step.kind === "status") return new Response("x", { status: step.status })
      if (step.kind === "badjson") return new Response("{not json", { status: 200 })
      return new Response(JSON.stringify(step.body), { status: 200 })
    }
    const stop = progress.startManagedLocalGenerationProgress({ baseUrl: "http://127.0.0.1:11540", token: "synthetic-engine-token-0005", runId: "run-0005",
      signal: outer.signal, emit: (line: string) => lines.push(line), fetchImpl, intervalMs })
    for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve))
    stop()
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    poller.push({ name: scenario.name, intervalMs, steps: scenario.steps, lines, delays, fetches: calls.length, firstCall: calls[0] ?? null })
  }
}
const origins: unknown[] = []
for (const baseUrl of ["http://127.0.0.1:11540", "http://localhost:3", "http://[::1]:9", "https://127.0.0.1:1", "http://192.168.0.2:1", "http://example.invalid", "nope"]) {
  const calls: string[] = []
  const outer = new AbortController()
  const stop = (() => { try { return progress.startManagedLocalGenerationProgress({ baseUrl, token: "t", runId: "run-0005", signal: outer.signal, emit: () => {},
    fetchImpl: async (url: string) => { calls.push(url); outer.abort(); throw new Error("x") } }) } catch (error) { return null } })()
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
  stop?.()
  origins.push({ baseUrl, threw: stop === null, urls: calls })
}

// ---------------------------------------------------------------- the loading notice
type Item = { now: number; statusRead: string; observedStatus: string; observedTag: string | null; elapsedMs: number; loadRequested?: boolean }
const TAG = "deepseek-r1:14b"
const item = (now: number, observedStatus: string, extra: Partial<Item> = {}): Item => ({ now, statusRead: "answered", observedStatus, observedTag: TAG, elapsedMs: now, ...extra })
const noticeScripts: Array<{ name: string; items: Item[] }> = [
  { name: "starting speaks at once and then every beat", items: [item(0, "starting"), item(1000, "starting"), item(4999, "starting"), item(5000, "starting"), item(9000, "starting"), item(10_000, "starting"), item(15_001, "starting")] },
  { name: "other statuses are silent", items: [item(0, "installed_stopped"), item(100, "ready"), item(200, "busy"), item(300, "error"), item(400, "unknown"), item(500, "starting")] },
  { name: "another model is silent", items: [item(0, "starting", { observedTag: "other" }), item(10, "starting", { observedTag: null }), item(20, "starting")] },
  { name: "unanswered reads are silent", items: [item(0, "starting", { statusRead: "timed_out" }), item(10, "starting", { statusRead: "unavailable" }), item(20, "starting")] },
  { name: "a load request is not a notice", items: [item(0, "installed_stopped", { loadRequested: true }), item(50, "starting", { loadRequested: true }), item(60, "starting")] },
  { name: "the beat is measured from the last notice", items: [item(100, "starting"), item(5099, "starting"), item(5100, "starting"), item(10_099, "starting"), item(10_100, "starting")] },
  { name: "elapsed differs from the clock", items: [{ ...item(0, "starting"), elapsedMs: 120 }, { ...item(6000, "starting"), elapsedMs: 4000 }, { ...item(12_000, "starting"), elapsedMs: 123_456 }] },
]
const notices: unknown[] = []
for (const script of noticeScripts) {
  let clock = 0
  const spoken: number[] = []
  const prepared = preparation.createManagedLocalPreparation({
    runId: "run-0005", signal: new AbortController().signal, modelId: "creator-local:" + TAG, modelTag: TAG, modelLabel: "Local model",
    now: () => clock, trace: () => {}, onLoading: (elapsedMs: number) => spoken.push(elapsedMs),
    wait: async (input: { onProgress: (p: unknown) => void }) => {
      for (const it of script.items) {
        clock = it.now
        input.onProgress({ operationId: "op", modelId: "m", modelTag: TAG, phase: "loading", engineGeneration: 1, observedStatus: it.observedStatus, observedTag: it.observedTag,
          statusRead: it.statusRead, elapsedMs: it.elapsedMs, ...(it.loadRequested ? { loadRequested: true } : {}) })
      }
      return { ok: true }
    },
  })
  await prepared.modelReady
  await prepared.dispose()
  notices.push({ name: script.name, items: script.items, spoken })
}
assert.ok((notices[0] as { spoken: number[] }).spoken.length >= 3)
assert.equal(instance.opaqueLocalCorrelationId("run-0005").length, 64)

const body = JSON.stringify({ opaqueRunId: instance.opaqueLocalCorrelationId("run-0005"), waiting, loading, speeds, poller, origins, notices }, null, 1) + "\n"
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, body)
console.log(`wrote ${path.relative(root, out)} (${body.length} bytes)`)
