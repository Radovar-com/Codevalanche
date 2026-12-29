// RemotePcs shims take one Value. Derive the positional renderer adapter from
// the exact_object field order, and check it against the real JavaScript bridge.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop RemotePcs: " + name)
  return condition
}

function limits(source) {
  const pc = need(/pub fn is_pc_id\(value: &str\) -> bool \{\s*value\.len\(\) == (\d+) && value\.bytes\(\)\.all\(\|byte\| matches!\(byte, b'0'\.\.=b'9' \| b'a'\.\.=b'f'\)\)\s*\}/u.exec(source), "pcId")
  const command = need(/pub fn is_command_id\(value: &str\) -> bool \{\s*\((\d+)\.\.=(\d+)\)\.contains\(&value\.len\(\)\) && value\.bytes\(\)\.all\(\|byte\| byte\.is_ascii_alphanumeric\(\) \|\| byte == b'_' \|\| byte == b'-'\)\s*\}/u.exec(source), "commandId")
  const name = need(/pub fn is_pc_name\(value: &str\) -> bool \{\s*!value\.is_empty\(\)\s*&& value\.trim\(\) == value\s*&& value\.encode_utf16\(\)\.count\(\) <= (\d+)\s*&& !value\.chars\(\)\.any\(\|character\| \{\s*character\.is_control\(\) \|\| matches!\(character, '\\u\{202A\}'\.\.='\\u\{202E\}' \| '\\u\{2066\}'\.\.='\\u\{2069\}'\)/u.exec(source), "name")
  const conversation = need(/!id\.is_empty\(\) && id\.chars\(\)\.count\(\) <= (\d+)/u.exec(source), "conversationId")
  const model = need(/!model\.is_empty\(\) && model\.chars\(\)\.count\(\) <= (\d+)/u.exec(source), "modelId")
  const result = {
    pcChars: Number(pc[1]), commandMin: Number(command[1]), commandMax: Number(command[2]), nameUtf16: Number(name[1]),
    conversationChars: Number(conversation[1]), modelChars: Number(model[1]),
    projectChars: readRustConstant(source, "PROJECT_ROOT_MAX_CHARS").value,
    messageChars: readRustConstant(source, "MESSAGE_MAX_CHARS").value,
  }
  need(Object.values(result).every(max => Number.isSafeInteger(max) && max > 0) && result.commandMin <= result.commandMax, "limits")
  return result
}

export function desktopRemotePcContract(read, bridge) {
  const source = stripRustComments(read("desktop/src-tauri/src/commands/remote_pcs.rs")).split("#[cfg(test)]")[0]
  const shim = stripRustComments(read("desktop/src-tauri/src/host_bridge.rs"))
  const base = need(/fn pc_id_request\([^]*?exact_object\(request, &\["(\w+)"\], optional, REQUEST_INVALID\)\?;\s*match object\.get\("\1"\)\.and_then\(Value::as_str\) \{\s*Some\(id\) if is_pc_id\(id\) => Ok/u.exec(source), "pc_id_request")[1]
  const fields = {
    pcId: "validPcId(pcId)", commandId: "validPcCommand(commandId)", name: "validPcName(name)",
    target: '(target === "auto" || validPcId(target))',
    conversationId: "validPcText(conversationId, remotePcLimits.conversationChars, false)",
    modelId: "validPcText(modelId, remotePcLimits.modelChars, false)",
    projectRoot: "validPcText(projectRoot, remotePcLimits.projectChars, true)",
    text: "validPcText(text, remotePcLimits.messageChars, true)",
  }
  const signatures = new Map()
  const transport = [], calls = []
  const actions = new Set(["check", "forget", "readConversations", "pendingCommands", "rename", "resend", "discard", "send", "startRun"])
  const body = source.split("pub fn validate_request(")[1]?.split("\n}")[0]
  const cases = /^        ("remotePcs\.\w+"(?: \| "remotePcs\.\w+")*) => (pc_id_request\(request, &\[\]\),|\{[^]*?^        \})/gmu
  for (const [, paths, branch] of need(body, "requests").matchAll(cases)) {
    const names = [...paths.matchAll(/"remotePcs\.(\w+)"/gu)].map(match => match[1]).filter(name => actions.has(name))
    if (!names.length) continue
    const single = branch.startsWith("pc_id_request")
    const keys = single ? [base] : JSON.parse(need(/exact_object\(request, &(\[[^\]]+\]), &\[\], REQUEST_INVALID\)\?/u.exec(branch), paths)[1])
    need(keys.length && keys.every(key => Object.hasOwn(fields, key)), "keys " + paths)
    if (!single) {
      for (const key of keys) need(branch.includes('object.get("' + key + '").and_then(Value::as_str)'), key)
      if (keys.includes("pcId")) need(branch.includes('!object.get("pcId").and_then(Value::as_str).is_some_and(is_pc_id)'), paths)
      if (keys.includes("name")) need(branch.includes("Some(name) if is_pc_name(name) => Ok(())"), paths)
      if (keys.includes("commandId")) need(branch.includes('object.get("commandId").and_then(Value::as_str).is_some_and(is_command_id)'), paths)
      if (keys.includes("target")) need(branch.includes('target != "auto" && !is_pc_id(target)') &&
        branch.includes("!root.trim().is_empty() && root.chars().count() <= PROJECT_ROOT_MAX_CHARS") &&
        branch.includes("if root && model && text"), paths)
      if (keys.includes("conversationId")) need(branch.includes("if conversation && text"), paths)
      if (keys.includes("text")) need(branch.includes("!text.trim().is_empty() && text.chars().count() <= MESSAGE_MAX_CHARS"), paths)
    }
    for (const method of names) {
      const command = "remote_pcs_" + method.replace(/[A-Z]/gu, letter => "_" + letter.toLowerCase())
      const args = keys.join(", ")
      need(shim.includes(command + ' => ("remotePcs.' + method + '", HostGroup::RemotePcs)'), "shim " + method)
      need(bridge.includes(method + ": (" + args + ") => call('" + command + "', { " + args + " })"), "bridge " + method)
      need(!signatures.has(command), method)
      signatures.set(command, { request: "{ " + keys.map(key => "readonly " + key + ": string").join("; ") + " }" })
      transport.push("  " + method + "(" + keys.map(key => key + ': PcRequest<"' + command + '">["' + key + '"]').join(", ") + "): Promise<unknown>")
      calls.push("    " + method + "(" + args + ") {",
        "      if (" + keys.map(key => "!" + fields[key]).join(" || ") + ") return Promise.resolve(null)",
        "      return api." + method + "(" + args + ")", "    },")
    }
  }
  need(signatures.size === actions.size, "incomplete command group")
  return { signatures, lines: [
    "const remotePcLimits = " + JSON.stringify(limits(source)) + " as const",
    ...checks,
    'type PcRequest<K extends keyof DesktopHostCommands> = DesktopHostArgs<K> extends { request: infer R } ? R : never',
    "export type DesktopPcBridge = {", ...transport, "}",
    "export function createDesktopPcRequests(api: DesktopPcBridge): DesktopPcBridge {",
    "  return {", ...calls, "  }", "}",
  ] }
}

const checks = String.raw`function validPcId(value: unknown): value is string {
  return typeof value === "string" && value.length === remotePcLimits.pcChars && !/[^0-9a-f]/u.test(value)
}
function validPcCommand(value: unknown): value is string {
  return typeof value === "string" && value.length >= remotePcLimits.commandMin &&
    value.length <= remotePcLimits.commandMax && !/[^A-Za-z0-9_-]/u.test(value)
}
function validPcName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= remotePcLimits.nameUtf16 &&
    !/^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(value)
}
function validPcText(value: unknown, limit: number, nonblank: boolean): value is string {
  if (typeof value !== "string" || !value || value.length > 2 * limit || /\p{Cs}/u.test(value)) return false
  if (nonblank && !/\P{White_Space}/u.test(value)) return false
  // Rust chars() counts Unicode scalar values. The name above counts UTF-16 units.
  return value.length <= limit || Array.from(value).length <= limit
}`.split("\n")
