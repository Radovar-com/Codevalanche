/**
 * An agent other than Claude and Codex that ends a run with an error: the
 * engine files the agent's own words, and the screens show them or say that
 * the agent gave none.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  CODEVALANCHE_AGENT_REPORTED_FAILURE_CODES,
  describeCodevalancheAgentFailure,
} from "../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { isCodevalancheContinueLocalFailure } from "../../app/studio/_components/codevalancheStudioContinueLocalOfferModel.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { localizeCodevalancheRunStatusBody } from "../../lib/localization/codevalancheRunStatusCopy.ts"

const engine = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/agent_failure.rs", import.meta.url), "utf8")
const transcript = readFileSync(new URL("../../desktop/native/rust/codevalanche-agent-runtime/src/runtime/transcript.rs", import.meta.url), "utf8")

test("the screens know every code the engine files with the agent's own words", () => {
  const reported = /const REPORTED: [^=]+= \[([\s\S]*?)\];/u.exec(engine)![1]!
  const zcode = /const ZCODE_TURN: &str = "([^"]+)"/u.exec(engine)![1]!
  assert.deepEqual(
    [...CODEVALANCHE_AGENT_REPORTED_FAILURE_CODES].sort(),
    [...[...reported.matchAll(/"([a-z_]+)"/gu)].map(match => match[1]!), zcode].sort(),
  )
})

test("the run's details show the agent's words, or say it gave none", () => {
  assert.equal(describeCodevalancheAgentFailure("acp_rpc_error", "model gemini-9 not found"), "model gemini-9 not found (acp_rpc_error)")
  assert.equal(describeCodevalancheAgentFailure("zcode_native_turn_failed:1302", "slow down"), "slow down (zcode_native_turn_failed:1302)")
  for (const silent of ["", "pi_turn_failed"]) {
    assert.equal(
      describeCodevalancheAgentFailure("pi_turn_failed", silent),
      "The AI app ended the run without explaining why. Try again, or choose another model. (pi_turn_failed)",
    )
  }
})

test("a spent limit reads in the reader's language and keeps the agent's reset time", async () => {
  await loadCodevalancheLocaleBundle("ro")
  const translator = createCodevalancheTranslator("ro")
  const limit = /USAGE_LIMIT_SENTENCE: &str =\s*"([^"]+)"/u.exec(transcript)![1]!
  assert.equal(
    localizeCodevalancheRunStatusBody(`${limit}\n\nYour quota will reset after 3h.`, translator),
    `${translator.t("studio.runStatus.failureUsageLimit")}\n\nYour quota will reset after 3h.`,
  )
})

test("a spent limit offers the local model whichever cloud account it came from", () => {
  for (const failedModelId of ["codex:gpt-5-codex", "zai:glm-5"]) {
    assert.equal(isCodevalancheContinueLocalFailure({ failedModelId, failedReason: "agent_usage_limit_reached" }), true, failedModelId)
  }
  assert.equal(isCodevalancheContinueLocalFailure({ failedModelId: "zai:glm-5", failedReason: "acp_rpc_error" }), false)
})
