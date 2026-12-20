import assert from "node:assert/strict"
import test from "node:test"
import { loadCodevalancheLocaleBundle } from "../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../lib/localization/codevalancheLocaleCatalog.ts"

for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) test(`recovery copy is authored with matching parameters in ${locale}`, async () => {
  const bundle = await loadCodevalancheLocaleBundle(locale)
  for (const key of ["wait", "switchProvider", "local", "resetUnknown", "resetPassed", "selectionDetail", "stopped", "reset", "limit", "weekly", "session"]) {
    const value = bundle?.messages[`studio.conversationAdvisory.${key}`]
    assert.equal(typeof value, "string", `${locale}: ${key}`)
    assert.ok((value as string).length > 2)
    if (key === "stopped") assert.ok((value as string).includes("{provider}") && (value as string).includes("{limit}"))
  }
})

 test("CLI retained context includes reported cache reads and writes, rather than the turn sum", async () => {
   const { readClaudeCliRetainedContextTokens, readClaudeCliReportedModelLimits } = await import("../compat/motor-node/retained-claude/lib/desktop/claudeCliStreamUsageProjection.ts")
   const retained = readClaudeCliRetainedContextTokens({ input_tokens: 900000, iterations: [{input_tokens:1}, {input_tokens:100000,cache_read_input_tokens:50000,cache_creation_input_tokens:10000}] })
   const limits = readClaudeCliReportedModelLimits({ opus: {contextWindow:200000} }, "opus")
   assert.equal(retained,160000)
   assert.equal(readClaudeCliRetainedContextTokens(null),null)
 })
