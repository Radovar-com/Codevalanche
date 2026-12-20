import assert from "node:assert/strict"
import test from "node:test"
import { readAgentChatSavedConversationModel } from "../../app/studio/_components/containers/agentChatSavedConversationModel.ts"

// Defect D (1.1.85.2): ONE rule for "the model this conversation chose", shared
// by the opening restore and the late repair when its report arrives later.
const SOL = { connectionId: "0123456789abcdef0123456789abcdef", driverId: "codex", harnessId: "codex", modelId: "gpt-6-sol" }
const always = () => true
const never = () => false

test("a restorable saved choice is the conversation's model, with the choice's own effort", () => {
  assert.deepEqual(readAgentChatSavedConversationModel({ modelId: "codex:gpt-6-sol", modelPreference: { modelChoice: SOL, reasoningEffort: "high" }, reasoningEffort: "low" }, always),
    { kind: "choice", modelChoice: SOL, reasoningEffort: "high" })
})

test("a stale saved choice is no choice, and its legacy modelId mirror does not stand in for it", () => {
  assert.equal(readAgentChatSavedConversationModel({ modelId: "codex:gpt-6-sol", modelPreference: { modelChoice: SOL, reasoningEffort: "high" } }, never), null)
})

test("a legacy conversation with only a model id keeps it and the conversation's effort", () => {
  assert.deepEqual(readAgentChatSavedConversationModel({ modelId: " codex:gpt-6-sol ", reasoningEffort: "medium" }, never),
    { kind: "model", modelId: "codex:gpt-6-sol", reasoningEffort: "medium" })
})

test("no report yet, or a report with no model, is nothing to restore", () => {
  assert.equal(readAgentChatSavedConversationModel(null, always), null)
  assert.equal(readAgentChatSavedConversationModel(undefined, always), null)
  assert.equal(readAgentChatSavedConversationModel({ modelId: "  ", modelPreference: null, reasoningEffort: "high" }, always), null)
})

test("the restorable check sees exactly the saved choice", () => {
  const seen: unknown[] = []
  readAgentChatSavedConversationModel({ modelPreference: { modelChoice: SOL } }, choice => { seen.push(choice); return true })
  assert.deepEqual(seen, [SOL])
})
