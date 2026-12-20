import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { createCodevalancheChatState } from "../../lib/agent/codevalancheChatState.ts"

// P09 P0b: the chat state owner holds no run-state slice of its own. The run's
// state is the engine's, passed in by the caller; the owner never folds it
// from events (no product caller asked for the `kernel` slice).

test("the chat state owner does not fold a run state from events", () => {
  const owner = createCodevalancheChatState({ kernel: true, steps: true } as Parameters<typeof createCodevalancheChatState>[0])
  owner.acceptAgentEvent({ v: 1, runId: "run_p0b", seq: 1, kind: "run.cancelled", payloadV: 1, ts: "2026-12-05T00:00:01.000Z", payload: {} })
  assert.equal(Object.hasOwn(owner.snapshot(), "runState"), false, "no runState slice in the snapshot")
})

test("the chat state owner does not import the client run reducer", () => {
  const source = readFileSync(path.join(import.meta.dirname, "..", "..", "lib", "agent", "codevalancheChatState.ts"), "utf8")
  assert.doesNotMatch(source, /applyCodevalancheChatKernelEvent|codevalancheChatKernelState/u)
})
