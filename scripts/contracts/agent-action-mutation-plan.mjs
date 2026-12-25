import { isDeepStrictEqual } from "node:util"

const pointer = parts => parts.map(key => "/" + String(key).replaceAll("~", "~0").replaceAll("/", "~1")).join("")
const record = value => value !== null && typeof value === "object" && !Array.isArray(value)

function category(parts) {
  const key = parts.at(-1)
  if (parts[0] === "policy") {
    if (parts[1] === "errors") return "code"
    if (key === "unit") return "unit"
    if (parts[1] === "limits" && key === "value") return "limit"
    if (parts[1] === "deadlines" && key === "value") return "deadline"
  }
  if (["type", "$type", "$ref"].includes(key) || parts.at(-2) === "type") return "type"
  if (/^(?:minimum|maximum|exclusiveMinimum|exclusiveMaximum|multipleOf|(?:min|max)(?:Length|Items|Properties|Contains))$/.test(key)) return "limit"
  return "value"
}

function alternative(value, peers, kind) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("Unsupported numeric contract value")
    return value === Number.MAX_SAFE_INTEGER ? value - 1 : value + 1
  }
  if (typeof value === "boolean") return !value
  if (value === null) return kind === "deadline" ? 1 : false
  if (Array.isArray(value)) return ["changed"]
  if (record(value)) return false
  if (typeof value !== "string") throw new Error("Expected JSON contract data")
  const used = new Set(Array.isArray(peers) ? peers : [value])
  if (kind === "unit") return value === "ms" ? "s" : value === "bytes" ? "unicodeScalars" : "bytes"
  if (kind === "type") {
    const next = ["string", "boolean", "integer", "number", "null", "object", "array"].find(type => !used.has(type))
    if (next) return next
  }
  let changed = value + "_changed"
  while (used.has(changed)) changed += "_"
  return changed
}

// Each entry describes one edit, even when the same literal occurs many times.
export function planMutations(operation, declaration) {
  const cases = []
  function add(parts, kind, before, after, rename = false) {
    if (isDeepStrictEqual(before, after)) throw new Error("Ineffective mutation at " + pointer(parts))
    cases.push({ id: operation + ":" + kind + pointer(parts), operation, kind, parts, before, after, rename })
  }
  function visit(value, parts, parent) {
    const key = parts.at(-1)
    const container = parts.at(-2)
    if (["properties", "fields", "workspaceFields", "params", "payload", "$defs", "definitions"].includes(container)
        || (parts.length === 3 && parts[0] === "policy" && ["limits", "deadlines", "values"].includes(container))) {
      add(parts, "field", key, alternative(key, Object.keys(parent), "field"), true)
    }
    if (Array.isArray(value) || record(value)) {
      if (Object.keys(value).length) {
        for (const [child, item] of Object.entries(value)) visit(item, [...parts, child], value)
        return
      }
    }
    const kind = category(parts)
    if (operation === "runs.question" && parts.length === 4 && parts[0] === "policy" && parts[1] === "values" &&
        ["elicitationEmailPattern", "elicitationDatePattern", "elicitationDateTimePattern"].includes(parts[2])) {
      // Appending text after an end anchor can produce an impossible expression.
      // Choose a valid replacement that flips the result for a concrete input.
      const accepts = new RegExp(value, "u").test("probe")
      let index = 0
      let changed
      do {
        changed = accepts ? "^other" + index + "$" : "^(?:probe|other" + index + ")$"
        index++
      } while (parent.includes(changed))
      if (new RegExp(changed, "u").test("probe") === accepts) throw new Error("Ineffective pattern mutation")
      add(parts, kind, value, changed)
      return
    }
    add(parts, kind, value, alternative(value, parent, kind))
  }
  if (!record(declaration) || !Object.keys(declaration).length) throw new Error("Missing declaration for " + operation)
  for (const [key, value] of Object.entries(declaration)) visit(value, [key], declaration)
  if (new Set(cases.map(item => item.id)).size !== cases.length) throw new Error("Duplicate mutation")
  return cases
}

export function mutateDeclaration(declaration, item) {
  const changed = structuredClone(declaration)
  const key = item.parts.at(-1)
  const parent = item.parts.slice(0, -1).reduce((node, segment) => node[segment], changed)
  if (!Object.hasOwn(parent, key) || !isDeepStrictEqual(item.rename ? key : parent[key], item.before)) {
    throw new Error("Mutation target changed: " + item.id)
  }
  if (item.rename) {
    if (Object.hasOwn(parent, item.after)) throw new Error("Mutation name collision: " + item.id)
    parent[item.after] = parent[key]
    delete parent[key]
  } else {
    parent[key] = item.after
  }
  if (isDeepStrictEqual(changed, declaration)) throw new Error("Unchanged declaration: " + item.id)
  return changed
}
