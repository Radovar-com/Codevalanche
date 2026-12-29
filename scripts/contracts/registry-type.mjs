export function registryType(spec) {
  if (typeof spec.const === "boolean") return "z.literal(" + spec.const + ")"
  if (spec.anyOf?.length === 2 && spec.anyOf[1].type === "null") return registryType(spec.anyOf[0]) + ".nullable()"
  switch (spec.type) {
    case "string": return spec.enum ? "z.enum(" + JSON.stringify(spec.enum) + ")" : "z.string()"
    case "integer": return "z.number().int()"
    case "boolean": return "z.boolean()"
    case "array": return "z.array(" + (spec.items.type ? registryType(spec.items) : "z.unknown()") + ")"
    case "object": {
      const fields = Object.entries(spec.properties ?? {}).map(([key, child]) =>
        JSON.stringify(key) + ": " + registryType(child) + (spec.required.includes(key) ? "" : ".optional()"))
      return "z.looseObject({ " + fields.join(", ") + " })"
    }
    default: throw Error("Unsupported registry member")
  }
}
