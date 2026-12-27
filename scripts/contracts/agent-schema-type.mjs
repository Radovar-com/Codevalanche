export function tsType(schema) {
  if (schema.$type) return schema.$type
  if (Object.hasOwn(schema, "const")) return JSON.stringify(schema.const)
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ")
  if (schema.anyOf) return schema.anyOf.map(tsType).join(" | ")
  if (Array.isArray(schema.type)) return schema.type.map((type) => tsType({ ...schema, type })).join(" | ")
  if (schema.type === "object") {
    if (!schema.properties) return "Record<string, unknown>"
    return "{ " + Object.entries(schema.properties).map(([key, value]) =>
      `${JSON.stringify(key)}${schema.required?.includes(key) ? "" : "?"}: ${tsType(value)}`,
    ).join("; ") + " }"
  }
  if (schema.type === "array") return `Array<${tsType(schema.items ?? {})}>`
  if (schema.type === "integer") return "number"
  if (["string", "boolean", "number", "null"].includes(schema.type)) return schema.type
  if (schema.type === undefined) return "unknown"
  throw new Error(`Unsupported agent message schema type: ${schema.type}`)
}
