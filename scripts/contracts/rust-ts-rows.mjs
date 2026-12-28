// Renders Rust wire structs and closed vocabularies as plain TypeScript types,
// for rows the screen keeps as they come. rust-zod-rows.mjs renders readers.
// Anything it does not know is an error, never a guess.
import { stripRustComments } from "./wire-constant-readers.mjs"

const scalars = {
  bool: "boolean", String: "string", "&'static str": "string", Number: "number", f64: "number",
  i64: "number", u32: "number", u64: "number", usize: "number",
}
const camel = name => name.replace(/_([a-z0-9])/gu, (_, letter) => letter.toUpperCase())
const snake = name => name.replace(/(?!^)([A-Z])/gu, "_$1").toLowerCase()

export const oneOf = values => values.map(value => JSON.stringify(value)).join(" | ")

/** `known` names the TypeScript type of each Rust type that is not a scalar. */
export function rustRows(source, context, known = {}) {
  const rust = stripRustComments(source.replaceAll("\r", "")).replace(/^\s*\n/gmu, "")
  const need = (value, message) => {
    if (!value) throw Error(context + ": " + message)
    return value
  }
  function declaration(kind, name) {
    const [, attributes, body] = need(new RegExp("((?:^#\\[[^\\n]*\\]\\n)*)^(?:pub(?:\\([a-z]+\\))? )?" + kind + " " + name +
      " \\{\\n([\\s\\S]*?)^\\}", "mu").exec(rust), "missing " + kind + " " + name)
    return { serde: /^#\[serde\((.*)\)\]$/mu.exec(attributes)?.[1] ?? "", wire: /\bSerialize\b/u.test(attributes), body }
  }
  function type(name) {
    const wrapped = /^(Option|Vec)<(.+)>$/u.exec(name)
    if (wrapped) return wrapped[1] === "Option" ? type(wrapped[2]) + " | null" : "readonly " + type(wrapped[2]) + "[]"
    return need(known[name] ?? scalars[name], "unmapped type " + name)
  }
  /** Every field of a struct: its Rust name, wire name and type. Open maps carry no name of their own. */
  function fields(name) {
    const { serde, wire, body } = declaration("struct", name)
    need(/^(?:rename_all = "camelCase")?(?:, )?(?:deny_unknown_fields)?$/u.test(serde), "unsupported attributes on " + name)
    const result = [], member = /((?: {4}#\[[^\n]+\]\n)*) {4}(?:pub(?:\([a-z]+\))? )?(\w+): ([^\n]+),\n/uy
    while (member.lastIndex < body.length) {
      const [, attributes, field, rustType] = need(member.exec(body), "unsupported field in " + name)
      // A platform's own field never reaches the screen; on a wire struct it would, so there it is refused.
      if (/^ {4}#\[cfg\(/mu.test(attributes) && !wire) continue
      const own = [...attributes.matchAll(/#\[(\w+)(?:\((.*)\))?\]/gu)].flatMap(([, kind, text]) =>
        need(kind === "serde" && text, "unsupported attribute on " + name + "." + field).split(", "))
      if (own.includes("flatten")) continue
      const rename = own.map(part => /^rename = "(\w+)"$/u.exec(part)?.[1]).find(Boolean)
      const omitted = own.includes('skip_serializing_if = "Option::is_none"')
      need(own.every(part => part === "default" || /^(?:rename|skip_serializing_if) = /u.test(part)), "unsupported attribute on " + name + "." + field)
      const bare = omitted ? need(/^Option<(.+)>$/u.exec(rustType)?.[1], "omitted " + field) : rustType
      result.push({ field, key: rename ?? (serde.includes("camelCase") ? camel(field) : field), type: bare, optional: omitted || own.includes("default") })
    }
    need(result.length && new Set(result.map(row => row.key)).size === result.length, "fields of " + name)
    return result
  }
  /** `narrow` replaces the type of the named keys, `optional` lists keys older owners leave out. */
  function row(name, { as = name, exported = true, narrow = {}, optional = [], rows = fields(name) } = {}) {
    for (const key of [...Object.keys(narrow), ...optional]) need(rows.some(item => item.key === key), name + " has no " + key)
    return [(exported ? "export " : "") + "type " + as + " = {",
      ...rows.map(item => "  readonly " + item.key + (item.optional || optional.includes(item.key) ? "?" : "") + ": " + (narrow[item.key] ?? type(item.type))),
      "}"].join("\n")
  }
  /** The wire names of a unit enum, in declaration order. */
  function values(name) {
    const { serde, body } = declaration("enum", name)
    need(serde === 'rename_all = "snake_case"' && /^(?: {4}\w+,\n)+$/u.test(body), "unsupported vocabulary " + name)
    return body.match(/\w+/gu).map(snake)
  }
  return { rust, need, fields, row, values, type }
}

/** The members of one `json!` object written next to its struct: `"key": self.field`. */
export function jsonMembers(text, need) {
  const members = [...text.matchAll(/^\s*"(\w+)": (.+),$/gmu)].map(([, key, value]) => ({ key, value }))
  need(members.length && members.length === text.trim().split("\n").length, "unsupported object")
  return members
}
