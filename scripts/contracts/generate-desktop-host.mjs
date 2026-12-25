// The DesktopHost adapter is a Tauri surface. desktop/domains/api owns HTTP routes.
// Only expose commands granted to the Studio window, never the isolated playlist.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CODEVALANCHE_DESKTOP_HOST_SCHEMA_INTEGRATION_MANIFEST as schemas,
  CODEVALANCHE_DESKTOP_HOST_SCHEMA_SOURCE_MODULES as modules,
} from "../../lib/desktop/codevalancheDesktopHostContract.ts"

const root = new URL("../../", import.meta.url)
const target = new URL("lib/generated/contracts/desktop-host/index.ts", root)
const readSource = file => readFileSync(new URL(file, root), "utf8").replace(/\r\n/g, "\n")
const direct = [
  "commands/mod", "commands/attachment_selection", "commands/host_load", "commands/menu_shell",
  "commands/diagnostic_export", "commands/service_recovery", "commands/voice_synthesis",
  "window/controls", "window/close_gate", "window/page_watchdog",
]
function need(value, message) {
  if (!value) throw new Error(message)
  return value
}
function unique(map, key, value) {
  need(!map.has(key), "Duplicate desktop command " + key)
  map.set(key, value)
}
function splitFields(source) {
  let depth = 0, start = 0
  const fields = []
  for (let i = 0; i <= source.length; i++) {
    if (source[i] === "<") depth++
    if (source[i] === ">") depth--
    if (depth === 0 && (source[i] === "," || i === source.length)) {
      const field = source.slice(start, i).trim()
      if (field) fields.push(field)
      start = i + 1
    }
  }
  need(depth === 0, "Unbalanced Rust type")
  return fields
}
function wireType(raw) {
  const type = raw.trim().replace(/^serde_json::/, "")
  if (type === "String") return "string"
  if (type === "bool") return "boolean"
  if (type === "Value") return "unknown"
  if (/^(ActionResult|MenuGetResult|BootMilestoneReportResult|MenuKeymapBinding|MenuKeymapChord|MenuKeymapCondition)$/.test(type)) return type
  const part = /^(Option|Vec|BTreeMap|Result)<(.+)>$/.exec(type)
  need(part, "Unmapped Rust type " + raw)
  const args = splitFields(part[2])
  if (part[1] === "Result" && args[1] === "()") return wireType(args[0])
  if (part[1] === "BTreeMap" && args[0] === "String") return "Record<string, " + wireType(args[1]) + ">"
  if (part[1] === "Option") return wireType(args[0]) + " | null"
  if (part[1] === "Vec") return "Array<" + wireType(args[0]) + ">"
  throw new Error("Unmapped Rust type " + raw)
}
function structType(source, name) {
  const body = need(new RegExp("pub struct " + name + " \\{([^}]+)\\}").exec(source), name)[1]
  const fields = splitFields(body).map(field => {
    const [, attrs, key, type] = need(/^((?:#\[serde\([^\]]+\)\]\s*)*)(?:pub )?(\w+):\s*(.+)$/.exec(field), field)
    const omit = attrs.includes('skip_serializing_if = "Option::is_none"')
    need(!attrs || omit || attrs.includes("deserialize_nullable_menu_keymap_chord"), attrs)
    return key + (omit ? "?" : "") + ": " + (omit ? wireType(type).replace(/ \| null$/, "") : wireType(type))
  })
  return "type " + name + " = { " + fields.join("; ") + " }"
}
function signature(args, result) {
  const params = []
  for (const arg of splitFields(args)) {
    const [, key, type] = need(/^(\w+):\s*(.+)$/.exec(arg), arg)
    if (type === "WebviewWindow" || /^State<.+>$/.test(type)) continue
    params.push([key.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase()), wireType(type)])
  }
  return { params, result: wireType(result) }
}
function rustCommands(read) {
  const commands = new Map()
  const bridge = read("desktop/src-tauri/src/host_bridge.rs")
  const shim = need(/#\[tauri::command\]\s*pub async fn \$fn_name\(([^)]*)\) -> ([^{]+)\{/.exec(bridge), "Rust shim")
  const paths = new Map()
  for (const [, name, path] of bridge.matchAll(/^\s*(\w+) => \("([^"]+)", HostGroup::\w+\),/gm)) {
    unique(commands, name, signature(shim[1], shim[2]))
    unique(paths, name, path)
  }
  for (const [, name, path] of bridge.matchAll(/^\s*\("(\w+)", "([\w.]+)"\),/gm)) unique(paths, name, path)
  const load = read("desktop/src-tauri/src/commands/host_load.rs")
  const loadNames = [...need(/pub const HOST_LOAD_COMMANDS: [^=]+=\s*&\[([^\]]+)\]/.exec(load), "host load")[1].matchAll(/"(\w+)"/g)]
  for (const [, index, path] of bridge.matchAll(/\(HOST_LOAD_COMMANDS\[(\d+)\], "([\w.]+)"\)/g)) {
    unique(paths, loadNames[Number(index)][1], path)
  }
  for (const file of direct) {
    const source = read("desktop/src-tauri/src/" + file + ".rs")
    const wired = /pub const WIRED_COMMANDS: [^=]+=\s*&\[([^\]]+)\]/.exec(source)
    if (wired) for (const [, name, path] of wired[1].matchAll(/\("(\w+)", "([\w.]+)"\)/g)) unique(paths, name, path)
    for (const [, name, args, result] of source.matchAll(/#\[tauri::command\]\s*pub (?:async )?fn (\w+)\(([^)]*)\) -> ([^{]+)\{/g)) {
      unique(commands, name, signature(args, result))
    }
  }
  return { commands, paths }
}

// A Rust Value has no declared fields. Narrow its request only where the existing
// host schema owns an exported DTO. The result remains unknown without such evidence.
function declaredType(read, entry, side) {
  if (!entry) return "unknown"
  const file = modules[entry.source].replace(/^\.\//, "")
  const id = entry[side]
  if (!/^\w+$/.test(id) || !new RegExp("^export (type|interface) " + id + "\\b", "m").test(read("lib/desktop/" + file))) return "unknown"
  return 'import("../../../desktop/' + file + '").' + id
}
export function generateDesktopHost(read = readSource) {
  const { commands, paths } = rustCommands(read)
  const permission = read("desktop/src-tauri/permissions/desktop-host.toml")
  const allowed = [...need(/commands\.allow\s*=\s*\[([^\]]+)\]/.exec(permission), "permission")[1].matchAll(/"(\w+)"/g)].map(m => m[1])
  const bridge = read("desktop/src-tauri/src/desktop-host-bridge.js")
  const { methods, methodNames } = JSON.parse(read("desktop/src-tauri/tests/bridge-execution.expected.json"))
  const byCommand = new Map()
  for (const [path, { command }] of Object.entries(methods)) unique(byCommand, command, path)
  const entries = new Map()
  for (const command of allowed.sort()) {
    if (/^(account_auth_|updates_|computer_use_)/.test(command)) continue
    const { params, result } = need(commands.get(command), "Missing Rust signature " + command)
    const path = paths.get(command)
    // The parity harness lists userBrowser.agent without invoking it. Its actual
    // payload is independently exercised by desktop-host-contract.test.mts.
    if (path === "userBrowser.agent" && !byCommand.has(command)) {
      need(command === "user_browser_agent" && methodNames.includes(path) &&
        /userBrowser:\s*\{\s*agent:\s*\(request\)\s*=>\s*call\('user_browser_agent', request\)/.test(bridge),
        "Desktop path mismatch " + command)
    } else need(path === byCommand.get(command), "Desktop path mismatch " + command)
    const entry = schemas.find(item => item.path === path)
    if (path) need(entry, "Missing desktop schema " + path)
    const adapter = need(new RegExp("(call|noArgs|invokeRaw)\\('" + command + "'").exec(bridge), "Missing Studio call " + command)[1]
    if (adapter !== "invokeRaw") {
      need(params.length === 1 && params[0][0] === "request" && params[0][1] === "unknown", "Invalid request wrapper " + command)
    }
    const fields = params.map(([key, raw]) => {
      const type = adapter === "noArgs" ? "null" : adapter === "call" ? declaredType(read, entry, "requestSchema") : raw
      return key + ": " + type
    })
    const args = fields.length ? "{ " + fields.join("; ") + " }" : "undefined"
    const answer = result === "unknown" ? declaredType(read, entry, "responseSchema") : result
    unique(entries, command, "  " + command + ": { args: " + args + "; result: " + answer + " }")
  }
  need(entries.size > 0, "Empty DesktopHost contract")
  const shared = read("desktop/src-tauri/src/contract.rs") + "\n" + read("desktop/src-tauri/src/commands/mod.rs")
  return [
    "// Generated by scripts/contracts/generate-desktop-host.mjs.",
    ...["MenuKeymapChord", "MenuKeymapCondition", "MenuKeymapBinding", "MenuGetResult", "ActionResult", "BootMilestoneReportResult"].map(name => structType(shared, name)),
    "", "export interface DesktopHostCommands {", ...entries.values(), "}", "",
    'export type DesktopHostArgs<K extends keyof DesktopHostCommands> = DesktopHostCommands[K]["args"]',
    'export type DesktopHostResult<K extends keyof DesktopHostCommands> = DesktopHostCommands[K]["result"]', "",
  ].join("\n")
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = generateDesktopHost()
  if (process.argv.includes("--check")) {
    need(readFileSync(target, "utf8").replace(/\r\n/g, "\n") === output, "Regenerate the DesktopHost contract")
  } else {
    mkdirSync(dirname(fileURLToPath(target)), { recursive: true })
    writeFileSync(target, output)
  }
}
