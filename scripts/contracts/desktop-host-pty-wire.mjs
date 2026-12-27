// The PTY field lists are exported by desktop/src-tauri/tests/pty_wire.rs.
// Source guards in each section additionally pin the value selected by the
// writer (two offsets have the same type but are not interchangeable).
export function ptyWire(read) {
  const { requests, replies } = JSON.parse(read("desktop/src-tauri/pty-wire.json"))
  if (Object.keys(requests).length !== 9 || Object.keys(replies.routes).length !== 9) {
    throw new Error("Desktop PTY: incomplete operation export")
  }
  return { requests, ...replies }
}

export function keys(shape) {
  const fields = [...shape.required, ...(shape.optional ?? [])]
  if (shape.type !== "object" || shape.additionalProperties !== false ||
    new Set(fields).size !== fields.length || fields.length !== Object.keys(shape.properties).length ||
    !fields.every(key => /^\w+$/u.test(key) && Object.hasOwn(shape.properties, key))) {
    throw new Error("Desktop PTY: non-exact object")
  }
  return fields
}

export function typeOf(shape, names = {}) {
  if (Object.hasOwn(shape, "const")) return JSON.stringify(shape.const)
  if (shape.enum) return shape.enum.map(value => JSON.stringify(value)).join(" | ")
  if (shape.anyOf) return shape.anyOf.map(value => typeOf(value)).join(" | ")
  switch (shape.type) {
    case "null": case "boolean": case "string": return shape.type
    case "integer": return "number"
    case "array": return shape.maxItems === 0 ? "[]" : "Array<" + typeOf(shape.items) + ">"
    case "object": {
      const fields = keys(shape).map(key => {
        const name = (shape.optional ? "readonly " : "") + key + (shape.optional?.includes(key) ? "?" : "")
        return name + ": " + (names[key] ?? typeOf(shape.properties[key]))
      })
      return "{ " + fields.join("; ") + " }"
    }
    default: throw new Error("Desktop PTY: unsupported field")
  }
}

export function answer(shape, names, error = "PtyControlFailure") {
  const absent = keys(shape).filter(key => key !== "ok").map(key => key + "?: never")
  return "(" + typeOf(shape, names) + " & { error?: never }) | ((" + error + ") & { " + absent.join("; ") + " })"
}
