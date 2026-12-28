import assert from "node:assert/strict"
import test from "node:test"

import { assertCodevalancheHarnessSelectable, findCodevalancheHarness } from "../../lib/ai/codevalancheHarnessRegistry.ts"

/**
 * WP-5. A local model had no way to run.
 *
 * `0de444e14` retired Codevalanche's internal agent loop for native CLIs. A local
 * model is not a native CLI, so it lost its executor in the same commit: the
 * harness registry still declared `deepseek-harness` — the only harness carrying
 * a `localDispatchProviderId` — but marked it `integration_blocked`.
 *
 * Codevalanche was at least honest about it: selecting the local harness refused by
 * name rather than failing silently. These tests pin the registry's half of the
 * wiring that replaced that refusal. Its questions and answers are proven in
 * tests/adapters/fn3b-deepseek-decision-validation.rs and fn3b-deepseek-contracts.rs.
 */

test("the local harness is selectable, not refused as an unwired integration", () => {
  const descriptor = assertCodevalancheHarnessSelectable("deepseek-harness")
  assert.equal(descriptor.integration, "integrated")
  // It stays the harness that owns the local route: that is why it is the one
  // being wired, rather than a new universal local provider being invented.
  assert.equal(descriptor.bindings.localDispatchProviderId, "deepseek-harness-local")
  assert.equal(descriptor.localWireProtocol, "chat_completions")
})

test("an unwired harness is still refused — this does not open the gate for everything", () => {
  // `grok` has no executor either. Flipping deepseek must not have flipped the
  // meaning of the flag, or the refusal stops protecting anything.
  assert.equal(findCodevalancheHarness("grok")?.integration, "integration_blocked")
  assert.throws(
    () => assertCodevalancheHarnessSelectable("grok"),
    // The CODE, not the sentence: the message names the harness and would
    // match for the wrong reason.
    (error: unknown) => (error as { code?: string }).code === "harness_integration_blocked",
  )
})
