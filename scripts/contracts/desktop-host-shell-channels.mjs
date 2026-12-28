// Mix and the one-use key card use their own bridge objects. Their commands are
// still read from Rust here, so a changed argument or reply stops the generator.
import { stripRustComments } from "./wire-constant-readers.mjs"

const shell = "desktop/src-tauri/src/"
const need = (value, name) => {
  if (!value) throw new Error("Shell channel: " + name)
  return value
}
const camel = name => name.replace(/_([a-z])/g, (_, char) => char.toUpperCase())
const scalars = { String: "string", bool: "boolean", u8: "number", u32: "number", u64: "number", f64: "number" }
const mixReplies = 'import("../mix-replies.ts").'
const decisions = 'import("../studio-decision-replies.ts").'

export function desktopShellChannels(read, bridge) {
  const rust = file => stripRustComments(read(shell + file + ".rs"))
  const host = rust("commands/mix_export/host"), exported = rust("commands/mix_export")
  const post = rust("commands/mix_post"), text = rust("commands/mix_post/text"), route = rust("commands/mix_post/route")
  const store = rust("commands/mix_projects/store"), transfer = rust("commands/mix_projects/transfer"), disk = rust("commands/mix_projects/disk")
  const custody = rust("native_composition/agents_custody")
  const found = (source, pattern, name) => need(pattern.exec(source), name)

  function fields(body, types, name) {
    return body.split(",").map(field => field.trim()).filter(Boolean).map(field => {
      const [, key, optional, type] = found(field, /^(?:pub )?(\w+): (?:(Option)<)?(\w+)>?$/, name + " field " + field)
      return camel(key) + (optional ? "?: " : ": ") + need(types[type], name + " type " + type) + (optional ? " | null" : "")
    }).join("; ")
  }
  function struct(source, name, types = scalars) {
    const [, attributes, body] = found(source, new RegExp("((?:#\\[[^\\n]+\\]\\s*)+)(?:pub(?:\\(crate\\))? )?struct " + name + " \\{([^}]+)\\}"), name)
    need(attributes.includes('rename_all = "camelCase"') && attributes.includes("deny_unknown_fields"), name + " names")
    return "{ " + fields(body, types, name) + " }"
  }
  // The caller, the shell state and the job list come from Tauri, never from the Studio.
  function command(source, name, args, reply) {
    const [, params, result] = found(source, new RegExp("#\\[tauri::command\\]\\s*pub(?:\\(crate\\))? (?:async )?fn " + name + "\\(([^)]*)\\) -> ([^{]+) \\{"), name)
    const own = params.split(/,(?![^<]*>)/).map(value => value.trim())
      .filter(value => value && !/^\w+: (?:WebviewWindow|State<'_, \w+>)$/.test(value))
    need(own.join() === args && result === reply, name + " signature")
  }

  command(host, "mix_export_open", "bytes: u64", "Result<String, Failure>")
  command(host, "mix_export_append", "request: Request<'_>", "Result<(), Failure>")
  command(host, "mix_export_run", "request: SilentExport", "Result<ExportResult, Failure>")
  command(host, "mix_export_read", "source_id: String,offset: u64", "Result<Response, Failure>")
  command(host, "mix_export_close", "source_id: String", "Result<(), Failure>")
  need(bridge.includes("return internals.invoke(method, args, { headers: { 'x-mix-id': id, 'x-mix-offset': offset } })") &&
    bridge.includes("if (!['mix_export_open', 'mix_export_run', 'mix_export_read', 'mix_export_close'].includes(method))") &&
    bridge.includes("return invokeRaw(method, args)"), "Mix export calls")
  const mode = found(exported, /pub enum ExportMode \{\s*#\[serde\(rename = "([\w-]+)"\)\]\s*\w+,\s*\}/, "Mix export mode")[1]

  command(post, "mix_post", "request: Value", "Result<String, MixError>")
  command(post, "mix_post_cancel", "request: Value", "Result<bool, MixError>")
  need(bridge.includes("return call('mix_post', { jobId, kind, prompt })") &&
    bridge.includes("return call('mix_post', { jobId, kind, prompt, driverId, modelId, connectionId, textOnlyConfirmed })") &&
    bridge.includes("return call('mix_post_cancel', { jobId })"), "Mix text calls")
  const kinds = [...text.matchAll(/"(\w+)" => PostKind::\w+/g)].map(match => match[1])
  const drivers = [...found(route, /matches!\(driver\.as_str\(\), ("\w+"(?: \| "\w+")*)\)/, "Mix drivers")[1].matchAll(/"(\w+)"/g)].map(match => match[1])
  need(kinds.length && ["driverId", "modelId", "connectionId"].every(key => route.includes('fields.remove("' + key + '")?.as_str()?')) &&
    route.includes('fields.len() != 7 || fields.remove("textOnlyConfirmed")? != true') &&
    text.includes('request.get("jobId")?.as_str()?') && text.includes('request.get("prompt")?.as_str()?'), "Mix text request")
  const union = values => values.map(value => JSON.stringify(value)).join(" | ")
  const job = "jobId: string; kind: " + union(kinds) + "; prompt: string"

  command(rust("commands/mix_projects"), "mix_projects", "request: Value", "Result<Value, &'static str>")
  need(bridge.includes("mixProjects: (request) => call('mix_projects', request)"), "Mix project call")
  need(/struct Request \{\s*scope: String,\s*#\[serde\(flatten\)\]\s*op: Op,\s*\}/.test(store), "Mix project envelope")
  const operations = found(store, /tag = "op",\s*rename_all = "camelCase",\s*rename_all_fields = "camelCase",\s*deny_unknown_fields\s*\)\]\s*enum Op \{([\s\S]*?)\n\}/, "Mix project operations")[1]
  const edit = struct(store, "Edit"), requests = []
  const rest = operations.replace(/(\w+) \{([^}]*)\},/g, (_, name, body) => {
    const own = fields(body, { ...scalars, Edit: edit }, name)
    requests.push('{ scope: string; op: "' + name[0].toLowerCase() + name.slice(1) + '"' + (own ? "; " + own : "") + " }")
    return ""
  })
  need(requests.length && !rest.trim(), "Mix project operation " + rest.trim())
  need(transfer.includes('json!({"id":transfer.recent.id,"token":transfer.token})') &&
    transfer.includes('json!({"token":item.token,"recent":item.recent,"edit":p.edit,"fileName":p.file_name,"lastModified":p.last_modified})') &&
    transfer.includes("Ok(json!(entry.offset))") && transfer.includes("Ok(Value::String(STANDARD.encode(bytes)))") &&
    disk.includes("Ok(json!(entries))") && disk.split("Ok(json!(project.recent))").length === 3, "Mix project replies")
  const recent = mixReplies + "MixRecentReply"

  command(custody, "studio_custody_pending", "scope: Subject", "Option<Value>")
  command(custody, "studio_custody_answer", "request: Request<'_>", "bool")
  need(bridge.includes("pending: (scope) => invokeRaw('studio_custody_pending', { scope })") &&
    bridge.includes("answer: (frame) => invokeRaw('studio_custody_answer', frame)") &&
    custody.includes("let InvokeBody::Raw(frame) = request.body() else"), "key card calls")

  const rows = {
    mix_export_open: ["{ bytes: number }", "string"],
    mix_export_append: ["Uint8Array", "null"],
    mix_export_run: ["{ request: " + struct(exported, "SilentExport", { ...scalars, ExportMode: JSON.stringify(mode) }) + " }", mixReplies + "MixExportResult"],
    mix_export_read: ["{ sourceId: string; offset: number }", "ArrayBuffer"],
    mix_export_close: ["{ sourceId: string }", "null"],
    mix_post: ["{ request: { " + job + " } | { " + job + "; driverId: " + union(drivers) + "; modelId: string; connectionId: string; textOnlyConfirmed: true } }", "string"],
    mix_post_cancel: ["{ request: { jobId: string } }", "boolean"],
    mix_projects: ["{ request: " + requests.join(" | ") + " }", recent + "[] | " + recent + " | { id: string; token: string } | { token: string; recent: " +
      recent + "; edit: " + edit + "; fileName: string; lastModified: number } | string | number | null"],
    studio_custody_pending: ["{ scope: " + struct(custody, "Subject") + " }", decisions + "CustodyCardReply | null"],
    studio_custody_answer: ["Uint8Array", "boolean"],
  }
  return new Map(Object.entries(rows).map(([name, [args, result]]) => [name, "  " + name + ": { args: " + args + "; result: " + result + " }"]))
}
