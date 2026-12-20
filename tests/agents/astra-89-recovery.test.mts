import assert from "node:assert/strict"
import test from "node:test"
import { waitForCodevalancheDesktopLocalAiEngineRestart } from "../../lib/desktop/local-models/codevalancheDesktopLocalAiRecovery.ts"

test("ASTRA-89 one failed recovery asks for exactly one automatic start, including after simulated wake", async context => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 })
  let starts = 0, probes = 0
  const controller = new AbortController()
  const waiting = waitForCodevalancheDesktopLocalAiEngineRestart({
    provider: "llama-server", baseUrl: "http://127.0.0.1:19999", modelId: "fixture", messages: [],
  }, async () => { probes++; return { ok: false, json: async () => ({}) } }, controller.signal,
  async () => { starts++; throw new Error("engine cannot start") })
  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve() }
  try {
    await flush()
    for (const step of [250, 500, 1000, 2000, 2000, 2000]) { context.mock.timers.tick(step); await flush() }
    assert.equal(starts, 1, "a failed start must not become an automatic restart loop")
    assert.ok(probes >= 5, "health observation keeps its bounded backoff")
    context.mock.timers.tick(30_000)
    await flush()
    assert.equal(await waiting, false)
    assert.equal(starts, 1)
  } finally { controller.abort(); await waiting }
})
