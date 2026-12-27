// Cargo's shell_reply_export_matches_writers checks this projection against
// the same member lists that serialize the command replies.
import { tsType } from "./agent-schema-type.mjs"

export const shellRepliesFile = "desktop/src-tauri/src/commands/shell_reply/shapes.json"

export function shellReply(read, route, errors) {
  const { routes, shapes } = JSON.parse(read(shellRepliesFile))
  return routes[route].map(name => {
    const schema = shapes[name]
    if (name === "Refused") {
      if (!errors || schema.properties.error?.type !== "string") throw new Error("Missing shell errors for " + route)
      schema.properties.error.$type = errors
    }
    // Serde may sort map keys. The required list preserves declaration order.
    if (schema.additionalProperties !== false || schema.required.length !== Object.keys(schema.properties).length ||
      !schema.required.every(key => Object.hasOwn(schema.properties, key))) throw new Error("Open shell receipt " + name)
    const properties = Object.fromEntries(schema.required.map(key => [key, schema.properties[key]]))
    return tsType({ ...schema, properties })
  }).join(" | ")
}
