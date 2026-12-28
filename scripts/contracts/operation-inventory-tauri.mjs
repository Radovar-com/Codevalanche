import { at, need, shell } from "./operation-inventory-http.mjs"

import { projectWindowEvents, windowEventsOutput } from "./generate-window-events.mjs"
import { projectSubscriptions, subscriptionFiles } from "./desktop-host-subscriptions.mjs"

const build = "desktop/src-tauri/build.rs", lib = shell + "lib.rs"
const bridge = shell + "host_bridge.rs", js = shell + "desktop-host-bridge.js"
const studio = "desktop/src-tauri/permissions/desktop-host.toml"
const playlist = "desktop/src-tauri/permissions/playlist-test.toml"
const hostTypes = "lib/desktop/codevalancheDesktopHostContract.ts"
const types = "lib/generated/contracts/desktop-host/index.ts"
const hostLoad = shell + "host_load.rs", menu = shell + "menu/mod.rs"
const quickAsk = "lib/desktop/codevalancheDesktopQuickAsk.ts"
const components = "app/studio/_components/"
const windowEvents = [
  ["desktop_integration/quick_ask.rs", "SHOWN_EVENT", quickAsk, "CODEVALANCHE_QUICK_ASK_SHOWN_EVENT", "app/studio/quick-ask/page.tsx"],
  ["desktop_integration/studio_inbox.rs", "INBOX_EVENT", quickAsk, "CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT", components + "useCodevalancheDesktopShellInbox.ts"],
  ["window/close_gate.rs", "CLOSE_REQUESTED_EVENT", components + "codevalancheStudioQuitGateModel.ts", "CODEVALANCHE_DESKTOP_CLOSE_REQUESTED_EVENT", components + "CodevalancheStudioQuitGate.tsx"],
]
export const tauriFiles = [...subscriptionFiles, ...windowEvents.flatMap(([file, , model, , view]) => [shell + file, model, view]), build, lib, bridge, js, studio, playlist, types, hostTypes, hostLoad, menu]
const strings = source => [...source.matchAll(/"(\w+)"/g)].map(m => m[1])
tauriFiles.push(windowEventsOutput, shell + "proxy/terminal.rs", components + "CodevalancheQuickAskSurface.tsx")
function unique(names, source) {
  need(names.length && new Set(names).size === names.length, "Empty or repeated identifiers in " + source)
  return names
}
export function sameSet(left, right, source) {
  unique(left, source)
  unique(right, source)
  const missing = left.filter(id => !right.includes(id)), extra = right.filter(id => !left.includes(id))
  need(!missing.length && !extra.length, source + " missing [" + missing + "], extra [" + extra + "]")
}
export function tauriRegistry(read) {
  const commands = strings(need(/\.commands\(&\[([\s\S]*?)\]\)/.exec(read(build)), "AppManifest commands")[1])
  const handlers = need(/tauri::generate_handler!\[([\s\S]*?)\]/.exec(read(lib)), "Tauri handlers")[1]
  const wired = [...handlers.replace(/\/\/[^\n]*/g, "").matchAll(/(?:\w+::)+(\w+)\s*(?:,|$)/g)].map(m => m[1])
  const permission = file => strings(need(/commands\.allow\s*=\s*\[([^\]]*)\]/.exec(read(file)), file)[1].replace(/#[^\n]*/g, ""))
  const publicNames = permission(studio), privateNames = permission(playlist)
  sameSet(commands, wired, "Tauri registration")
  sameSet(commands, publicNames.concat(privateNames), "Tauri permissions")
  const generated = new Map()
  const rows = need(/export interface DesktopHostCommands \{([\s\S]*?)\n\}/.exec(read(types)), types)[1]
  for (const match of rows.matchAll(/^  (\w+): \{ args: (.+); result: (.+) \}$/gm)) {
    const [, name, request, result] = match
    need(!generated.has(name) && publicNames.includes(name), "Duplicate or non-Studio signature " + name)
    const category = type => /\b(?:any|unknown)\b/.test(type) ? "unknown" : type.includes("import(") ? "imported-type" : "generated-signature"
    generated.set(name, { request: category(request), response: category(result), opaqueRequestEnvelope: request === "{ request: unknown }" })
  }
  need(generated.size && generated.size === rows.trim().split("\n").length, "Unparsed Tauri signatures")
  const methods = new Map([...read(bridge).matchAll(/\b(\w+) => \("([\w.]+)", HostGroup::\w+\)/g)].map(m => [m[1], m[2]]))
  for (const name of methods.keys()) need(commands.includes(name), "Unregistered host bridge command " + name)
  const data = commands.map(name => ({
    id: "tauri:" + name, transport: "tauri", methodName: methods.get(name) ?? null,
    private: privateNames.includes(name), explicitUi: publicNames.includes(name),
    native: [{ file: build, line: at(read(build), read(build).indexOf('"' + name + '"')) }],
    signature: generated.get(name) ?? null,
  }))
  const table = need(/pub const SUBSCRIPTION_CHANNELS:[^=]+=\s*&\[([\s\S]*?)\];/.exec(read(bridge)), "Subscriptions")[1]
  const constant = (file, name) => need(new RegExp("const " + name + ': &str = "([^"]+)"').exec(read(file)), name)[1]
  const events = table.replace("crate::host_load::HOST_LOAD_EVENT", JSON.stringify(constant(hostLoad, "HOST_LOAD_EVENT")))
    .replace("crate::menu::MENU_ACTION_EVENT", JSON.stringify(constant(menu, "MENU_ACTION_EVENT")))
  const ui = read(js).replace("__MENU_ACTION_EVENT__", constant(menu, "MENU_ACTION_EVENT"))
  need(read(lib).includes('.replace("__MENU_ACTION_EVENT__", MENU_ACTION_EVENT)'), "Review menu bridge binding")
  const subscriptions = [...events.matchAll(/\(\s*"([^"]+)",\s*"([^"]+)",?\s*\)/g)]
  need(subscriptions.length === (events.match(/\(/g) || []).length, "Unparsed subscription")
  sameSet(subscriptions.map(m => m[2]), [...ui.matchAll(/\bsubscribe\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]), "Studio subscriptions")
  sameSet(subscriptions.map(m => m[1]), [...read(hostTypes).matchAll(/\["([\w.]+)", "subscription", "event_subscription"\]/g)].map(m => m[1]), "Tauri event methods")
  const projections = projectSubscriptions(read, read(types))
  for (const [, methodName, name] of subscriptions) {
    need(![...methods.values()].includes(methodName), "Subscription also exposed as command " + methodName)
    const projection = projections.get(methodName)
    const row = { id: "event:" + name, transport: "subscription", methodName, explicitUi: true,
      native: [{ file: bridge, line: at(read(bridge), read(bridge).indexOf('"' + methodName + '"', read(bridge).indexOf("pub const SUBSCRIPTION_CHANNELS:"))) }],
      witnesses: [{ file: js, line: at(ui, ui.indexOf(name)), marker: name }],
    }
    if (projection) {
      const { frame, producer, emit, client, call, channel } = projection
      const publish = read(producer).indexOf(emit), listen = read(client).indexOf(call)
      need(name === channel && publish >= 0 && listen >= 0, "Subscription evidence " + methodName)
      row.signature = { kind: "generated-subscription", channel, request: "none", response: "generated-signature", frame }
      row.native.push({ file: producer, line: at(read(producer), publish) })
      row.witnesses.push({ file: client, line: at(read(client), listen), marker: call })
    }
    data.push(row)
  }
  // Three Studio notifications are delivered as DOM events rather than
  // subscriptions. Verify each event name against its publisher and listener.
  const projected = projectWindowEvents(read, windowEvents)
  for (const [module, symbol, model, alias, view] of windowEvents) {
    const signature = projected?.get(symbol) ?? null
    const file = shell + module
    const name = constant(file, symbol)
    const source = read(file), client = read(view)
    const emit = source.indexOf("Event('{" + symbol + "}')")
    const listen = client.indexOf("addEventListener(" + alias + ",")
    need(emit >= 0 && listen >= 0 && (signature ? signature.name === name : read(model).includes("const " + alias + ' = "' + name + '"')), "Unpaired DOM event " + name)
    data.push({ id: "dom:" + name, transport: "window-event", explicitUi: true, signature,
      native: [{ file, line: at(source, emit) }], witnesses: [{ file: view, line: at(client, listen), marker: alias }] })
  }
  return data
}
