// Renders the Rust rows a reply carries as runtime readers, dependencies first.
import { shellRepliesFile } from "./desktop-host-shell-replies.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"

const primitives = {
  bool: "z.boolean()",
  String: "z.string()",
  f64: "z.number()",
  i64: "z.number().int()",
  u64: "z.number().int().nonnegative()",
}
const words = name => name.replace(/(?!^)([A-Z])/gu, "_$1").toLowerCase()

export function renderRustRows(source, roots, context) {
  source = source.replaceAll("\r", "")
  const rows = new Map()
  const active = new Set()
  const type = rust => {
    if (primitives[rust]) return primitives[rust]
    const wrapped = /^(Option|Vec)<(.+)>$/u.exec(rust)
    if (wrapped) return wrapped[1] === "Option" ? type(wrapped[2]) + ".nullable()" : "z.array(" + type(wrapped[2]) + ").readonly()"
    row(rust)
    return rust
  }
  const row = name => {
    if (rows.has(name)) return
    if (active.has(name)) throw Error("Recursive " + context + " row " + name)
    active.add(name)
    const union = new RegExp(`^#\\[derive\\([^\\n]*\\bSerialize\\b[^\\n]*\\)\\]\\n#\\[serde\\(rename_all = "snake_case"\\)\\]\\npub enum ${name} \\{\\n((?:    \\w+,\\n)+)\\}`, "mu").exec(source)
    if (union) {
      const members = union[1].match(/\w+/gu).map(words)
      rows.set(name, "z.enum(" + JSON.stringify(members) + ")")
    } else {
      const fields = readSerdeStructFields(source, name, { context, renderType: type })
      rows.set(name, "z.object({\n" + fields.map(([key, reader]) => "  " + key + ": " + reader + ",\n").join("") + "}).readonly()")
    }
    active.delete(name)
  }
  roots.forEach(row)
  return { rows: [...rows].map(([name, reader]) => "const " + name + " = " + reader).join("\n"), type }
}

/** The shell's own refusal: `{ ok: false, error }`. */
export function renderRefusedObject(read) {
  const { properties, required } = JSON.parse(read(shellRepliesFile)).shapes.Refused
  if (JSON.stringify(required) !== '["ok","error"]' || properties.ok.const !== false || properties.error.type !== "string") {
    throw Error("Changed shell refusal")
  }
  return "z.object({ ok: z.literal(false), error: z.string() })"
}
export const renderRefused = read => renderRefusedObject(read) + ".readonly()"

/** The refusal of a workspace route, from the engine: the same two members. */
export const renderRefusal = read => "z.object({ " + readSerdeStructFields(
  read("desktop/native/rust/codevalanche-projects/src/refusal.rs").replaceAll("\r", ""), "WorkspaceRefused",
  { context: "workspace refusal", renderType: rust => primitives[rust] },
).map(([key, type]) => key + ": " + type).join(", ") + " })"

/** A receipt is a success only in the exact shape Rust writes; the refusal keeps its code. */
export const renderOutcome = read => `const Refused = ${renderRefused(read)}
const outcome = (receipt: z.ZodType, value: unknown): { ok: true } | { ok: false; error?: string } =>
  receipt.safeParse(value).success ? { ok: true } : { ok: false, error: Refused.safeParse(value).data?.error }`
