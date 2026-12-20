import assert from "node:assert/strict"
import test from "node:test"
import {
  armCodevalancheStudioComposerSendOnOpen,
  readCodevalancheStudioComposerSendOnOpenToken,
  decideCodevalancheStudioComposerSendOnOpen,
} from "../../app/studio/_components/codevalancheStudioComposerFirstRun.ts"

const local = { modelId: "creator-local:fixture-dense", modelChoice: { driverId: "creator-local", modelId: "fixture-dense", connectionId: "local-endpoint", harnessId: "codex", harnessConnectionId: "local-codex" } }
const cloud = { modelId: "openai:fixture-cloud", modelChoice: { driverId: "openai", modelId: "fixture-cloud", connectionId: "cloud-account-A", harnessId: "codex", harnessConnectionId: "cloud-codex" } }
function armed(binding: typeof local | typeof cloud) {
  const entries = new Map<string, string>()
  const storage = { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value) }, removeItem: (key: string) => { entries.delete(key) } }
  armCodevalancheStudioComposerSendOnOpen({ storage, workspaceId: "project", conversationId: "draft-new", prompt: "  private task\n", nowMs: 100, modelBinding: binding } as never)
  return readCodevalancheStudioComposerSendOnOpenToken([...entries.values()][0])
}
const decide = (token: ReturnType<typeof armed>, modelBinding: unknown, extra: Record<string, unknown> = {}) => decideCodevalancheStudioComposerSendOnOpen({ token, workspaceId: "project", conversationId: "draft-new", body: "  private task\n", canSubmit: true, nowMs: 101, modelBinding, ...extra } as never)

test("onboarding local choice cannot auto-submit the cloud default", () => {
  assert.equal(decide(armed(local), cloud), "discard")
})
test("onboarding cloud account A cannot auto-submit account B or a different harness", () => {
  assert.equal(decide(armed(cloud), cloud), "send", "the exact chosen cloud account remains runnable")
  for (const modelBinding of [
    { ...cloud, modelChoice: { ...cloud.modelChoice, connectionId: "cloud-account-B" } },
    { ...cloud, modelChoice: { ...cloud.modelChoice, harnessConnectionId: "other-harness-account" } },
    { ...cloud, modelChoice: { ...cloud.modelChoice, harnessId: "deepseek-harness" } },
  ]) assert.equal(decide(armed(cloud), modelBinding), "discard")
})
test("exact chosen model/account/harness survives the token round trip and sends only when ready", () => {
  const token = armed(local)
  assert.deepEqual((token as unknown as { modelBinding: unknown }).modelBinding, local)
  assert.equal(decide(token, local), "send")
  assert.equal(decide(token, local, { canSubmit: false }), "wait")
  assert.equal(decide(token, null), "discard")
})
test("bound token keeps text, workspace, conversation and expiry controls", () => {
  const token = armed(local)
  assert.equal(decide(token, local, { body: "edited" }), "discard")
  assert.equal(decide(token, local, { body: "" }), "wait")
  assert.equal(decide(token, local, { workspaceId: "other" }), "ignore")
  assert.equal(decide(token, local, { conversationId: "other" }), "ignore")
  assert.equal(decide(token, local, { nowMs: 100000 }), "discard")
})
test("malformed explicit binding cannot become an unbound legacy auto-send", () => {
  const raw = JSON.stringify({ workspaceId: "project", conversationId: "draft-new", prompt: "private", expiresAtMs: 1000, modelBinding: { modelId: "cloud" } })
  assert.equal(readCodevalancheStudioComposerSendOnOpenToken(raw), null)
})

test("a catalog still loading waits for the chosen binding instead of discarding the first task", () => {
  assert.equal(decide(armed(local), null, { canSubmit: false, bindingLoading: true }), "wait")
})
test("a changed authority generation blocks an automatic send even when model/account/harness ids match", () => {
  const token = armed({ ...local, catalogGeneration: "world-before" } as never)
  assert.equal(decide(token, { ...local, catalogGeneration: "world-after" }), "discard")
})
