// The connected browser takes one closed request, tagged by "op", and answers with the reply that generate-studio-decision-replies.mjs reads.
import { stripRustComments } from "./wire-constant-readers.mjs"

const command = "real_browser_control"
const need = (value, name) => {
  if (!value) throw new Error("Connected browser: " + name)
  return value
}
const camel = name => name.replace(/_([a-z])/g, (_, char) => char.toUpperCase())

function fields(body, types) {
  return body.split(",").map(field => field.trim()).filter(Boolean).map(field => {
    const [, key, optional, type] = need(/^(\w+): (?:(Option)<)?(\w+)>?$/.exec(field), "unsupported field " + field)
    return camel(key) + (optional ? "?: " : ": ") + need(types[type], "unmapped type " + type) + (optional ? " | null" : "")
  }).join("; ")
}

export function desktopRealBrowserEntry(read, bridge, methods) {
  const source = stripRustComments(read("desktop/src-tauri/src/real_browser.rs"))
  need(/#\[tauri::command\]\s*pub\(crate\) async fn real_browser_control\(\s*window: WebviewWindow,\s*shell: State<'_, ShellState>,\s*request: Control,\s*\) -> Result<Value, \(\)> \{/
    .test(source), "command signature")
  need(bridge.includes("realBrowserControl: (request) => call('" + command + "', request)"), "Studio call")
  need(methods.realBrowserControl?.command === command, "bridge path")
  const subject = need(/#\[serde\(rename_all = "camelCase", deny_unknown_fields\)\]\s*pub\(crate\) struct Subject \{([^}]+)\}/.exec(source), "subject")[1]
  const body = need(/#\[serde\(tag = "op", rename_all = "camelCase", deny_unknown_fields\)\]\s*pub\(crate\) enum Control \{([\s\S]*?)\n\}/.exec(source), "request")[1]
  const types = { String: "string", Subject: "{ " + fields(subject, { String: "string" }) + " }" }
  const requests = []
  const rest = body.replace(/(#\[serde\(rename_all = "camelCase"\)\]\s*)?(\w+)(?: \{([^}]*)\})?,/g, (_, renamed, name, members) => {
    need(renamed || !members?.includes("_"), "field names of " + name)
    requests.push('{ op: "' + name[0].toLowerCase() + name.slice(1) + '"' + (members ? "; " + fields(members, types) : "") + " }")
    return ""
  })
  need(requests.length && !rest.trim(), "unsupported request " + rest.trim())
  return "  " + command + ": { args: { request: " + requests.join(" | ") + " }; result: import(\"../studio-decision-replies.ts\").ConnectedBrowserReply }"
}
