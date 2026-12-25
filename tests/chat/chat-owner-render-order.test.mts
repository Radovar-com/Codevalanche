import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { renderOrderViolations } from "./agent-chat-container-render-order.test.mts"

const hooks = [
  "useAgentChatSessionState",
  "useAgentChatModelAccess",
  "useAgentChatDraftAttachments",
  "useAgentChatComposerQueue",
  "useAgentChatRunStream",
  "useAgentChatTranscript",
  "useAgentChatDelivery",
]

for (const hook of hooks) {
  test(`${hook} initializes render inputs before reading them`, () => {
    const source = readFileSync(new URL(`../../app/studio/_components/containers/${hook}.ts`, import.meta.url), "utf8")
    assert.deepEqual(renderOrderViolations(source, hook), [])
  })
}
