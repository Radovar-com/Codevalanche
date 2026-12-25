// The same unsent message stood in two windows. Sent again from one, it stayed in the other with "Send again";
// the queue remembers an identity only for a while (and not past New task becoming a conversation), so it could leave twice.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
let windowNumber = 1
registerHooks({ resolve(specifier, context, next) {
  const found = next(specifier, context)
  return /\/agentChatLostFollowUps\.ts$/u.test(found.url) ? { ...found, url: `${found.url}?window=${windowNumber}` } : found
} })
const source = "../../app/studio/_components/containers/agentChatLostFollowUps.ts"
type Lost = typeof import("../../app/studio/_components/containers/agentChatLostFollowUps.ts")
const first: Lost = await import(source)
windowNumber = 2
const second: Lost = await import(source)

test("an unsent message sent again in one window leaves the other window too", async () => {
  const KEY = "ws:draft-new"
  const item = first.keepAgentChatLostFollowUp({ conversationKey: KEY, words: "only once", send: { sentMessage: "only once", reason: "run_starting", retryOf: null, fastModeSubmission: null, capturedAt: undefined, executionContext: undefined } })!
  second.restoreAgentChatLostFollowUps(KEY, [item])
  let sent = 0
  for (const app of [first, second]) app.registerAgentChatLostFollowUpDoor(KEY, () => { sent += 1; return Promise.resolve("accepted") })
  assert.equal(first.sendAgentChatLostFollowUpAgain(item.id), true)
  // The other window hears of it on its own channel, some turns of the loop later.
  for (let turn = 0; turn < 20_000 && second.readAgentChatLostFollowUps("ws", "draft-new").length; turn += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(second.sendAgentChatLostFollowUpAgain(item.id), false)
  assert.equal(sent, 1)
})
