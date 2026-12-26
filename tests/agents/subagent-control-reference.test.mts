import assert from "node:assert/strict"
import test from "node:test"
import { createCodexCliSubagentControl } from "../_legacy_oracles/codexCliSubagentControl.ts"

test("the retained control keeps the native oracle's start, steer and interrupt requests distinct", async () => {
  const calls: unknown[] = []
  const control = createCodexCliSubagentControl({
    isSubagent: child => child === "live" || child === "idle",
    turnOf: child => child === "live" ? "turn-a" : null,
    request: async (method, params, timeout) => { calls.push([method, params, timeout]) },
  })
  const message = { action: "message" as const, message: "fixture", messageId: "m" }
  assert.deepEqual(await control({ action: "stop", childId: "missing" }), { ok: false, error: "child_unknown" })
  assert.deepEqual(await control({ action: "stop", childId: "idle" }), { ok: false, error: "child_not_running" })
  assert.deepEqual(await control({ ...message, message: " ", childId: "live" }), { ok: false, error: "message_empty" })
  assert.deepEqual(calls, [])
  assert.deepEqual(await control({ ...message, childId: "idle" }), { ok: true })
  assert.deepEqual(await control({ ...message, childId: "live" }), { ok: true })
  assert.deepEqual(await control({ action: "stop", childId: "live" }), { ok: true })
  const input = [{ type: "text", text: "fixture", text_elements: [] }]
  assert.deepEqual(calls, [
    ["turn/start", { threadId: "idle", input }, 8000],
    ["turn/steer", { threadId: "live", expectedTurnId: "turn-a", input, clientUserMessageId: "m" }, 8000],
    ["turn/interrupt", { threadId: "live", turnId: "turn-a" }, 8000],
  ])
})
