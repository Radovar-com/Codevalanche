import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()

const { localizeCodevalancheRunStatusBody, isCodevalancheRunSignInFailureBody } = await import("../../lib/localization/codevalancheRunStatusCopy.ts")
const { createCodevalancheTranslator } = await import("../../lib/localization/codevalancheLocaleMessages.ts")
const { agentChatFailureBanner } = await import("../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts")
const { translateCodevalancheStudio } = await import("../../lib/localization/codevalancheStudioLocalization.ts")

/** The engine writes these sentences in English; one changed byte and the reader would see English in every language. */
const RUST = readFileSync("desktop/native/rust/codevalanche-agent-runtime/src/runtime/provider_refusal.rs", "utf8").split("#[cfg(test)]")[0]
const sentences = [...RUST.matchAll(/^const [A-Z_]+: &str =\s*"([^"]+)";/gmu)].map(match => match[1]!)

test("every reason the engine gives for a refused turn is read in the reader's language", () => {
  assert.equal(sentences.length, 8)
  const romanian = createCodevalancheTranslator("ro")
  for (const sentence of sentences) {
    const shown = localizeCodevalancheRunStatusBody(`The run failed: ${sentence}`, romanian)
    assert.ok(!shown.includes(sentence) && !shown.includes("The run failed"), `${sentence} -> ${shown}`)
  }
})

test("a refused key offers the way to Your AIs", () => {
  const refused = sentences.find(sentence => sentence.startsWith("The AI provider did not accept your API key"))!
  assert.equal(isCodevalancheRunSignInFailureBody(`The run failed: ${refused}`), true)
  assert.equal(isCodevalancheRunSignInFailureBody(`The run failed: ${sentences.find(sentence => sentence.includes("no credit"))}`), false)
})

test("what the failed turn says is not said again above the composer", () => {
  assert.equal(agentChatFailureBanner(translateCodevalancheStudio("studio.runStatus.failureNoCredit")), null)
  assert.equal(agentChatFailureBanner("Something the turn does not say."), "Something the turn does not say.")
})

test("a screen reader never hears an internal code as the reason", async () => {
  const { buildCodevalancheRunStatusAnnouncement } = await import("../../app/studio/_components/codevalancheStudioRunStatusAnnouncement.ts")
  const said = (failedReason: string) => buildCodevalancheRunStatusAnnouncement({
    projection: { runId: "run", status: "failed", failedReason } as never, isRunningAgent: false, runningStatusLabel: "" })?.message
  assert.equal(said("claude_cli_error_result"), "Run failed")
  assert.equal(said("claude_cli_provider_key_rejected"), `Run failed: ${translateCodevalancheStudio("studio.runStatus.failureKeyRejected")}`)
  assert.equal(said("The build stopped at step 3."), "Run failed: The build stopped at step 3.")
})
