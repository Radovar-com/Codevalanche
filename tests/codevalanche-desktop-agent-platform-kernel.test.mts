import assert from "node:assert/strict"
import test from "node:test"
import { ClaudeCliModelIdValidationError } from "../lib/desktop/claudeCliInvocationIdentity.ts"

import { buildCodevalancheAgentRunEngineMetadata } from "../lib/agent/codevalancheAgentEngineMetadata.ts"

test("buildCodevalancheAgentRunEngineMetadata classifies local remote and routed cost posture", () => {
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "creator-local:llama3",
    source: "manual",
  }), {
    selectedModelId: "creator-local:llama3",
    source: "manual",
    providerId: "creator-local",
    engineKind: "local",
    costPosture: "local_runtime",
    privacyPosture: "local_private",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "openai:gpt-5.5",
    source: "manual",
  }), {
    selectedModelId: "openai:gpt-5.5",
    source: "manual",
    providerId: "openai",
    engineKind: "remote",
    costPosture: "provider_billing",
    privacyPosture: "remote_api",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "codex:gpt-5.4",
    source: "manual",
  }), {
    selectedModelId: "codex:gpt-5.4",
    source: "manual",
    providerId: "codex",
    engineKind: "remote",
    costPosture: "provider_billing",
    privacyPosture: "remote_api",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "claude:haiku",
    source: "manual",
  }), {
    selectedModelId: "claude:haiku",
    source: "manual",
    providerId: "anthropic-cli",
    engineKind: "remote",
    costPosture: "provider_billing",
    privacyPosture: "remote_api",
  })
  assert.deepEqual(buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "auto",
    source: "default",
  }), {
    selectedModelId: "auto",
    source: "default",
    providerId: "auto",
    engineKind: "auto",
    costPosture: "routed",
    privacyPosture: "routed",
  })
})

test("engine metadata refuses raw unsafe Claude ids before trimming known or future selections", () => {
  for (const selectedModelId of [
    "claude:--dangerously-skip-permissions", "anthropic-cli:-x", "claude:future model",
    " claude:claude-opus-5", "claude:claude-opus-5 ", "claude:claude-opus-5\r\n", "claude:future\u0000model",
  ]) {
    assert.throws(() => buildCodevalancheAgentRunEngineMetadata({ selectedModelId }), ClaudeCliModelIdValidationError)
  }
  const selectedModelId = "claude:Future_Model.v6:build-20261006+Case"
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId })?.selectedModelId, selectedModelId)
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId: " auto " })?.selectedModelId, "auto")
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId: " codex:gpt-5.6 " })?.selectedModelId, "codex:gpt-5.6")
  assert.equal(buildCodevalancheAgentRunEngineMetadata({ selectedModelId: "" }), undefined)
})

test("engine metadata never reports a bare model id as its own provider", () => {
  // The previous reading split on ":" and returned the whole string when there
  // was no colon, so a denamespaced ledger id produced
  // providerId: "gpt-5.4" — a provider that names nothing, and one no other
  // surface would recognise. An id that names no driver reports "unknown",
  // which this surface already used for an unrecognised prefix.
  for (const bareModelId of ["gpt-5.4", "claude-sonnet-5", "qwen2.5-coder"]) {
    const engine = buildCodevalancheAgentRunEngineMetadata({
      selectedModelId: bareModelId,
      source: "manual",
    })
    assert.equal(engine?.providerId, "unknown", bareModelId)
    assert.equal(engine?.engineKind, "unknown", bareModelId)
    assert.equal(engine?.costPosture, "unknown", bareModelId)
    assert.equal(engine?.privacyPosture, "unknown", bareModelId)
    // The id the user actually selected is still reported verbatim.
    assert.equal(engine?.selectedModelId, bareModelId, bareModelId)
  }
})

test("engine metadata refuses to invent a provider from an unregistered prefix", () => {
  const engine = buildCodevalancheAgentRunEngineMetadata({
    selectedModelId: "acme:some-model",
    source: "manual",
  })
  assert.equal(engine?.providerId, "unknown")
  assert.equal(engine?.engineKind, "unknown")
  // A registered prefix with an empty suffix is not a usable selection.
  assert.equal(
    buildCodevalancheAgentRunEngineMetadata({ selectedModelId: "codex:", source: "manual" })?.providerId,
    "unknown",
  )
})

test("engine metadata reads both auto sentinels as a routed run", () => {
  // "codevalanche-auto" is the spelling the settings default and the model picker
  // persist; it previously fell through to engineKind "unknown" and reported
  // costPosture "unknown" for a run that is routed.
  for (const sentinel of ["auto", "codevalanche-auto", "CODEVALANCHE-AUTO"]) {
    const engine = buildCodevalancheAgentRunEngineMetadata({
      selectedModelId: sentinel,
      source: "default",
    })
    assert.equal(engine?.providerId, "auto", sentinel)
    assert.equal(engine?.engineKind, "auto", sentinel)
    assert.equal(engine?.costPosture, "routed", sentinel)
    assert.equal(engine?.privacyPosture, "routed", sentinel)
  }
})

test("engine metadata matches the driver prefix case-insensitively", () => {
  for (const [modelId, providerId] of [
    ["OpenAI:gpt-5.5", "openai"],
    ["CLAUDE:claude-sonnet-5", "anthropic-cli"],
    ["claude-cli:claude-sonnet-5", "anthropic-cli"],
    ["Codevalanche-Local:llama3", "creator-local"],
  ] as const) {
    const engine = buildCodevalancheAgentRunEngineMetadata({ selectedModelId: modelId, source: "manual" })
    assert.equal(engine?.providerId, providerId, modelId)
  }
})
