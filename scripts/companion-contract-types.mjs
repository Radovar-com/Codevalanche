const supported = new Set([
  "$ref", "type", "const", "enum", "anyOf", "oneOf", "not", "properties", "required", "additionalProperties", "items", "contains", "propertyNames",
  "title", "description", "$comment", "examples", "default", "deprecated", "readOnly", "writeOnly", "x-typescript-type",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern", "format",
  "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties",
])
const shapes = new Set(["$ref", "type", "const", "enum", "anyOf", "oneOf", "not", "properties", "required", "additionalProperties", "items", "contains", "propertyNames"])
const unsupported = detail => { throw new Error(`Unsupported schema for type emission: ${detail}`) }

/** Closed structural emitter; scalar refinements remain enforced by Ajv. */
export function emitCompanionType(schema, definitions) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) unsupported("non-object schema")
  for (const key of Object.keys(schema)) if (!supported.has(key)) unsupported(key)
  // Overlapping oneOf branches need exclusive structural alternatives; unions
  // alone would accept values rejected by the canonical validator.
  if (schema.oneOf) unsupported("oneOf")
  if (schema.$ref) {
    if (Object.keys(schema).some(key => key !== "$ref" && shapes.has(key))) unsupported("structural $ref siblings")
    const property = /^#\/\$defs\/([A-Za-z][A-Za-z0-9]*)\/properties\/([A-Za-z][A-Za-z0-9]*)$/.exec(schema.$ref)
    if (property) {
      if (!definitions[property[1]]?.properties?.[property[2]]) throw new Error(`Missing property reference: ${schema.$ref}`)
      return `${property[1]}[${JSON.stringify(property[2])}]`
    }
    const match = /^#\/\$defs\/([A-Za-z][A-Za-z0-9]*)$/.exec(schema.$ref)
    if (!match || !definitions[match[1]]) throw new Error(`Unsupported or missing reference: ${schema.$ref}`)
    return match[1]
  }
  if (schema.not) {
    const clause = schema.not
    if (clause.type !== "object" || !clause.required?.length || Object.keys(clause).some(key => !["type", "required"].includes(key))) unsupported("not")
    const { not, ...base } = schema
    const fields = new Set(Object.keys(base.properties || {}).concat((base.anyOf || base.oneOf || []).flatMap(branch => Object.keys(branch.properties || {}))))
    if (clause.required.some(name => !fields.has(name))) unsupported("not requires unknown property")
    const absent = clause.required.map(name => `{ ${JSON.stringify(name)}?: never; }`).join(" | ")
    return `(${emitCompanionType(base, definitions)}) & (${absent})`
  }
  const alternatives = schema.anyOf || schema.oneOf
  if (schema.anyOf && schema.oneOf) unsupported("combined anyOf/oneOf")
  if (alternatives) {
    if (!Array.isArray(alternatives) || !alternatives.length) unsupported("empty alternatives")
    const { anyOf, oneOf, ...base } = schema
    if (Object.keys(base).some(key => shapes.has(key))) {
      if (base.type !== "object") unsupported("typed alternatives")
      return alternatives.map(branch => {
        if (Object.keys(branch).some(key => !["type", "required"].includes(key)) || (branch.type && branch.type !== "object") || !Array.isArray(branch.required)) unsupported("object alternatives")
        if (branch.required.some(name => !Object.hasOwn(base.properties || {}, name))) unsupported("alternative requires unknown property")
        return `(${emitCompanionType({ ...base, required: [...new Set([...(base.required || []), ...branch.required])] }, definitions)})`
      }).join(" | ")
    }
    return alternatives.map(branch => `(${emitCompanionType(branch, definitions)})`).join(" | ")
  }
  if (Object.hasOwn(schema, "const") || schema.enum) {
    if (Object.keys(schema).some(key => shapes.has(key) && !["type", "const", "enum"].includes(key))) unsupported("literal structural siblings")
    return Object.hasOwn(schema, "const") ? JSON.stringify(schema.const) : schema["x-typescript-type"] === "string" && schema.type === "string" ? "string" : schema.enum.map(value => JSON.stringify(value)).join(" | ")
  }
  const allowedShape = schema.type === "object" ? ["type", "properties", "required", "additionalProperties", "propertyNames"] : schema.type === "array" ? ["type", "items", "contains"] : ["type"]
  if (Object.keys(schema).some(key => shapes.has(key) && !allowedShape.includes(key))) unsupported("keywords inconsistent with type")
  if (schema.type === "null") return "null"
  if (schema.type === "integer" || schema.type === "number") return "number"
  if (schema.type === "boolean" || schema.type === "string") return schema.type
  if (schema.type === "array") {
    // contains is an existential refinement enforced by Ajv, like minItems.
    // Audit its schema, but keep every item's type governed solely by items:
    // one viable row does not turn mixed legacy rows into normalized entries.
    if (Object.hasOwn(schema, "contains")) emitCompanionType(schema.contains, definitions)
    return `(${emitCompanionType(schema.items, definitions)})[]`
  }
  if (schema.type === "object") {
    if (schema.propertyNames) emitCompanionType(schema.propertyNames, definitions)
    const required = new Set(schema.required || [])
    if ([...required].some(name => !Object.hasOwn(schema.properties || {}, name))) unsupported("required unknown property")
    const props = Object.entries(schema.properties || {}).map(([name, field]) => `${JSON.stringify(name)}${required.has(name) ? "" : "?"}: ${emitCompanionType(field, definitions)};`)
    if (typeof schema.additionalProperties === "object") props.push(`[key: string]: ${emitCompanionType(schema.additionalProperties, definitions)};`)
    // Unspecified extra fields confer no usable authority in generated types.
    return `{ ${props.join(" ")} }`
  }
  unsupported(JSON.stringify(schema))
}
