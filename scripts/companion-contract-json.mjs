import { isDeepStrictEqual } from "node:util"
import { _ } from "ajv/dist/compile/codegen/index.js"
import { _Code } from "ajv/dist/compile/codegen/code.js"

// Embedded verbatim by Ajv at build time; no runtime imports or recursion.
function companionJsonValue(value) {
  const active = new WeakSet()
  const completed = new WeakSet()
  const stack = [{ value, exit: false }]
  while (stack.length) {
    const frame = stack.pop()
    const current = frame.value
    if (frame.exit) { active.delete(current); completed.add(current); continue }
    if (current === null || typeof current === "string" || typeof current === "boolean") continue
    if (typeof current === "number") { if (!Number.isFinite(current)) return false; continue }
    if (typeof current !== "object") return false
    if (active.has(current)) return false
    if (completed.has(current)) continue
    active.add(current)
    stack.push({ value: current, exit: true })
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push({ value: current[i], exit: false })
    } else {
      // Match Ajv's enumerable object-property traversal, including inherited keys.
      for (const key in current) stack.push({ value: current[key], exit: false })
    }
  }
  return true
}

export function projectCompanionRuntimeSchema(schema) {
  const ref = { $ref: "#/$defs/CompanionJsonValue" }
  const expected = { anyOf: [
    { type: "null" }, { type: "boolean" }, { type: "number" }, { type: "string" },
    { type: "array", items: ref }, { type: "object", additionalProperties: ref },
  ] }
  // A changed canonical domain must never silently reuse a now-inexact validator.
  if (!isDeepStrictEqual(schema.$defs.CompanionJsonValue, expected)) throw new Error("Unsupported CompanionJsonValue runtime projection")
  return { ...schema, $defs: { ...schema.$defs, CompanionJsonValue: { companionJsonValue: true } } }
}

export function addCompanionJsonKeyword(ajv) {
  ajv.addKeyword({
    keyword: "companionJsonValue", schemaType: "boolean",
    code(cxt) {
      if (cxt.schema !== true) throw new Error("Unsupported CompanionJsonValue keyword")
      const helper = cxt.gen.scopeValue("func", { ref: companionJsonValue, code: new _Code(companionJsonValue.toString().replace(/\r\n/g, "\n")) })
      cxt.fail(_`!${helper}(${cxt.data})`)
    },
  })
}
