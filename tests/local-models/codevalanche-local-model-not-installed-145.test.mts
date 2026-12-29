import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import test from "node:test"

import { findCodevalancheDesktopLocalAiMissingDefaultModelTag } from "../../app/studio/settings/_components/codevalancheDesktopLocalAiSectionHelpers.ts"
import {
  formatCodevalancheAgentFailureClassSentence,
  readCodevalancheAgentFailureClassKey,
} from "../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"

/**
 * #145 (live register, 12 Oct 2026): the owner's settings named three local
 * models this PC does not have, and nothing said so. Measured: the live model
 * list held only deepseek-r1:14b, gemma4:26b-a4b and qwen3.8:27b.
 */
const OWNER_INSTALLED = ["creator-local:deepseek-r1:14b", "creator-local:gemma4:26b-a4b", "creator-local:qwen3.8:27b"]

test("Settings names a default model for new conversations that is no longer installed (#145)", () => {
  const status = { available: true, installedModelIds: OWNER_INSTALLED }
  assert.equal(
    findCodevalancheDesktopLocalAiMissingDefaultModelTag({ defaultModelId: "creator-local:qwen2.5:0.5b", status, installedModelIds: [] }),
    "qwen2.5:0.5b",
  )
  assert.equal(
    findCodevalancheDesktopLocalAiMissingDefaultModelTag({ defaultModelId: " creator-local:qwen3-coder:30b ", status, installedModelIds: [] }),
    "qwen3-coder:30b",
  )
})

test("an installed, imported or cloud default, or no evidence yet, is never called missing (#145)", () => {
  const status = { available: true, installedModelIds: OWNER_INSTALLED }
  const missing = (defaultModelId: string | null, input: Partial<Parameters<typeof findCodevalancheDesktopLocalAiMissingDefaultModelTag>[0]> = {}) =>
    findCodevalancheDesktopLocalAiMissingDefaultModelTag({ defaultModelId, status, installedModelIds: [], ...input })
  assert.equal(missing("creator-local:qwen3.8:27b"), null, "installed")
  assert.equal(missing("creator-local:import-1a2b3c4d", { installedModelIds: ["creator-local:import-1a2b3c4d"] }), null, "an imported file")
  assert.equal(missing("claude-sonnet-4-5"), null, "a cloud model")
  assert.equal(missing(null), null, "no default")
  assert.equal(missing("creator-local:"), null, "no tag")
  assert.equal(missing("creator-local:qwen2.5:0.5b", { status: null }), null, "the status has not loaded")
  assert.equal(
    missing("creator-local:qwen2.5:0.5b", { status: { available: false, installedModelIds: [] } }),
    null,
    "an engine that answers nothing and lists nothing is no evidence",
  )
  assert.equal(
    missing("creator-local:qwen2.5:0.5b", { status: { available: false, installedModelIds: OWNER_INSTALLED } }),
    "qwen2.5:0.5b",
    "the installed list read from disk while the engine is down still counts",
  )
})

test("a run on a model this PC does not have ends on one plain sentence with the way out, not the refusal's prose (#145)", () => {
  const expected = "This local model is no longer installed on this PC. Choose an installed model, or download it again under Local Models."
  for (const [code, message] of [
    // The start every local run waits through; the native side answers it for a model it does not know
    // (codevalanche-agent-runtime/tests/frozen_engine_answers.rs, "unknown model").
    ["unknown_local_model", "Choose an installed local model first."],
    // The engine's own refusals of a catalog model whose file is gone, and of a tag it never had.
    ["codevalanche_managed_model_not_installed", "Qwen2.5 0.5B is not installed on this PC."],
    ["codevalanche_managed_model_unknown", "Choose an installed local model first."],
  ] as const) {
    assert.equal(formatCodevalancheAgentFailureClassSentence(code, message), expected, code)
    assert.equal(readCodevalancheAgentFailureClassKey(code, message), "studio.runStatus.failureLocalModelNotInstalled", code)
  }
  const romanian = (CODEVALANCHE_STUDIO_MESSAGES_RO as Record<string, string>)["studio.runStatus.failureLocalModelNotInstalled"]
  assert.ok(romanian && romanian !== expected, "the sentence reads in the reader's language")
})

test("a run whose local model was stopped or replaced under it ends on the local engine's sentence, not a bare code", () => {
  // Rust sends it with its own English sentence (`round_rpc.rs`) or bare (`provider_routes/engine.rs`).
  for (const message of ["The model was stopped while its round was being acquired.", "local_engine_instance_changed"]) {
    assert.equal(readCodevalancheAgentFailureClassKey("local_engine_instance_changed", message), "studio.runStatus.failureLocalEngine", message)
  }
})
