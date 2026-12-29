import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

/** The other records are reached through the operation that answers with them. */
const readByScreens = new Set(["ImportRun", "ImportProvenance", "Detection", "Reference", "SourceList", "Preview", "Status", "Autosync", "Provenance",
  "SyncRow", "Sync", "RemovedProject", "UnlistedProject", "ProjectFailure", "CatalogEntry"])
export const wireOutput = "lib/generated/contracts/import-source/archive-import.ts"
const root = "desktop/native/rust/codevalanche-conversations/src/"
const host = "desktop/native/rust/codevalanche-native-host/src/archive_conversations"
const wire = root + "imports/wire"
const need = (condition, name) => {
  if (!condition) throw Error("Import contract: " + name)
}

// Read only the two local macro forms. Never infer a field from a handler,
// an example or a .ts interface. Unknown types fail generation.
export function readMembers(source) {
  const records = new Map()
  for (const [, name, body] of source.matchAll(/^(?:record|bind)!\((\w+)(?:<'a>)? \{([^}]+)\}\);/gmu)) {
    const fields = []
    let optional = false
    for (const line of body.trim().split("\n").map(row => row.trim())) {
      if (line === ";" || line === "|") { optional = line === ";"; continue }
      const match = /^(\w+): (.+?) => "(\w+)",$/u.exec(line)
      need(match, name + " member " + line)
      const [, field, type, key] = match
      need(field.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase()) === key, name + " member " + field)
      need(!fields.some(item => item.key === key), name + " duplicate " + key)
      fields.push({ field, type: type.replaceAll("<'a>", "").replaceAll("&'a ", ""), key, optional })
    }
    need(!records.has(name), name + " declared twice")
    records.set(name, fields)
  }
  return records
}

function schemaFor(records, name) {
  const nested = /^(Vec|Option)<(.+)>$/u.exec(name)
  if (nested) {
    const schema = schemaFor(records, nested[2])
    return nested[1] === "Vec" ? { type: "array", items: schema } : { anyOf: [schema, { type: "null" }] }
  }
  if (name === "SourceMap") return { type: "object", additionalProperties: schemaFor(records, "SourceState") }
  if (name === "Success") return { const: true }
  if (name === "Failure" || name === "Rejected") return { const: false }
  if (name === "Issues") return { type: "array", items: { type: "object", additionalProperties: true } }
  if (name === "FileNames") return { type: "array", items: { type: "string" } }
  if (name === "Projection") return { type: "object" }
  if (["String", "JsString", "str"].includes(name)) return { type: "string" }
  if (["u32", "usize"].includes(name)) return { type: "integer", minimum: 0 }
  if (name === "i64") return { type: "integer" }
  if (name === "bool") return { type: "boolean" }
  const fields = records.get(name)
  need(fields, "unknown field type " + name)
  return {
    type: "object", additionalProperties: false,
    required: fields.filter(item => !item.optional).map(item => item.key),
    properties: Object.fromEntries(fields.map(item => [item.key, schemaFor(records, item.type)])),
  }
}

export function archiveImportWire(read) {
  const rust = file => stripRustComments(read(file + ".rs").replaceAll("\r", ""))
  const catalog = rust(host + "/wire")
  const records = readMembers(rust(wire + "/records") + "\n" + catalog)
  const ops = rust(wire + "/operations")
  const constants = [ops, rust(wire), rust(host), catalog, ...["http", "mod", "census"].map(file => rust(root + "archive/" + file))].join("\n")
  const values = new Map()
  const constant = name => {
    if (!values.has(name)) values.set(name, readRustConstant(constants, name).value)
    return values.get(name)
  }
  const json = text => JSON.parse(text.replace(/"[^"]*"|(?:super::)?([A-Z][A-Z_0-9]+)/gu,
    (token, key) => key ? JSON.stringify(constant(key)) : token))
  const handlers = { Archive: rust(root + "archive/http"), Import: rust(root + "imports/http") }
  const operations = {}
  const replies = {}
  const routes = rust(root + "routes")
  for (const [, id, method, route, types, client, policy] of ops.matchAll(
    /^operation!\((\w+), "(\w+)", (\w+), ([\w |'<>]+),\s*"(\w+)", ([^;]+)\);/gmu)) {
    const [request, errors, limits] = json("[" + policy + "]")
    const path = routes.split("RouteId::" + route + ',path:"')[1]?.split('"')[0]
    need(path, id + " route")
    const variants = types.replace("<'a>", "").split(" | ").map(name => name.replace(/ as \w+$/u, ""))
    replies[id] = variants
    const schemas = variants.map(name => schemaFor(records, name))
    const response = schemas.length === 1 ? schemas[0] : { anyOf: schemas }
    const handler = handlers[id.startsWith("Archive") ? "Archive" : "Import"].replace(/\s+/gu, "")
    const arm = handler.split("(wire::" + id + "::METHOD,wire::" + id + "::PATH)=>")[1]?.split(/\(wire::\w+::METHOD,/u)[0]
    need(arm?.includes("Writer::<wire::" + id + ">::send("), id + " dispatch")
    need(!operations[id], id + " duplicate")
    const message = schemaFor(records, "MessageError")
    const failure = method === "DELETE" ? { anyOf: [message, schemaFor(records, "CodeError")] } : message
    operations[id] = { method, path, request, response, failure, status: constant("SUCCESS"), errors, limits,
      maxBodyBytes: constant("MAX_BODY"), deadlines: { client, nativeMs: null } }
  }
  const expected = [...routes.matchAll(/path:"(\/api\/codevalanche-desktop\/(?:import|archive)\/[^"]+)",methods:&(\[[^\]]+\])/gu)]
    .flatMap(([, path, methods]) => JSON.parse(methods).map(method => method + " " + path))
  const actual = Object.values(operations).map(op => op.method + " " + op.path)
  need(expected.length && expected.sort().join("\n") === actual.sort().join("\n"), "method/path coverage")
  const page = catalog.split("pub fn archive_catalog_contract() -> Value {")[1]?.split("json!(")[1]?.split("\n    })")[0]
  need(page, "catalog export")
  const shell = rust("desktop/src-tauri/src/native_route_archive_conversations")
  operations.ArchiveCatalog = { path: readRustConstant(shell, "PATH").value, ...json(page.replace(/(\w+)::schema\(\)/gu, (_, name) => JSON.stringify(schemaFor(records, name))) + "}") }
  const pageOp = operations.ArchiveCatalog
  need(shell.includes('[("' + pageOp.method + '", "desktop.settings_read")]') &&
    shell.includes("Some(status @ (" + pageOp.status + " | 400 | 503))") &&
    shell.includes('answer(status as u16, &[("content-type", JSON)], body.as_bytes().to_vec())') &&
    shell.includes('Some(409) => Err("archive_snapshot_not_held")') &&
    shell.includes('Some(500) => Err("archive_unavailable")'), "catalog adapter")
  replies.ArchiveCatalog = ["CatalogPage"]
  return { records, operations, replies }
}

const inputTypes = {
  "Reference[]": "readonly z.infer<typeof Reference>[]",
  ImportSelection: "{ sourceId: string; preview: string }",
}

function renderField(type) {
  const nested = /^(Vec|Option)<(.+)>$/u.exec(type)
  if (nested) return nested[1] === "Vec" ? "z.array(" + renderField(nested[2]) + ")" : renderField(nested[2]) + ".nullable()"
  switch (type) {
    case "SourceMap": return "z.record(z.string(), SourceState)"
    case "FileNames": return "z.array(z.string())"
    case "Projection": return "z.object({}).passthrough()"
    case "String": case "JsString": case "str": return "z.string()"
    case "u32": case "usize": return "z.number().int().nonnegative()"
    case "i64": return "z.number().int()"
    case "bool": return "z.boolean()"
    case "Success": return "z.literal(true)"
    case "Failure": case "Rejected": return "z.literal(false)"
    case "Issues": return "z.array(z.object({}).passthrough())"
    default: return type
  }
}

export function renderArchiveImport(read) {
  const { records, operations, replies } = archiveImportWire(read)
  const lines = [
    "// Generated from the native archive and import writers. Do not edit.",
    'import { z } from "zod"',
    'import { codevalancheRoutePath } from "../workspace-routes/index.ts"',
    'import { ArchivePlan as Plan, ArchiveConfirmation as Confirmation } from "../workspace-routes/archive-reads.ts"', "",
  ]
  for (const [name, fields] of records) {
    if (["Eligible", "Skipped", "Plan", "Confirmation"].includes(name)) continue
    lines.push((readByScreens.has(name) ? "export " : "") + "const " + name + " = z.object({")
    for (const { key, type, optional } of fields) {
      lines.push("  " + key + ": " + renderField(type) + (optional ? ".optional()" : "") + ",")
    }
    lines.push("})", "")
  }
  // Select the invalid-query arm even if its required issues list is damaged.
  // The shorter catalog error has the same remaining fields.
  const queryCodes = operations.ArchiveCatalog.errors.filter(code => typeof code === "string" && code.endsWith("_query_invalid"))
  need(queryCodes.length === 1, "catalog query error code")
  lines.push("const queryError = " + JSON.stringify(queryCodes[0]),
    "const queryFailure = CatalogInvalid.strict().extend({",
    "  errorCode: z.literal(queryError), issues: z.array(CatalogIssue.strict()).min(1),",
    "})",
    "const catalogFailure = CatalogError.strict().refine(body => body.errorCode !== queryError)", "",
    "export const archiveImport = {")
  for (const [name, op] of Object.entries(operations)) {
    const { method, path, request, status, errors, limits, maxBodyBytes, deadlines } = op
    const variants = replies[name]
    const policy = { request, status, errors, limits, ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }), deadlines }
    lines.push("  " + name + ": {", '    method: "' + method + '", path: codevalancheRoutePath("' + path + '"),')
    lines.push("    response: " + (variants.length === 1 ? variants[0] : "z.union([" + [...variants].reverse().map(variant => variant + ".strict()").join(", ") + "])") + ",")
    const failure = name === "ArchiveCatalog" ? "z.union([queryFailure, catalogFailure])" :
      method === "DELETE" ? "z.union([MessageError.strict(), CodeError.strict()])" : "MessageError"
    lines.push("    failure: " + failure + ",")
    for (const [key, value] of Object.entries(policy)) lines.push("    " + key + ": " + JSON.stringify(value) + ",")
    lines.push("  },")
  }
  lines.push("} as const", "", "export type ArchiveImportInput = {")
  for (const [name, { request }] of Object.entries(operations)) {
    const fields = Object.entries(request.body ?? request.query).map(([field, type]) =>
      field + ": " + (inputTypes[type] ?? type))
    lines.push("  " + name + ": " + (fields.length ? "{ " + fields.join("; ") + " }" : "Record<string, never>"))
  }
  lines.push("}", "",
    "type Read = { [K in keyof typeof archiveImport]: typeof archiveImport[K][\"method\"] extends \"GET\" ? K : never }[keyof typeof archiveImport]",
    "export function archiveImportQuery<K extends Read>(name: K, input: ArchiveImportInput[K]) {",
    "  const query = Object.entries(input).filter(([, value]) => value !== undefined)",
    '    .map(([key, value]) => key + "=" + encodeURIComponent(String(value))).join("&")',
    '  return archiveImport[name].path + (query ? "?" + query : "")',
    "}", "",
    "export function acceptsArchiveImport(operation: keyof typeof archiveImport, response: { ok?: boolean; status?: number | null }) {",
    "  return response.ok !== false && (response.status === undefined || response.status === archiveImport[operation].status)",
    "}", "")
  return lines.join("\n")
}
