import assert from "node:assert/strict"

export function render(types, owner = "export_workspace_artifact_replies") {
  const built = new Set(), active = new Set()
  const rows = ['// Generated from ' + owner + '. Do not edit.', 'import { z } from "zod"']
  const primitives = {
    string: "z.string()", unsigned: "z.number().int().nonnegative()", integer: "z.number().int()",
    boolean: "z.boolean()", true: "z.literal(true)", false: "z.literal(false)", opaque: "z.unknown()",
    number: "z.number()", json: "z.json()",
  }
  function expression(spec) {
    if (typeof spec === "string") {
      if (Object.hasOwn(primitives, spec)) return primitives[spec]
      add(spec)
      return spec
    }
    assert.ok(Array.isArray(spec) && spec.length === 2)
    const [mode, nested] = spec
    assert.ok(["array", "nullable", "optional"].includes(mode))
    const inner = expression(nested)
    return mode === "array" ? "z.array(" + inner + ")" : inner + "." + mode + "()"
  }
  function add(name) {
    if (built.has(name)) return
    assert.ok(/^[A-Z]\w+$/u.test(name) && Object.hasOwn(types, name) && !active.has(name), name)
    active.add(name)
    const fields = Object.keys(types[name]).sort().map(key => {
      assert.match(key, /^[a-z]\w*$/u)
      return "  " + key + ": " + expression(types[name][key]) + ","
    })
    assert.ok(fields.length)
    rows.push("", "export const " + name + " = z.object({", ...fields, "}).strict()")
    built.add(name)
    active.delete(name)
  }
  for (const name of Object.keys(types).sort()) add(name)
  return rows.join("\n") + "\n"
}
