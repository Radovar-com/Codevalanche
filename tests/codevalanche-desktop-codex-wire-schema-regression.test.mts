import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js"
import { CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION } from "../tools/codex-pack/codevalancheDesktopCodexCliIdentity.ts"

// Full schemas captured from `codex.exe 0.179.0 app-server generate-json-schema`
// by the L0 protocol audit. Regenerate both artifacts whenever the CLI pin changes.
// They contain protocol definitions only, without personal profile data.
// What the app reads from these frames is tested beside its readers: codevalanche-codex-adapter/src/notification.rs
// (the turn's own tokens) and codevalanche-ai-connections/src/usage/windows.rs (the quota windows).
function contract(name: string) {
  return JSON.parse(readFileSync(new URL(`./_fixtures/codex-wire-0.179.0/${name}.json`, import.meta.url), "utf8"))
}
function generate(schema: any, root: any): any {
  if (schema.$ref) return generate(root.definitions[schema.$ref.split("/").at(-1)], root)
  if (schema.anyOf) return generate(schema.anyOf.find((branch: any) => branch.type !== "null"), root)
  if (schema.allOf?.length === 1) return generate(schema.allOf[0], root)
  if (schema.enum) return schema.enum[0]
  const type = Array.isArray(schema.type) ? schema.type.find((t: string) => t !== "null") : schema.type
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => [key, generate(value, root)]))
  if (type === "array") return []
  if (type === "boolean") return false
  if (type === "integer" || type === "number") return 1
  if (type === "null") return null
  return "fixture"
}
function validator(schema: any) {
  // int64 is the generator's nonstandard numeric annotation. JSON Schema's
  // integer type is still validated by the already-declared MCP SDK provider.
  const standard = JSON.parse(JSON.stringify(schema, (key, value) => key === "format" && value === "int64" ? undefined : value))
  return new AjvJsonSchemaValidator().getValidator(standard)
}

test("wire fixtures match the qualified CLI pin", () => {
  assert.equal(CODEVALANCHE_DESKTOP_CODEX_CLI_CLI_VERSION, "0.179.0", "regenerate wire schemas after a pin update")
})

test("a whole token-usage frame is valid and a partial last frame is not", () => {
  const schema = contract("ThreadTokenUsageUpdatedNotification")
  const payload = generate(schema, schema)
  payload.tokenUsage.last = { ...payload.tokenUsage.last, inputTokens: 5000, cachedInputTokens: 100, outputTokens: 500, reasoningOutputTokens: 15, totalTokens: 5500 }
  payload.tokenUsage.total = { ...payload.tokenUsage.total, inputTokens: 6000, cachedInputTokens: 150, outputTokens: 600, reasoningOutputTokens: 30, totalTokens: 6600 }
  const validate = validator(schema)
  assert.equal(validate(payload).valid, true)
  const malformed = structuredClone(payload)
  delete malformed.tokenUsage.last.inputTokens
  assert.equal(validate(malformed).valid, false, "a partial last frame is not the pinned wire contract")
})

test("a whole rate-limits frame with credits and spend metadata is valid", () => {
  const schema = contract("AccountRateLimitsUpdatedNotification")
  const payload = generate(schema, schema)
  payload.rateLimits.limitId = "codex"
  payload.rateLimits.primary = { ...payload.rateLimits.primary, usedPercent: 42, windowDurationMins: 300 }
  payload.rateLimits.secondary = { ...payload.rateLimits.secondary, usedPercent: 12, windowDurationMins: 10080 }
  assert.equal(validator(schema)(payload).valid, true)
})
