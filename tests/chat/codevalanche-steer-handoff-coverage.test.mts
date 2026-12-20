import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheConversationHandoff, type ConversationHandoffMessage } from "../../lib/desktop/chat/codevalancheConversationHandoff.ts"

const codex = { harnessId: "codex", connectionId: "account-A", driverId: "lmstudio" }
const claude = { harnessId: "claude-code", connectionId: "account-B", driverId: "anthropic-cli" }
const message = (id: string, time: number, destination = codex): ConversationHandoffMessage => ({
  id, runId: "source-run", role: "user", body: id, createdAt: new Date(time).toISOString(),
  destination, nativeAccepted: true, nativeSessionId: "source-session",
})
const steer = { ...message("desktop-run-steer:source-run:intent-1", 3000), body: " exact \r\nș🙂 ", source: "steer" as const }

test("accepted Steer crosses to a new native destination once with exact text and stable provenance", () => {
  const output = buildCodevalancheConversationHandoff({ messages: [steer, { ...steer }], destination: claude,
    currentRunId: "destination-run", currentPrompt: "CURRENT", windowTokens: 65536, nativeSessionId: "destination-session" })
  assert.equal(output.currentPrompt, "CURRENT")
  assert.deepEqual(output.coveredMessageIds, ["desktop-run-steer:source-run:intent-1"])
  assert.equal(output.pendingMessages, 1)
  const row = JSON.parse(output.context.split("\n")[1]!)
  assert.equal(row.text, " exact \r\nș🙂 ")
})

test("Steer already accepted by the same native session is not sent back to it", () => {
  const output = buildCodevalancheConversationHandoff({ messages: [steer], destination: codex,
    currentRunId: "destination-run", currentPrompt: "CURRENT", windowTokens: 65536, nativeSessionId: "source-session" })
  assert.equal(output.context, "")
  const fresh = buildCodevalancheConversationHandoff({ messages: [steer], destination: codex,
    currentRunId: "destination-run", currentPrompt: "CURRENT", windowTokens: 65536, nativeSessionId: "new-session" })
  assert.equal(fresh.pendingMessages, 1)
})

test("Steer delivery cannot advance imported-history coverage over a foreign message it never received", () => {
  const original = message("original-native-prompt", 1000)
  const foreign = { ...message("FOREIGN_BETWEEN_PROMPT_AND_STEER", 2000, claude), nativeSessionId: "foreign-session" }
  const output = buildCodevalancheConversationHandoff({ messages: [original, foreign, steer], destination: codex,
    currentRunId: "destination-run", currentPrompt: "CURRENT", windowTokens: 65536, nativeSessionId: "source-session" })
  assert.match(output.context, /FOREIGN_BETWEEN_PROMPT_AND_STEER/)
  assert.doesNotMatch(output.context, /exact|original-native-prompt/)
})
