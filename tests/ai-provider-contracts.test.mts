import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_PROVIDER_DRIVER_IDS } from "../lib/ai/providerIdentity.ts"
import {
  classifyCodevalancheModelSelection,
  isCodevalancheAutoModelSentinel,
  readCodevalancheModelSelectionDriverId,
} from "../lib/ai/codevalancheProviderContracts.ts"

// ---------------------------------------------------------------------------
// ModelSelection: the canonical parse contract.
//
// The repository currently reaches this decision at ~59 separate call sites
// with four incompatible error semantics (null, typed throw, the string
// "unknown", and a tagged union). The contract below is the tagged union,
// because every other semantic is derivable from it while the reverse is not.
// ---------------------------------------------------------------------------

test("a qualified id splits at the first colon and keeps the suffix byte-for-byte", () => {
  const selection = classifyCodevalancheModelSelection("creator-local:qwen2.5:0.5b")
  assert.equal(selection.kind, "qualified")
  if (selection.kind !== "qualified") return
  assert.equal(selection.driverId, "creator-local")
  // Splitting at the last colon, or normalising the suffix, breaks every
  // locally discovered Ollama tag. These ids are persisted in settings.
  assert.equal(selection.modelId, "qwen2.5:0.5b")
  assert.equal(selection.qualifiedId, "creator-local:qwen2.5:0.5b")
})

test("model suffix case is preserved because local runtimes treat ids as case-sensitive", () => {
  const selection = classifyCodevalancheModelSelection("lmstudio:Qwen2.5-Coder-7B-Instruct")
  assert.equal(selection.kind, "qualified")
  if (selection.kind !== "qualified") return
  assert.equal(selection.modelId, "Qwen2.5-Coder-7B-Instruct")
})

test("the driver prefix is matched case-insensitively", () => {
  // Resolves the split-brain between resolveCodevalancheModelProviderDriverId
  // (case-sensitive) and stripCodevalancheModelProviderPrefix (case-insensitive),
  // which disagree today on this exact input inside one file. The
  // case-insensitive reading is the one already pinned for the claude alias
  // and already used by resolveTextModelProviderId.
  for (const raw of ["openai:gpt-5.4", "OpenAI:gpt-5.4", "OPENAI:gpt-5.4"]) {
    const selection = classifyCodevalancheModelSelection(raw)
    assert.equal(selection.kind, "qualified", raw)
    if (selection.kind !== "qualified") continue
    assert.equal(selection.driverId, "openai", raw)
    assert.equal(selection.modelId, "gpt-5.4", raw)
  }
})

test("the qualified id is renormalised onto the canonical driver spelling", () => {
  const selection = classifyCodevalancheModelSelection("CLAUDE:claude-sonnet-5")
  assert.equal(selection.kind, "qualified")
  if (selection.kind !== "qualified") return
  assert.equal(selection.driverId, "anthropic-cli")
  assert.equal(selection.qualifiedId, "anthropic-cli:claude-sonnet-5")
})

test("the claude model prefix and the claude-cli persisted alias both reach anthropic-cli", () => {
  const fromModelPrefix = classifyCodevalancheModelSelection("claude:claude-opus-4-7")
  assert.equal(readCodevalancheModelSelectionDriverId(fromModelPrefix), "anthropic-cli")
  const fromPersistedAlias = classifyCodevalancheModelSelection("claude-cli:claude-opus-4-7")
  assert.equal(readCodevalancheModelSelectionDriverId(fromPersistedAlias), "anthropic-cli")
})

test("a bare id is unqualified rather than a fabricated provider", () => {
  // Ledger rows persist denamespaced model ids alongside a separate provider
  // column, so a bare id is a real and legitimate shape. Treating the whole
  // string as a provider id is the defect this arm exists to prevent.
  const selection = classifyCodevalancheModelSelection("claude-sonnet-5")
  assert.equal(selection.kind, "unqualified")
  if (selection.kind !== "unqualified") return
  assert.equal(selection.raw, "claude-sonnet-5")
  assert.equal(readCodevalancheModelSelectionDriverId(selection), null)
})

test("an unregistered prefix is reported as unknown, never coerced to a driver", () => {
  const selection = classifyCodevalancheModelSelection("acme:some-model")
  assert.equal(selection.kind, "unknown-prefix")
  if (selection.kind !== "unknown-prefix") return
  assert.equal(selection.prefix, "acme")
  assert.equal(selection.raw, "acme:some-model")
  assert.equal(readCodevalancheModelSelectionDriverId(selection), null)
})

test("a registered prefix with an empty suffix is not a usable selection", () => {
  // resolveAuthoritativeBillingMode already refuses this shape. Classifying it
  // as qualified would hand billing an empty model id.
  const selection = classifyCodevalancheModelSelection("codex:")
  assert.equal(selection.kind, "empty-model")
  if (selection.kind !== "empty-model") return
  assert.equal(selection.driverId, "codex")
  assert.equal(readCodevalancheModelSelectionDriverId(selection), null)
})

test("both auto sentinels are recognised and neither names a driver", () => {
  for (const sentinel of ["auto", "codevalanche-auto"] as const) {
    const selection = classifyCodevalancheModelSelection(sentinel)
    assert.equal(selection.kind, "auto", sentinel)
    if (selection.kind !== "auto") continue
    assert.equal(selection.sentinel, sentinel)
    assert.equal(readCodevalancheModelSelectionDriverId(selection), null, sentinel)
    assert.equal(isCodevalancheAutoModelSentinel(sentinel), true, sentinel)
  }
  assert.equal(isCodevalancheAutoModelSentinel("openai:gpt-5.4"), false)
})

test("classification is total over hostile input", () => {
  for (const raw of ["", "   ", ":", "::", ":leading", "  openai:gpt-5.4  "]) {
    const selection = classifyCodevalancheModelSelection(raw)
    assert.ok(typeof selection.kind === "string" && selection.kind.length > 0, JSON.stringify(raw))
  }
  // A leading colon has no prefix to register, so it cannot be qualified.
  assert.equal(classifyCodevalancheModelSelection(":leading").kind, "unknown-prefix")
  // Surrounding whitespace is not a different selection.
  const trimmed = classifyCodevalancheModelSelection("  openai:gpt-5.4  ")
  assert.equal(trimmed.kind, "qualified")
  if (trimmed.kind !== "qualified") return
  assert.equal(trimmed.modelId, "gpt-5.4")
})

test("every registered driver id round-trips through its own qualified form", () => {
  for (const driverId of CODEVALANCHE_PROVIDER_DRIVER_IDS) {
    const selection = classifyCodevalancheModelSelection(`${driverId}:some-model`)
    assert.equal(selection.kind, "qualified", driverId)
    assert.equal(readCodevalancheModelSelectionDriverId(selection), driverId, driverId)
  }
})
