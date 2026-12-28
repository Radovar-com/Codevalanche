import { tsType } from "./agent-schema-type.mjs"

// Compare field sets, not serde traversal order. The Rust writer owns the
// types, optionality and bounds used to emit the TypeScript predicates below.
export function members(body, required, optional = []) {
  const keys = Object.keys(body?.properties ?? {})
  return body?.type === "object" && body.additionalProperties === false &&
    Array.isArray(body.required) && body.required.length === required.length &&
    required.every(key => body.required.includes(key)) && keys.length === required.length + optional.length &&
    [...required, ...optional].every(key => keys.includes(key))
}

// Only the small JSON subset used by the event and running envelopes.
// Unmodelled object interiors and old relay extensions stay opaque.
export function envelopeGuard(name, body, message) {
  function check(shape, path) {
    if (Object.hasOwn(shape, "const")) return path + " === " + JSON.stringify(shape.const)
    if (shape.type === "string") return "typeof " + path + ' === "string"'
    if (shape.type === "integer") return "typeof " + path + ' === "number" && Number.isSafeInteger(' + path + ")" +
      (shape.minimum === undefined ? "" : " && " + path + " >= " + JSON.stringify(shape.minimum))
    if (shape.type === "array") {
      const checks = ["Array.isArray(" + path + ")"]
      if (shape.minItems !== undefined) checks.push(path + ".length >= " + JSON.stringify(shape.minItems))
      if (shape.maxItems !== undefined) checks.push(path + ".length <= " + JSON.stringify(shape.maxItems))
      if (Object.keys(shape.items).length) checks.push(path + ".every((item: unknown) => " + check(shape.items, "item") + ")")
      return checks.join(" && ")
    }
    if (shape.type !== "object") throw Error(message)
    const checks = ["isRecord(" + path + ")"]
    for (const [key, field] of Object.entries(shape.properties ?? {})) {
      const member = path + "[" + JSON.stringify(key) + "]"
      const test = check(field, member)
      checks.push(shape.required.includes(key) ? test : "(" + member + " === undefined || " + test + ")")
    }
    return checks.join(" &&\n    ")
  }
  return "\nfunction " + name + "(value: unknown): value is " + tsType(body) + " {\n  return " + check(body, "value") + "\n}"
}
