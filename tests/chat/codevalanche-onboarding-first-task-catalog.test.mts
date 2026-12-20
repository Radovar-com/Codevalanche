import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import type { CodevalancheChatModelOption } from "../../app/studio/_components/codevalancheStudioModelPickerCatalog.ts"
import test from "node:test"
import { listCodevalancheOnboardingFirstTaskChoices } from "../../app/studio/_components/onboarding/useCodevalancheOnboardingFirstTaskBinding.ts"
import { resolveCodevalancheFirstRunComposerBinding } from "../../app/studio/_components/onboarding/useCodevalancheFirstRunComposerBinding.ts"
import { readCodevalancheStudioComposerSendOnOpenToken } from "../../app/studio/_components/codevalancheStudioComposerFirstRun.ts"
function model(driver = "creator-local", id = "dense") {
  return { id: `${driver}:${id}`, label: id, provider: driver, providerStatus: "ready", modelChoice: { driverId: driver, modelId: id, connectionId: `${driver}-A`, harnessId: "codex" }, harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }] } as CodevalancheChatModelOption
}
test("chosen local route only offers runnable local bindings even with cloud as default", () => {
  const local = model(), cloud = { ...model("openai", "cloud"), isDefault: true }
  const choices = listCodevalancheOnboardingFirstTaskChoices({ models: [cloud, local], connections: [] }, "local", "openai")
  assert.deepEqual(choices.map((choice) => choice.binding.modelId), ["creator-local:dense"])
  assert.match(choices[0].label, /dense.*Codex/)
  assert.equal(listCodevalancheOnboardingFirstTaskChoices({ models: [cloud], connections: [] }, "local", "openai").length, 0)
})
test("the guide never offers an unknown, missing, revoked or non-executable binding", () => {
  for (const broken of [{ ...model(), modelChoice: undefined }, { ...model(), providerStatus: "missing_secret" }, { ...model(), harnessAvailability: [] }, { ...model(), localLaunch: "not_admitted" }]) {
    assert.equal(listCodevalancheOnboardingFirstTaskChoices({ models: [broken as never], connections: [] }, "local", "openai").length, 0)
  }
})
test("account A chosen in the guide overrides B only in the target conversation's existing selections", () => {
  const option = { ...model("openai", "cloud"), modelChoice: { ...model("openai", "cloud").modelChoice, connectionId: "openai-B" }, connections: [ { connectionId: "openai-A", profileId: "A", alias: "Personal", isActive: false }, { connectionId: "openai-B", profileId: "B", alias: "Work", isActive: true } ] } as never
  const choices = listCodevalancheOnboardingFirstTaskChoices({ models: [option], connections: [] }, "api_key", "openai")
  assert.equal(choices.length, 2)
  const chosen = choices.find((choice) => choice.binding.modelChoice.connectionId === "openai-A")!
  assert.match(chosen.label, /Personal/)
  const raw = JSON.stringify({ workspaceId: "workspace", conversationId: "draft-new", prompt: "private", expiresAtMs: 1000, modelBinding: chosen.binding })
  const accounts = Object.freeze({ anthropic: "other-conversation-account" }), harnesses = Object.freeze({})
  const input = { raw, workspaceId: "workspace", conversationId: "draft-new", options: [option], connections: [], accounts, harnesses, nowMs: 1 }
  assert.deepEqual(resolveCodevalancheFirstRunComposerBinding(input), { accounts: { anthropic: "other-conversation-account", openai: "openai-A" }, harnesses: { openai: "codex" } })
  assert.deepEqual(accounts, { anthropic: "other-conversation-account" })
  assert.equal(resolveCodevalancheFirstRunComposerBinding({ ...input, conversationId: "other" }).accounts, accounts)
  assert.equal(resolveCodevalancheFirstRunComposerBinding({ ...input, nowMs: 1001 }).accounts, accounts)
  const revoked = { ...option, connections: option.connections.filter((account: { connectionId: string }) => account.connectionId !== "openai-A") }
  assert.equal(resolveCodevalancheFirstRunComposerBinding({ ...input, options: [revoked] }).accounts, accounts)
  assert.ok(readCodevalancheStudioComposerSendOnOpenToken(raw)?.modelBinding)
})
