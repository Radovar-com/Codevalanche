import assert from "node:assert/strict"
import test from "node:test"

import { textModelReadsImages } from "../lib/ai/providers/capabilities.ts"
import { CODEVALANCHE_DESKTOP_AI_PROVIDERS } from "../lib/desktop/codevalancheDesktopProviderCatalog.ts"

test("Grok catalog capability evidence is native Responses chat-only", () => {
  const definition = CODEVALANCHE_DESKTOP_AI_PROVIDERS.find((provider) => provider.id === "grok")
  assert.ok(definition)
  assert.equal(definition.modelDiscovery, "static")
  assert.deepEqual(definition.capabilities, ["chat", "streaming"])
  assert.match(definition.notes, /native Responses API/i)
  assert.doesNotMatch(definition.notes, /OpenAI-compatible/i)
})

test("Grok capability profile makes no structured, tool, multipart, or reasoning claim", () => {
  const claims = CODEVALANCHE_DESKTOP_AI_PROVIDERS.find((provider) => provider.id === "grok")?.capabilities
  assert.ok(claims)
  for (const claim of ["json_mode", "tool_use", "vision", "reasoning_effort"] as const) {
    assert.equal(claims.includes(claim), false, claim)
  }
  assert.equal(textModelReadsImages("grok:grok-4"), false)
})
