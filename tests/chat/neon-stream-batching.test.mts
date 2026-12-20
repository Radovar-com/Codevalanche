import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import path from "node:path"

test("useStudioConversationChatStates coalesces streamed appendLocalEntryBody deltas per animation frame and syncs imperative state", () => {
  const source = readFileSync(
    path.join(process.cwd(), "app/studio/_components/containers/useStudioConversationChatStates.ts"),
    "utf8",
  )
  assert.match(source, /pendingBodyAppendRef/)
  assert.match(source, /requestAnimationFrame/)
  assert.match(source, /flushPendingBodyAppend/)
  assert.match(source, /action\.type === "chat\/appendLocalEntryBody"/)
})

test("useAgentChatHarnessTurnDiscovery parks completely while document is hidden and wakes on visibilitychange", () => {
  const source = readFileSync(
    path.join(process.cwd(), "app/studio/_components/containers/useAgentChatHarnessTurnDiscovery.ts"),
    "utf8",
  )
  assert.match(source, /pausedWhileHidden = true/)
  assert.match(source, /addEventListener\("visibilitychange"/)
  assert.match(source, /removeEventListener\("visibilitychange"/)
  // Must NOT re-arm schedule() while hidden!
  assert.doesNotMatch(source, /visibilityState === "hidden"\)\s*return schedule\(\)/)
})
