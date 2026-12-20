import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { z } from "zod"
import * as schemas from "../../lib/ai-usage/schemas.ts"

const names = new Map<unknown, string>(Object.entries(schemas).map(([name, schema]) => [schema, name]))
function describe(schema: z.ZodTypeAny, inheritedName?: string): unknown {
  const def = schema._def as Record<string, any>
  const type = def.type
  const name = names.get(schema) ?? inheritedName
  const checks = (def.checks ?? []).map((check: any) => {
    const rule = check._zod.def
    if (rule.check === "custom") {
      if (name) return { check: "custom", rule: name }
      if (String(rule.fn).includes("includes")) return { check: "custom", rule: "skillId" }
      throw new Error("Unmapped custom check")
    }
    if (rule.check === "overwrite") {
      const source = String(rule.tx)
      if (source.includes("trim")) return { check: "trim" }
      if (source.includes("toLowerCase")) return { check: "lower" }
      throw new Error("Unmapped overwrite")
    }
    return Object.fromEntries(Object.entries(rule).filter(([, value]) => typeof value !== "function").map(([key, value]) => [key, value instanceof RegExp ? value.source : value]))
  })
  if (type === "transform") {
    const source = String(def.transform)
    const rule = source.includes("AI_USAGE_PERSISTED_IDENTIFIER_RENAMES") ? "rename"
      : source.includes("_estimatedCostMicrosUsd") ? "stripRetiredCost"
      : source.includes("codevalanche-local:") ? "modelId"
      : /=>\s*value\s*$/.test(source) ? "identity" : null
    if (!rule) throw new Error(`Unmapped transform: ${source}`)
    return { type, rule }
  }
  if (type === "pipe") return { type, input: describe(def.in, name), output: describe(def.out, name) }
  if (type === "object") return { type, strict: def.catchall?._def.type === "never", fields: Object.entries(def.shape).map(([key, value]) => [key, describe(value as z.ZodTypeAny)]), checks }
  if (["optional", "nullable"].includes(type)) return { type, inner: describe(def.innerType) }
  if (type === "union") return { type, options: def.options.map((option: z.ZodTypeAny) => describe(option)) }
  if (type === "literal") return { type, values: def.values }
  if (type === "enum") return { type, values: Object.values(def.entries) }
  if (type === "array") return { type, element: describe(def.element), checks }
  if (["string", "number", "boolean"].includes(type)) return { type, checks }
  throw new Error(`Unmapped Zod schema: ${type}`)
}
const schema = z.union([schemas.AiUsageEventSchema, schemas.AiUsageCorrectionEventSchema, schemas.AiUsageInvocationIntentSchema, schemas.AiUsageRunSealSchema])
const artifact = "lib/ai-usage/astra126-ledger-schema.generated.json"
const generated = JSON.stringify(describe(schema), null, 2) + "\n"
if (process.argv.includes("--check")) assert.equal(await readFile(artifact, "utf8"), generated, "AI usage native schema descriptor is stale.")
else await writeFile(artifact, generated)
