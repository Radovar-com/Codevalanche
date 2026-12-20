// H-L0-06 (bug-hunt 20261001, banda L0): the per-run Codex usage the product records (`output.codex.usage`, and from it the `lastTurn*Tokens` fields of the
// usage store) is the THREAD's cumulative `tokenUsage.total`, not the run's own usage (`tokenUsage.last`): a 2nd/3rd turn on the same conversation records the sum of all turns.
// Oracle: REAL codex.exe 0.156.1 + fake cloud with known per-response usage (turn 1: 1000/100, turn 2: 5000/500).
//
//   node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/hunt/L0/H-L0-06.test.mts
import assert from "node:assert/strict"
import test from "node:test"
import "./_helpers/codevalancheTestSandboxIsolate.mts"
import { readCodexUsage } from "../lib/desktop/codexCliRunNotificationProjection.ts"
import { createCodexNotificationHandler, type CodexNotificationState } from "../lib/desktop/codexCliRunNotificationOwner.ts"
function counters(inputTokens: number, outputTokens: number) {
  return { inputTokens, outputTokens, cachedInputTokens: 0, reasoningOutputTokens: 0 }
}

test("CONTROL H-L0-06: legacy total-only frames retain their counters", () => {
  assert.deepEqual(readCodexUsage({ last: { totalTokens: 400 }, total: counters(6000, 600) }), {
    input_tokens: 6000, output_tokens: 600, cached_input_tokens: 0, reasoning_output_tokens: 0,
  })
})

for (const credentialRoute of ["local_engine", "local_server"]) {
  test(`H-L0-06: ${credentialRoute} records only the completed turn`, () => {
    const state = { threadId: "thread-local", turnId: "turn-local", usage: null } as CodexNotificationState
    const handler = createCodexNotificationHandler({
      credentialRoute, selectedModelId: "local:model", choice: { connectionId: "local-fixture" },
      pendingFileChangePaths: new Map(), readNestedId: () => null,
      emitProtocolEvent() {}, onTokenUsage() {}, readLocalEngineContextWindow: () => null,
      stopPrefillWaiting() {},
    } as Parameters<typeof createCodexNotificationHandler>[0], state)
    handler("thread/tokenUsage/updated", {
      threadId: "thread-local", turnId: "turn-local",
      tokenUsage: { last: counters(5000, 500), total: counters(6000, 600) },
    })
    assert.equal(state.usage?.input_tokens, 5000)
    assert.equal(state.usage?.output_tokens, 500)
  })
}
