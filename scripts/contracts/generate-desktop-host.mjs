import { shellRepliesFile, shellReply } from "./desktop-host-shell-replies.mjs"
// The DesktopHost adapter is a Tauri surface. desktop/domains/api owns HTTP routes.
// Only expose commands granted to the Studio window, never the isolated playlist.
import { desktopRealBrowserEntry } from "./desktop-host-real-browser.mjs"
import { desktopShellChannels } from "./desktop-host-shell-channels.mjs"
import { desktopRemotePcContract } from "./desktop-host-remote-pcs.mjs"
import { desktopAttachmentContract } from "./desktop-host-attachments.mjs"
import { desktopWorkspaceActionContract, desktopWorkspaceContract } from "./desktop-host-workspace.mjs"
import { desktopSafeResetContract } from "./desktop-host-safe-reset.mjs"
import { desktopRestartContract } from "./desktop-host-service-recovery.mjs"
import { desktopSidecarContract } from "./desktop-host-sidecar.mjs"
import { desktopCutoutContract, desktopWindowContract } from "./desktop-host-window.mjs"
import { desktopPtyLifecycleContract } from "./desktop-host-lifecycle.mjs"
import { desktopPtyStreamContract } from "./desktop-host-replay.mjs"
import { desktopPtyContract } from "./desktop-host-pty.mjs"
import { desktopKeymapContract } from "./desktop-host-keymap.mjs"
import { desktopPowerActivityContract, desktopPowerContract } from "./desktop-host-power.mjs"
import { desktopPlatformContract } from "./desktop-host-platform.mjs"
import { desktopSubscriptionLines } from "./desktop-host-subscriptions.mjs"
import { hostLoadContract } from "./desktop-host-load.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"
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
  if (type === "Pick") return 'SelectionReply<"attachment_selection_pick">'
  if (type === "EditorList") return 'SelectionReply<"list_workspace_editors">'
  if (type === "OpenReply") return 'SelectionReply<"open_workspace_in_editor">'
  if (type === "RevealReply") return 'SelectionReply<"reveal_workspace">'
  if (/^(DiagnosticSaveResult|DiagnosticSaveError|MenuGetResult|BootMilestoneReportResult|MenuKeymapBinding|MenuKeymapChord|MenuKeymapCondition)$/.test(type)) return type
  const part = /^(Option|Vec|BTreeMap|Result)<(.+)>$/.exec(type)
  need(part, "Unmapped Rust type " + raw)
  const args = splitFields(part[2])
  if (part[1] === "Result" && args[1] === "()") return wireType(args[0])
  if (part[1] === "BTreeMap" && args[0] === "String") return "Record<string, " + wireType(args[1]) + ">"
  if (part[1] === "Option") return wireType(args[0]) + " | null"
  if (part[1] === "Vec") return "Array<" + wireType(args[0]) + ">"
  throw new Error("Unmapped Rust type " + raw)
}
function structFields(source, name) {
  const body = need(new RegExp("pub struct " + name + " \\{([^}]+)\\}").exec(source), name)[1]
  const fields = splitFields(body).map(field => {
    const [, attrs, key, type] = need(/^((?:#\[serde\([^\]]+\)\]\s*)*)(?:pub )?(\w+):\s*(.+)$/.exec(field), field)
    const omit = attrs.includes('skip_serializing_if = "Option::is_none"')
    need(!attrs || omit || attrs.includes("deserialize_nullable_menu_keymap_chord"), attrs)
    return { key, omit, type: omit ? wireType(type).replace(/ \| null$/, "") : wireType(type) }
  })
  return fields
}
function structType(source, name) {
  const fields = structFields(source, name).map(({ key, omit, type }) => key + (omit ? "?" : "") + ": " + type)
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
// A native save can wait indefinitely for the person choosing a file. The
// window owns that choice. A missing flag must never be treated as "saved".
function diagnosticSaveContract(read, commands, bridge) {
  const source = stripRustComments(read("desktop/src-tauri/src/commands/diagnostic_export.rs"))
  const file = stripRustComments(read("desktop/src-tauri/src/commands/diagnostic_export_file.rs"))
  need(commands.get("diagnostic_export_save")?.result === "DiagnosticSaveResult", "Diagnostic save result")
  need(/saveDiagnosticPack:\s*\(zip,\s*title\)\s*=>\s*invokeRaw\('diagnostic_export_save',\s*\{\s*zip,\s*title\s*\}\)/u.test(bridge), "Diagnostic save adapter")
  need(/title\.len\(\)\s*>\s*MAX_TITLE_BYTES/u.test(source) && /bytes\.len\(\)\s*>=\s*MIN_ZIP_BYTES/u.test(source)
    && /bytes\.len\(\)\s*<=\s*MAX_ZIP_BYTES/u.test(source) && /bytes\.len\(\)\s*<\s*MIN_ZIP_BYTES/u.test(file)
    && /bytes\.len\(\)\s*>\s*MAX_ZIP_BYTES/u.test(file), "Diagnostic save limits")
  const limits = {
    titleBytes: readRustConstant(source, "MAX_TITLE_BYTES").value,
    minZipBytes: readRustConstant(file, "MIN_ZIP_BYTES").value,
    maxZipBytes: readRustConstant(file, "MAX_ZIP_BYTES").value,
  }
  need(Object.values(limits).every(value => Number.isSafeInteger(value) && value > 0) &&
    limits.maxZipBytes >= limits.minZipBytes, "Diagnostic save bounds")
  const body = need(/enum DiagnosticSaveError\s*\{([^}]+)\}/u.exec(source), "Diagnostic error enum")[1]
  const member = /#\[serde\(rename = "([a-z][a-z_0-9]+)"\)\]\s*(\w+)\s*,/gu
  const entries = [...body.matchAll(member)].map(([, code, key]) => [key, code])
  const codes = Object.fromEntries(entries)
  need(entries.length && !body.replace(member, "").trim() && entries.length === Object.keys(codes).length &&
    entries.length === new Set(Object.values(codes)).size, "Diagnostic save refusal codes")
  return [
    "export const diagnosticSaveLimits = " + JSON.stringify(limits) + " as const",
    "export const diagnosticSaveCodes = " + JSON.stringify(codes) + " as const",
    "type DiagnosticSaveError = typeof diagnosticSaveCodes[keyof typeof diagnosticSaveCodes]",
    "type DiagnosticSaveResult = " + shellReply(read, "DiagnosticDialog"),
    "",
    "export function readDiagnosticSaveResult(value: unknown): DesktopHostResult<\"diagnostic_export_save\"> | null {",
    '  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "ok") || !("ok" in value)) return null',
    '  if (value.ok === true && !("error" in value) && Object.hasOwn(value, "cancelled") && "cancelled" in value && typeof value.cancelled === "boolean") {',
    "    return { ok: true, cancelled: value.cancelled }",
    "  }",
    '  if (value.ok === false && !("cancelled" in value) && Object.hasOwn(value, "error") && "error" in value) {',
    "    for (const error of Object.values(diagnosticSaveCodes)) if (value.error === error) return { ok: false, error }",
    "  }",
    "  return null",
    "}",
  ]
}

// The page may leave the voice and the rate out, or send null for the host's own choice.
function speakRequest(read) {
  const source = stripRustComments(read("desktop/src-tauri/src/commands/voice_synthesis.rs"))
  const fields = [...need(/pub struct SpeakRequest \{([^}]+)\}/u.exec(source), "Speak request")[1].matchAll(/pub (\w+): ([\w<>]+),/gu)]
  const body = need(/fn validate_speak_request\([^]*?\n\}/u.exec(source), "Speak request reader")[0]
  const [, required, optional] = need(/exact_object\(request, &(\[[^\]]*\]), &(\[[^\]]*\]), REQUEST_INVALID\)/u.exec(body), "Speak request keys")
  const optionalKeys = JSON.parse(optional)
  const types = { String: ["string", ".and_then(Value::as_str)"], "Option<String>": ["string", "Some(Value::String("], f64: ["number", ".as_f64()"] }
  const members = fields.map(([, name, rust]) => {
    const key = name.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase())
    const [type, reader] = need(types[rust], "Speak request type " + rust)
    const from = body.slice(body.indexOf('.get("' + key + '")'))
    need(body.includes('.get("' + key + '")') && from.slice(0, from.indexOf(";")).includes(reader), "Speak request field " + key)
    if (!optionalKeys.includes(key)) return [key, "readonly " + key + ": " + type]
    return [key, "readonly " + key + "?: " + type + (/^\S+ \{\s+None \| Some\(Value::Null\) =>/u.test(from) ? " | null" : "")]
  })
  need(members.map(([key]) => key).join() === [...JSON.parse(required), ...optionalKeys].join(), "Speak request members")
  return "export type VoiceSpeakRequest = { " + members.map(([, text]) => text).join("; ") + " }"
}

// The three titlebar actions are direct Tauri calls, not DesktopHost shims.
// Preserve the native command name, its own refusal set and its success flag.
function captionContract(read, commands, bridge) {
  const source = stripRustComments(read("desktop/src-tauri/src/window/controls.rs"))
  const names = readRustConstant(source, "WINDOW_CONTROL_COMMANDS").value
  const host = stripRustComments(read("desktop/src-tauri/src/host_bridge.rs"))
  const skeleton = stripRustComments(read("desktop/src-tauri/src/window/skeleton_controls.rs"))
  const gate = need(/pub\(super\) fn authorize_window_caption[^]*?\n\}/u.exec(skeleton), "Caption refusal gate")[0]
  const studio = need(/pub\(crate\) fn authorize_studio_caller[^]*?\n\}/u.exec(host), "Caption refusal bridge")[0]
  need(host.includes("pub(crate) const UNAUTHORIZED: &str") &&
    gate.includes("window.url().map_err(|_| crate::host_bridge::UNAUTHORIZED)?") &&
    gate.includes("window.try_state::<crate::commands::ShellState>().ok_or(crate::host_bridge::UNAUTHORIZED)?") &&
    gate.includes("crate::host_bridge::authorize_studio_caller(window, &state)") &&
    studio.match(/\.map_err\(\|_\| UNAUTHORIZED\)/gu)?.length === 2, "Caption refusal source")
  const refused = readRustConstant(host, "UNAUTHORIZED").value
  const { routes: replies, shapes } = JSON.parse(read(shellRepliesFile))
  const handlers = {}, signatures = new Map()
  for (const command of names) {
    const signature = commands.get(command)
    need(signature?.result === "unknown" && signature.params.length === 0, "Caption result " + command)
    const method = command.replace(/^window_/u, "").replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase())
    need(bridge.includes(method + ": () => invokeRaw('" + command + "')"), "Caption adapter " + command)
    const body = need(new RegExp("pub fn " + command + "\\([^]*?\\n\\}", "u").exec(source), "Caption body " + command)[0]
    const routes = new Set([...body.matchAll(/(Caption\w+)::send\(/gu)].map(match => match[1]))
    const [route] = routes
    const errors = [...body.matchAll(/Refused::new\("(\w+)"\)/gu)].map(match => match[1])
    need(routes.size === 1 && errors.length && body.includes("Refused::new(error)") && body.includes("authorize_window_caption(&window)"),
      "Caption refusals " + command)
    const result = shellReply(read, route, "typeof captionActions." + method + ".errors[number]")
    handlers[method] = { command, errors: [refused, ...errors], maximized: replies[route].some(name => shapes[name].required.includes("maximized")) }
    signatures.set(command, { raw: true, result })
  }
  need(Object.keys(handlers).length === names.length, "Duplicate caption handler")
  return { signatures, lines: [
    "const captionActions = " + JSON.stringify(handlers, null, 2) + " as const",
    "type CaptionMethod = keyof typeof captionActions",
    "export async function invokeCaptionAction<K extends CaptionMethod>(method: K, bridge: Record<K, () => Promise<unknown>>):",
    '  Promise<DesktopHostResult<typeof captionActions[CaptionMethod]["command"]> | null> {',
    "  const policy = captionActions[method]",
    "  const value = await bridge[method]()",
    '  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "ok") || !("ok" in value)) return null',
    '  if (value.ok === false && !("maximized" in value) && Object.hasOwn(value, "error") && "error" in value) {',
    "    for (const error of policy.errors) if (value.error === error) return { ok: false, error }",
    "  }",
    '  if (value.ok !== true || "error" in value) return null',
    '  if (!policy.maximized) return "maximized" in value ? null : { ok: true }',
    '  return Object.hasOwn(value, "maximized") && "maximized" in value && typeof value.maximized === "boolean"',
    "    ? { ok: true, maximized: value.maximized } : null",
    "}",
  ] }
}


function bootContract(commands, bridge) {
  const command = "boot_report_milestone"
  const signature = need(commands.get(command), "Missing Rust signature " + command)
  need(signature.result === "BootMilestoneReportResult" && signature.params.length === 2 &&
    signature.params[0].join(":") === "event:string" && signature.params[1].join(":") === "extra:unknown | null",
    "Boot milestone arguments")
  need(bridge.includes("reportMilestone: (event, extra) => invokeRaw('boot_report_milestone', { event, extra })"),
    "Missing Studio call " + command)
  const type = 'import("../../../desktop/codevalancheDesktopHostContract.ts").CodevalancheDesktopBootMilestone'
  return {
    args: "{ event: " + type + "Name; extra: " + type + "Detail | null }",
    lines: [
      'import type { DesktopBootReport as BootMilestoneReportResult } from "../../../desktop/codevalancheDesktopAppearanceContract.ts"',
      'export { readDesktopBootReceipt } from "../../../desktop/codevalancheDesktopAppearanceContract.ts"',
    ],
  }
}

export function generateDesktopHost(read = readSource) {
  const { commands, paths } = rustCommands(read)
  const permission = read("desktop/src-tauri/permissions/desktop-host.toml")
  const allowed = [...need(/commands\.allow\s*=\s*\[([^\]]+)\]/.exec(permission), "permission")[1].matchAll(/"(\w+)"/g)].map(m => m[1])
  const bridge = read("desktop/src-tauri/src/desktop-host-bridge.js")
  const { methods, methodNames } = JSON.parse(read("desktop/src-tauri/tests/bridge-execution.expected.json"))
  const byCommand = new Map()
  for (const [path, { command }] of Object.entries(methods)) unique(byCommand, command, path)
  const sections = [
    captionContract(read, commands, bridge),
    desktopKeymapContract(read, bridge, commands, structFields),
    hostLoadContract(read, bridge), desktopPlatformContract(read, bridge),
    desktopPowerContract(read, bridge), desktopPowerActivityContract(read, bridge),
    desktopPtyContract(read, bridge), desktopPtyStreamContract(read, bridge),
    desktopPtyLifecycleContract(read, bridge),
    desktopRemotePcContract(read, bridge), desktopWindowContract(read, bridge, commands),
    desktopCutoutContract(read, bridge),
    desktopSidecarContract(read, bridge),
    desktopRestartContract(read, bridge, commands),
    desktopSafeResetContract(read, bridge),
    desktopWorkspaceContract(read, bridge),
  ]
  const signatures = new Map()
  for (const section of sections) {
    for (const [command, signature] of section.signatures) unique(signatures, command, signature)
  }
  signatures.set("open_external", { raw: true, request: "string", result: shellReply(read, "External", "string") })
  const shared = read("desktop/src-tauri/src/contract.rs") + "\n" + read("desktop/src-tauri/src/commands/mod.rs")
  const boot = bootContract(commands, bridge)
  const requests = { attachment_selection_pick: "AttachmentPickRequest", voice_synthesis_speak: "VoiceSpeakRequest" }
  const entries = new Map(), channels = desktopShellChannels(read, bridge)
  for (const command of allowed.sort()) {
    if (/^(account_auth_|updates_|computer_use_)/.test(command)) continue
    const channel = channels.get(command)
    if (channel) {
      unique(entries, command, channel)
      continue
    }
    if (command === "real_browser_control") {
      unique(entries, command, desktopRealBrowserEntry(read, bridge, methods))
      continue
    }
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
    const native = signatures.get(command)
    if (native) {
      const expected = native.raw ? "invokeRaw" : native.request === "null" ? "noArgs" : "call"
      need(result === "unknown" && adapter === expected, "DesktopHost binding " + command)
    }
    const fields = params.map(([key, raw]) => {
      const type = native?.request ?? (adapter === "noArgs" ? "null" : adapter === "call" ? requests[command] ?? declaredType(read, entry, "requestSchema") : raw)
      return key + (native?.optional === key ? "?" : "") + ": " + type
    })
    const args = command === "boot_report_milestone" ? boot.args : fields.length ? "{ " + fields.join("; ") + " }" : "undefined"
    const answer = command === "pick_github_import_folder" ? 'SelectionReply<"pick_github_import_folder">'
      : native?.result ?? (result === "unknown" ? declaredType(read, entry, "responseSchema") : result)
    unique(entries, command, "  " + command + ": { args: " + args + "; result: " + answer + " }")
  }
  for (const command of [...signatures.keys(), ...channels.keys()]) need(entries.has(command), "DesktopHost missing " + command)
  need(entries.size > 0, "Empty DesktopHost contract")
  return [
    "// Generated by scripts/contracts/generate-desktop-host.mjs.",
    'import { selectionReplies, type SelectionReply } from "./selection.ts"',
    'import { readExactSerializableRecordOrNull } from "../../../core/readExactSerializableRecord.ts"',
    'import {',
    '  isCodevalancheDesktopHostPtyOwner as isPtyOwner, type CodevalancheDesktopHostPtyOwner as PtyOwner,',
    '  isCodevalancheDesktopHostPtySpawnPlan as isPtySpawnPlan,',
    '  isCodevalancheDesktopHostPtyPlanRequest as isPtyPlanRequest, isCodevalancheDesktopHostPtyStartRequest as isPtyStartRequest,',
    '} from "../../../desktop/host-contract/codevalancheDesktopHostPtySchemas.ts"',
    'import { readExactSerializableArray } from "../../../core/readExactSerializableArray.ts"', "",
    ...["MenuKeymapChord", "MenuKeymapCondition", "MenuKeymapBinding", "MenuGetResult"].map(name => structType(shared, name)),
    ...boot.lines,
    ...sections.flatMap(section => ["", ...section.lines]),
    "", ...desktopSubscriptionLines(read),
    "", ...desktopWorkspaceActionContract(read, bridge),
    "", ...desktopAttachmentContract(read, bridge),
    "", speakRequest(read),
    "", ...diagnosticSaveContract(read, commands, bridge),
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
