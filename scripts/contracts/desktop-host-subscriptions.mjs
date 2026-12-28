// Subscribe only to frames whose producer, transport, reader and Studio consumer agree.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"
import { desktopPtyStreamContract } from "./desktop-host-replay.mjs"
import { desktopPtyContract } from "./desktop-host-pty.mjs"
import { desktopPowerContract, desktopPowerEvents } from "./desktop-host-power.mjs"
import { shellRepliesFile } from "./desktop-host-shell-replies.mjs"
import { hostLoadContract } from "./desktop-host-load.mjs"

const shell = "desktop/src-tauri/src/", sampling = "desktop/native/rust/codevalanche-host-load/src/"
const ui = "app/studio/_components/"
const menu = shell + "menu/mod.rs", load = shell + "host_load.rs", command = shell + "commands/host_load.rs"
const sampler = sampling + "sampler.rs"
const menuClient = ui + "codevalancheStudioDesktopMenuSubscription.ts", loadClient = "lib/desktop/codevalancheHostLoad.ts"
const shellClient = ui + "CodevalancheStudioShell.tsx", loadSource = ui + "codevalancheHostLoadSource.ts"
const panes = ui + "codevalancheStudioPaneMenuActions.ts"
const powerClient = "lib/desktop/codevalancheDesktopPowerClient.ts", powerHook = ui + "useCodevalancheDesktopSleepInterruption.ts"
const powerHost = shell + "commands/authorities/power.rs"
const ptyHost = shell + "commands/authorities/pty/host_session.rs", ptyClient = "lib/desktop/codevalancheDesktopPtyClient.ts"
const ptyHook = ui + "useCodevalancheStudioPtySessions.ts"
export const subscriptionFiles = [ptyHost, ptyClient, ptyHook, "desktop/src-tauri/pty-wire.json", "lib/desktop/host-contract/codevalancheDesktopHostPtySchemas.ts",
  ...["pty", "authorities/pty", "authorities/pty_plan", "authorities/pty_replay", "authorities/pty/session_controls"]
    .map(name => shell + "commands/" + name + ".rs"),
  powerClient, powerHook, powerHost, "desktop/native/rust/codevalanche-windows-power/src/lib.rs",
  ...["power", "validation", "power_wire_constants.generated", "authorities/power_wire_constants.generated",
    "authorities/mod", "authorities/power_events"].map(name => shell + "commands/" + name + ".rs"),
  command, shellRepliesFile, sampler, ...["model", "attribution", "snapshot"].map(x => sampling + x + ".rs"),
  menuClient, loadClient, shellClient, loadSource, panes]

function need(value, message) {
  if (!value) throw new Error("Desktop subscription: " + message)
  return value
}
const compact = source => source.replace(/\s+/gu, " ")
function route(read) {
  const rust = file => compact(stripRustComments(read(file)))
  const bridge = rust(shell + "host_bridge.rs")
  const table = need(bridge.split("pub const SUBSCRIPTION_CHANNELS:")[1]?.split("];")[0], "registry")
  const studio = rust(shell + "lib.rs")
  const js = compact(read(shell + "desktop-host-bridge.js"))
  need(js.includes(".listen(channel, (event) => { const value = adapt ? adapt(event.payload) : event.payload if (value !== undefined) callback(value)"), "payload")
  function binding(symbol, file, method) {
    const channel = readRustConstant(read(file), symbol).value
    need(table.includes('("' + method + '", crate::' + (file === menu ? "menu" : "host_load") + "::" + symbol + ")"), method)
    return channel
  }
  const actionChannel = binding("MENU_ACTION_EVENT", menu, "onMenuAction")
  const sampleChannel = binding("HOST_LOAD_EVENT", load, "hostLoad.onSnapshot")
  const template = rust(menu)
  const items = need(template.split("pub fn application_menu_template(")[1]?.split(" sections }")[0], "menu")
  const actions = JSON.parse(read(shellRepliesFile)).events[actionChannel].enum
  need(actions.length && actions.length === items.split("MenuAction::Renderer").length - 1 &&
    new Set(actions).size === actions.length, "menu literals")
  need(template.includes("pub enum MenuAction { Renderer(DesktopRendererAction),") &&
    template.includes("pub enum MenuActionRoute { Renderer(DesktopRendererAction),") &&
    template.includes("for section in application_menu_template(std::env::consts::OS) { for item in section.items { if item.id != id { continue; } return match item.action { MenuAction::Renderer(action) => Self::Renderer(action),") &&
    studio.includes(".on_menu_event(|app, event| { menu::dispatch(app, MenuActionRoute::from_menu_id(event.id().as_ref())); })") &&
    template.includes("MenuActionRoute::Renderer(action) => { let _ = app.emit_to( tauri::EventTarget::webview_window(MAIN_STUDIO_LABEL), MENU_ACTION_EVENT, action, ); }") &&
    studio.includes('.replace("__MENU_ACTION_EVENT__", MENU_ACTION_EVENT)') &&
    js.includes("onMenuAction: (callback) => subscribe('__MENU_ACTION_EVENT__', callback, (payload) => typeof payload === 'string' ? payload : undefined, )"), "menu dispatch")
  const source = rust(sampler)
  const version = readRustConstant(read(sampling + "snapshot.rs"), "HOST_LOAD_SNAPSHOT_VERSION").value
  need(source.includes("pub type Listener = Arc<dyn Fn(&HostLoadSnapshot) + Send + Sync>") &&
    source.includes("pub fn listen(&self, listener: Listener)") && source.includes("state.listeners.push((id, listener))") &&
    source.includes("let snapshot = model.ingest(now_ms(), raw, &roots);") && source.includes("|| listener(snapshot)") &&
    rust(command).includes('crate::host_load::install_studio_emitter(window.app_handle()); Ok(answer("watch", &request))') &&
    rust(load).includes("let app = app.clone(); service().listen(Arc::new(move |snapshot: &HostLoadSnapshot| { let _ = app.emit_to( tauri::EventTarget::webview_window(crate::MAIN_STUDIO_LABEL), HOST_LOAD_EVENT, snapshot, ); }))") &&
    js.includes("onSnapshot: (callback) => subscribe('" + sampleChannel + "', callback, (payload) => payload && typeof payload === 'object' && payload.v === " + version + " ? payload : undefined, )"), "sample dispatch")
  return { actions, actionChannel, sampleChannel }
}

function ptyRoute(read) {
  const rust = file => compact(stripRustComments(read(file)))
  const frames = rust(ptyHost), shim = rust(shell + "host_bridge.rs"), studio = rust(shell + "lib.rs")
  const channel = need(/\("pty\.subscribe", "([^"]+)"\)/u.exec(shim), "PTY subscription")[1]
  const section = compact(read(shell + "desktop-host-bridge.js")).split(" pty: { ")[1]?.split(" }, //")[0]
  need(studio.includes('let pty_channel = host_bridge::subscription_channel("pty.subscribe")') &&
    studio.includes("frame_sink: host_bridge::subscription_emitter(app.clone(), pty_channel),") &&
    rust(shell + "commands/authorities/mod.rs").includes("frame_sink: config.frame_sink.clone(),") &&
    section?.includes("subscribe: (callback) => subscribe('" + channel + "', callback)"), "PTY channel")
  need(frames.includes("let sink = self.config.frame_sink.clone();") &&
    frames.includes("Self::handle_host_frame( &session_id, &runtime, &transcripts, &sink, frame, )") &&
    frames.includes("Self::publish_redacted(session_id, &mut runtime, transcripts, redacted) }; if let Some(frame) = frame { sink(frame); }") &&
    frames.includes("let placed = runtime.replay.append(&redacted.text);") &&
    frames.includes("let tail_frame = Self::publish_redacted(session_id, &mut runtime, transcripts, tail);") &&
    frames.includes("Some(Settlement { tail_frame, exit_frame, })") &&
    frames.includes("if let Some(frame) = settlement.tail_frame { sink(frame); } sink(settlement.exit_frame);"), "PTY data and exit")
  return channel
}

export function desktopSubscriptionLines(read) {
  return render(route(read), desktopPowerEvents(read), ptyRoute(read))
}

function render({ actions, actionChannel, sampleChannel }, power, pty) {
  return [
    "export const desktopRendererActions = Object.freeze(" + JSON.stringify(actions) + " as const)",
    "export type DesktopRendererAction = typeof desktopRendererActions[number]",
    "export type DesktopSubscriptionFrames = {",
    '  onMenuAction: { channel: ' + JSON.stringify(actionChannel) + '; frame: DesktopRendererAction }',
    '  "hostLoad.onSnapshot": { channel: ' + JSON.stringify(sampleChannel) + '; frame: HostLoadSnapshot }',
    ...(power ? ['  "power.onEvent": { channel: ' + JSON.stringify(power.channel) + '; frame: DesktopPowerEvent }'] : []),
    ...(pty ? ['  "pty.subscribe": { channel: ' + JSON.stringify(pty) + '; frame: DesktopPtyEvent }'] : []),
    "}",
    ...adapter,
    ...(power ? ["", ...power.lines] : []),
  ]
}

const adapter = `
export type DesktopMenuBridge = {
  onMenuAction?: (callback: (action: string) => void) => () => void
}
export type DesktopLoadEvents = {
  readonly onSnapshot: (callback: (value: unknown) => void) => () => void
}

export function subscribeDesktopMenu(bridge: DesktopMenuBridge | null | undefined,
  callback: (action: DesktopSubscriptionFrames["onMenuAction"]["frame"]) => void) {
  if (typeof bridge?.onMenuAction !== "function") return undefined
  let active = true
  const stop = bridge.onMenuAction(value => {
    if (!active || typeof value !== "string") return
    const action = desktopRendererActions.find(name => name === value)
    if (action) callback(action)
  })
  return () => { if (active) { active = false; stop() } }
}

export function subscribeDesktopLoad(bridge: DesktopLoadEvents,
  callback: (snapshot: DesktopSubscriptionFrames["hostLoad.onSnapshot"]["frame"]) => void) {
  let active = true
  const stop = bridge.onSnapshot(value => {
    if (!active) return
    const sample = parseHostLoadSnapshot(value)
    if (sample) callback(sample)
  })
  return () => { if (active) { active = false; stop() } }
}`.split("\n")

export function projectSubscriptions(read, generated) {
  // Archived inventories predate these adapters. Missing output earns no credit.
  if (!generated.includes("export type DesktopSubscriptionFrames = {")) return new Map()
  const bridge = read(shell + "desktop-host-bridge.js")
  const native = route(read)
  const power = generated.includes("export type DesktopPowerEvent =") ? desktopPowerEvents(read) : null
  const pty = generated.includes('  "pty.subscribe": { channel: ') ? ptyRoute(read) : null
  const expected = render(native, power, pty).join("\n")
  need(generated.includes(expected) && generated.includes(hostLoadContract(read, bridge).lines.join("\n")), "stale generated frames")
  const body = compact(read(shellClient))
  const dispatcher = body.split("function handleCodevalancheDesktopMenuAction(")[1]?.split("function ")[0]
  const panel = compact(read(panes).split("const PANE_ACTIONS:")[1]?.split("\n}")[0] ?? "")
  need(dispatcher?.includes("runCodevalancheStudioPaneMenuAction(action,") &&
    body.includes("desktopMenuActionRef.current = handleCodevalancheDesktopMenuAction") &&
    body.includes("return subscribeCodevalancheStudioDesktopMenuActions({ bridge: desktopBridge, handlerRef: desktopMenuActionRef, })") &&
    compact(read(menuClient)).includes("return subscribeDesktopMenu(input.bridge, action => input.handlerRef.current(action))"), "menu consumer")
  for (const action of native.actions) {
    need(dispatcher.includes('case "' + action + '":') || panel?.includes('"' + action + '": {'), "no Studio handler for " + action)
  }
  need(compact(read(loadClient)).includes("const unsubscribe = subscribeDesktopLoad(bridge, snapshot => { if (stopped) return received = true listener(snapshot) })") &&
    compact(read(loadSource)).includes("stop = watchCodevalancheHostLoad(bridge, snapshot => {"), "sample consumer")
  if (power) {
    const hook = compact(read(powerHook).replace(/\/\/[^\n]*/gu, ""))
    need(generated.includes(desktopPowerContract(read, bridge).lines.join("\n")) && generated.includes(power.lines.join("\n")), "stale power event")
    need(compact(read(powerClient)).includes('return subscribeDesktopPower(power, event => { if (event.type === "sleepInterruption") callback(event) })') &&
      hook.includes('return subscribeCodevalancheDesktopPowerEvents((frame) => { if (frame?.type !== "sleepInterruption") return') &&
      hook.includes("if (frame.executedWhileSuspended !== false) return setInterruption(frame)"), "power consumer")
  }
  const channels = new Map([["onMenuAction", native.actionChannel], ["hostLoad.onSnapshot", native.sampleChannel]])
  if (power) channels.set("power.onEvent", power.channel)
  if (pty) {
    const hook = compact(read(ptyHook))
    need(generated.includes(desktopPtyContract(read, bridge).lines.join("\n")) &&
      generated.includes(desktopPtyStreamContract(read, bridge).lines.join("\n")), "stale PTY projection")
    need(compact(read(ptyClient)).includes("...createDesktopPtyStream(pty),") &&
      hook.includes("bridgeRef.current = resolveCodevalancheDesktopPtyBridge()") &&
      hook.includes('return bridge.subscribe((event: CodevalancheDesktopPtyEvent) => { if (event.type === "data") { const routed = routeCodevalancheDesktopPtyFrame(visibleTabsRef.current, event)') &&
      hook.includes('if (event.type === "exit") { observedExitsRef.current.set(event.sessionId, event) releaseSessionResources(event.sessionId, event.closedByUser)'), "PTY consumer")
    channels.set("pty.subscribe", pty)
  }
  return new Map([...channels].map(([method, channel]) => [method, { ...plans.get(method), channel }]))
}

const plans = new Map([
  ["pty.subscribe", { frame: "DesktopPtyEvent", producer: ptyHost, emit: "sink(settlement.exit_frame);", client: ptyClient, call: "...createDesktopPtyStream(pty)," }],
  ["power.onEvent", { frame: "DesktopPowerEvent", producer: powerHost, emit: "sink(frame.clone());", client: powerClient, call: "subscribeDesktopPower(power," }],
  ["onMenuAction", { frame: "DesktopRendererAction", producer: menu, emit: "MenuActionRoute::Renderer(action) =>", client: menuClient, call: "subscribeDesktopMenu(input.bridge," }],
  ["hostLoad.onSnapshot", { frame: "HostLoadSnapshot", producer: load, emit: "move |snapshot: &HostLoadSnapshot|", client: loadClient, call: "subscribeDesktopLoad(bridge," }],
])

export function hasSubscriptionEvidence(row) {
  const plan = plans.get(row.methodName), contract = row.signature
  if (!plan || !contract || contract.kind !== "generated-subscription" || row.id !== "event:" + contract.channel ||
    contract.request !== "none" || contract.response !== "generated-signature" || contract.frame !== plan.frame) return false
  return row.native?.some(source => source.file === plan.producer && source.line > 0) &&
    row.witnesses?.some(site => site.file === plan.client && site.marker === plan.call && site.line > 0) &&
    row.witnesses?.some(site => site.file === shell + "desktop-host-bridge.js" && site.marker === contract.channel && site.line > 0)
}
