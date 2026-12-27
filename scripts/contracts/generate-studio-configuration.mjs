// Input: --nocapture from the four native configuration_* tests.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { workspace as workspacePath } from "./operation-inventory-http.mjs"
import { API_PREFIX, DESKTOP_PREFIX } from "./workspace-routes-gen.mjs"

const output = "lib/generated/contracts/workspace-routes/studio-configuration.ts"
function need(value, message) {
  if (!value) throw Error("Studio configuration: " + message)
  return value
}
function renderField(schema, indent = "") {
  if ("const" in schema) return "z.literal(" + JSON.stringify(schema.const) + ")"
  if (schema.enum) return "z.enum(" + JSON.stringify(schema.enum) + ")"
  if (schema.anyOf?.length === 2 && schema.anyOf[1].type === "null") {
    return renderField(schema.anyOf[0], indent) + ".nullable()"
  }
  switch (schema.type) {
    case "string": return "z.string()"
    case "boolean": return "z.boolean()"
    case "integer": return "z.number().int()"
    case "array": return "z.array(" + (schema.items ? renderField(schema.items, indent) : "z.unknown()") + ")"
    case "object": {
      if (!schema.properties) return "documentObject"
      const lines = Object.keys(schema.properties).sort().map(key => {
        need(/^[A-Za-z]\w*$/u.test(key), "field " + key)
        return indent + "  " + key + ": " + renderField(schema.properties[key], indent + "  ") +
          (schema.required.includes(key) ? "" : ".optional()") + ","
      })
      return ["z.object({", ...lines, indent + "})"].join("\n")
    }
    default: throw Error("Unsupported Studio configuration field " + JSON.stringify(schema))
  }
}

export function renderConfiguration({ receipts, limits, restore }) {
  need(typeof restore === "string" && restore.length, "restore action")
  return [
    "// Generated from native Studio configuration receipts. Do not edit.",
    'import { z } from "zod"',
    "",
    "export function isConfigurationObject(value: unknown): value is Record<string, unknown> {",
    '  return !!value && typeof value === "object" && !Array.isArray(value)',
    "}",
    "const documentObject = z.custom<Record<string, unknown>>(isConfigurationObject)",
    "",
    ...Object.keys(receipts).sort().map(name => "export const " + name + " = " + renderField(receipts[name])),
    "export const restoreSettingsAction = " + JSON.stringify(restore),
    ...Object.keys(limits).sort().map(key => {
      need(Number.isSafeInteger(limits[key]) && limits[key] > 0, key)
      return "export const " + key + " = " + limits[key]
    }),
    "",
  ].join("\n")
}

function fromCargo(log) {
  const ops = new Map()
  for (const match of log.matchAll(/^CV_CONFIGURATION (.+)$/gmu)) {
    const row = JSON.parse(match[1])
    const key = row.method + " " + row.path
    need(!ops.has(key) && row.response && Array.isArray(row.policy?.errors) &&
      row.policy.limits && row.policy.deadlines && (row.method === "GET" ? row.request === null : row.request?.type === "object"), key)
    ops.set(key, row)
  }
  const receipts = {}
  function route(path, name, methods) {
    const get = method => need(ops.get(method + " " + path), method + " " + path)
    const success = row => row.response.anyOf?.[0] ?? row.response
    const read = get("GET")
    receipts[name] = success(read)
    for (const method of methods) need(isDeepStrictEqual(receipts[name], success(get(method))), method + " " + path)
    return get
  }
  const settings = route(DESKTOP_PREFIX + "settings", "NativeSettings", ["PUT","POST"])
  route(DESKTOP_PREFIX + "feature-flags", "NativeFlags", ["PUT"])
  const app = route(API_PREFIX + "codevalanche/studio-ui-state", "NativeAppState", ["PATCH"])("PATCH")
  const workspace = route(workspacePath + "studio-ui-state", "NativeDrafts", ["PATCH"])("PATCH")
  need(ops.size === 9, "operation count")
  return renderConfiguration({
    receipts, restore: settings("POST").request.properties.action.const,
    limits: {
      maxCollapsedProjects: app.policy.limits.collapsedProjectIdsItems,
      maxConversationDrafts: workspace.policy.limits.drafts,
      maxSidebarCharacters: app.policy.limits.sidebarCodePoints,
      maxRendererPreferenceUnits: app.policy.limits.rendererPreferenceUtf16,
    },
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const source = fromCargo(readFileSync(0, "utf8"))
  if (process.argv.includes("--check")) {
    need(source === readFileSync(output, "utf8").replaceAll("\r\n", "\n"), "generated readers differ")
  } else writeFileSync(output, source)
}
