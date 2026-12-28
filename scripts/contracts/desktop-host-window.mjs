// Direct commands use named arguments. Close acknowledgements and menu
// acknowledgements have the same envelope but separate refusal vocabularies.
import { shellReply } from "./desktop-host-shell-replies.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop window: " + name)
  return condition
}
const constant = (source, name) => readRustConstant(source, name).value

function closeSignals(source) {
  const members = need(/pub enum CloseGateSignal \{([^}]+)\}/u.exec(source), "signals")[1].split(",").map(key => key.trim()).filter(Boolean)
  const parse = new Map([...source.matchAll(/"([a-z-]+)" => Some\(Self::(\w+)\),/gu)].map(([, word, member]) => [member, word]))
  const output = new Map([...source.matchAll(/Self::(\w+) => "([a-z-]+)",/gu)].map(([, member, word]) => [member, word]))
  need(parse.size && members.length === parse.size && members.length === output.size &&
    new Set(parse.values()).size === members.length &&
    members.every(key => parse.has(key) && parse.get(key) === output.get(key)), "signal spelling")
  return members.map(key => parse.get(key))
}

function menuRows(template, maximum) {
  const rows = []
  const entry = /\bitem\(\s*"(menu-[a-z-]+)",\s*"[^"]+",\s*Some\("([^"]+)"\),\s*keyboard_defaults::accelerator\("([^"]+)"\),\s*MenuAction::Shell\(ShellAction::(\w+)\),\s*\)/gu
  for (const [, id, key, accelerator, action] of template.matchAll(entry)) {
    need(id.length <= maximum && id === key && key === accelerator, "menu row " + action)
    rows.push(id)
  }
  need(rows.length && new Set(rows).size === rows.length, "menu actions")
  return rows
}

export function desktopWindowContract(read, bridge, commands) {
  const source = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  const gate = source("window/close_gate")
  const menu = source("commands/menu_shell")
  const host = source("host_bridge")
  const template = source("menu/mod").split("pub fn application_menu_template(")[1]?.split("\n}")[0]
  const deadline = constant(gate, "ACK_DEADLINE")
  const maximum = constant(menu, "MAX_MENU_ID_LEN")
  need(Number.isSafeInteger(deadline) && deadline > 0 && gate.includes("hold_within(window, ACK_DEADLINE)") &&
    gate.includes("CloseGateSignal::parse(&signal)"), "close gate policy")
  need(Number.isSafeInteger(maximum) && maximum > 0 && menu.includes("menu_id.len() > MAX_MENU_ID_LEN") &&
    menu.includes("item.id == menu_id && item.row_id.is_some()") && menu.includes("MenuAction::Shell(action) => Some(action)") &&
    menu.includes("keyboard_shell_action(std::env::consts::OS, &menu_id)"), "menu policy")
  const signatures = new Map(), lines = [
    "export const closeGateAckDeadlineMs = " + deadline,
    "const shellMenuIdMaxBytes = " + maximum,
    "const closeGateSignals = " + JSON.stringify(closeSignals(gate)) + " as const",
    "const shellMenuIds = " + JSON.stringify(menuRows(need(template, "menu template"), maximum)) + " as const",
  ]
  for (const [command, method, key, module, vocabulary] of [
    ["window_close_gate", "closeGate", "signal", gate, "closeGateSignals"],
    ["menu_run_shell_action", "runMenuShellAction", "menuId", menu, "shellMenuIds"],
  ]) {
    const signature = commands.get(command)
    need(signature?.result === "unknown" && signature.params.length === 1 &&
      signature.params[0][0] === key && signature.params[0][1] === "string", "signature " + command)
    const call = method + ": (" + key + ") => invokeRaw('" + command + "', { " + key + ": typeof " + key + " === 'string' ? " + key + " : '' })"
    need(bridge.includes(call), "adapter " + method)
    const body = need(module.split("pub fn " + command + "(")[1]?.split("\n}")[0], command)
    const route = command === "window_close_gate" ? "CloseGate" : "ShellMenu"
    const refusal = new RegExp('return ' + route + '::send\\(Refused::new\\(("[a-z_]+"|error|[A-Z_]+)\\)\\);', "gu")
    const errors = [...body.matchAll(refusal)].map(([, code]) => {
      if (code === "error") return constant(host, "UNAUTHORIZED")
      return code.startsWith('"') ? JSON.parse(code) : constant(module, code)
    })
    need(errors.length && new Set(errors).size === errors.length &&
      body.includes("authorize_studio_caller(&window, &state)") && body.trimEnd().endsWith(route + "::send(Ack { ok: Flag })") &&
      !body.replace(refusal, "").includes("return "), "result " + command)
    const codes = method + "Errors"
    lines.push("const " + codes + " = " + JSON.stringify(errors) + " as const")
    signatures.set(command, { raw: true, request: "typeof " + vocabulary + "[number]", result: shellReply(read, route, "typeof " + codes + "[number]") })
  }
  const watchdog = source("window/page_watchdog")
  const handler = watchdog.split("pub fn window_page_heartbeat(")[1]?.split("\n}")[0]
  const words = need(watchdog.split("fn record_document_word(")[1]?.split("\n    }")[0], "heartbeat health")
  const health = [...new Set([...words.matchAll(/"([a-z-]+)"/gu)].map(match => match[1]))]
  const heartbeat = commands.get("window_page_heartbeat")
  need(heartbeat?.result === "unknown" && heartbeat.params.length === 1 && heartbeat.params[0].join(":") === "note:unknown" &&
    bridge.includes("pageHeartbeat: (note) => invokeRaw('window_page_heartbeat', { note: note && typeof note === 'object' && !Array.isArray(note) ? note : {} })") &&
    handler?.includes("Heartbeat::send(Refused::new(error))") && handler.includes("authorize_studio_caller(&window, &state)") &&
    handler.split("Heartbeat::send(Health {").length === 3 && handler.split("json!(Heartbeat::ack())").length === 4 &&
    health.length && watchdog.includes("if size > NOTE_LIMIT_BYTES"), "heartbeat writer")
  lines.push("const heartbeatHealth = " + JSON.stringify(health) + " as const",
    "const heartbeatDenied = " + JSON.stringify(constant(host, "UNAUTHORIZED")),
    "export const heartbeatNoteLimitBytes = " + constant(watchdog, "NOTE_LIMIT_BYTES"),
    "type HeartbeatValue = null | boolean | number | string | readonly HeartbeatValue[] | { readonly [key: string]: HeartbeatValue }",
    "type HeartbeatReply = " + shellReply(read, "Heartbeat", "typeof heartbeatDenied"))
  signatures.set("window_page_heartbeat", { raw: true, request: "{ readonly [key: string]: HeartbeatValue }", result: "HeartbeatReply" })
  return { signatures, lines: [...lines, ...adapter] }
}

const adapter = `
export function readDesktopHeartbeat(value: unknown): HeartbeatReply | null {
  const basic = readExactSerializableRecordOrNull(value, ["ok"])
  if (basic?.ok === true) return { ok: true }
  const row = readExactSerializableRecordOrNull(value, ["ok", "health"])
  if (row?.ok === true) {
    for (const health of heartbeatHealth) if (row.health === health) return { ok: true, health }
  }
  const denied = readExactSerializableRecordOrNull(value, ["ok", "error"])
  return denied?.ok === false && denied.error === heartbeatDenied ? { ok: false, error: heartbeatDenied } : null
}

function readWindowAck<E extends string>(value: unknown, errors: readonly E[]) {
  if (readExactSerializableRecordOrNull(value, ["ok"])?.ok === true) return { ok: true } as const
  const rejected = readExactSerializableRecordOrNull(value, ["ok", "error"])
  if (rejected?.ok === false) {
    for (const error of errors) if (rejected.error === error) return { ok: false, error } as const
  }
  return null
}

type CloseSignal = DesktopHostArgs<"window_close_gate">["signal"]
export async function invokeCloseGate(signal: CloseSignal, send: (value: CloseSignal) => unknown):
  Promise<DesktopHostResult<"window_close_gate"> | null> {
  if (!closeGateSignals.includes(signal)) return null
  return readWindowAck(await send(signal), closeGateErrors)
}

type ShellMenuId = DesktopHostArgs<"menu_run_shell_action">["menuId"]
export async function invokeMenuShellAction(menuId: string, send: (id: ShellMenuId) => unknown):
  Promise<DesktopHostResult<"menu_run_shell_action"> | null> {
  if (typeof menuId !== "string" || menuId.length > shellMenuIdMaxBytes) return null
  const allowed = shellMenuIds.find(id => id === menuId)
  return allowed ? readWindowAck(await send(allowed), runMenuShellActionErrors) : null
}`.split("\n")

// Window geometry only. Each opening is specified in whole page pixels.
export function desktopCutoutContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  const source = rust("commands/user_browser")
  const compact = source.replace(/\s+/gu, " ")
  const integer = rust("commands/validation").replace(/\s+/gu, " ")
  need(rust("host_bridge").includes('user_browser_set_tab_cutouts => ("userBrowser.setTabCutouts", HostGroup::UserBrowser)') &&
    bridge.includes("setTabCutouts: (tabId, cutouts) => call('user_browser_set_tab_cutouts', { tabId, cutouts })"), "cutout route")
  const request = compact.split('"userBrowser.setTabCutouts" => { ')[1]?.split(" }")[0]
  need(request?.includes('exact_object(request, tab_reply::CUTOUTS.required, tab_reply::CUTOUTS.optional, TAB_ID_INVALID)?;') &&
    request.includes('validate_tab_id(bounded_string(object, "tabId", MAX_TAB_ID, TAB_ID_INVALID)?)?;') &&
    request.includes('object.get("cutouts").and_then(Value::as_array)') &&
    compact.includes("if cutouts.len() > MAX_CUTOUTS { return Err(Refusal(BOUNDS_INVALID)); } cutouts.iter().try_for_each(validate_cutout)"),
    "cutout request")
  need(compact.includes("fn validate_tab_id(value: &str) -> Checked<()> { is_identity(value, MAX_TAB_ID)") &&
    compact.includes("!value.is_empty() && value.len() <= maximum && value .bytes() .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))"),
    "cutout identity")
  need(integer.includes("let value = number.as_i64().ok_or(Refusal(refusal))?; if value < minimum || value > maximum") &&
    compact.includes("Some(true) if object.len() == 1 => Ok(()),"), "cutout integer or acknowledgement")
  const body = need(source.split("fn validate_cutout(value: &Value) -> Checked<()> {")[1]?.split("\n}")[0], "cutout validator")
  const keys = JSON.parse(need(/exact_object\(value, &(\[[^\]]+\]), &\[\], BOUNDS_INVALID\)\?;/u.exec(body), "cutout keys")[1])
  const ranges = [...body.matchAll(/integer_in\(object, "(\w+)", (\d+), (MAX_BOUND|MAX_CUTOUT_RADIUS), BOUNDS_INVALID\)\?;/gu)]
  need(keys.join() === "x,y,width,height,radius" && ranges.map(match => match[1]).join() === keys.join(), "cutout fields")
  const limits = {
    count: constant(source, "MAX_CUTOUTS"), radius: constant(source, "MAX_CUTOUT_RADIUS"),
    bound: constant(source, "MAX_BOUND"), tabIdBytes: constant(source, "MAX_TAB_ID"),
  }
  need(Object.values(limits).every(value => Number.isSafeInteger(value) && value > 0), "cutout limits")
  const checks = ranges.map(([, key, lower, upper]) => {
    const field = upper === "MAX_BOUND" ? "bound" : "radius"
    need(Number.isSafeInteger(Number(lower)) && Number(lower) <= limits[field], "cutout range")
    return "    if (!pixel(row." + key + ", " + Number(lower) + ", desktopCutoutLimits." + field + ")) return null"
  })
  return {
    signatures: new Map([["user_browser_set_tab_cutouts", { request: "{ tabId: string; cutouts: readonly DesktopTabCutout[] }" }]]),
    lines: [
      "export const desktopCutoutLimits = Object.freeze(" + JSON.stringify(limits) + ")",
      "type DesktopTabCutout = { " + keys.map(key => "readonly " + key + ": number").join("; ") + " }",
      "function pixel(value: unknown, min: number, max: number): value is number {",
      '  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max',
      "}",
      'export function readDesktopTabCutouts(value: unknown): DesktopHostArgs<"user_browser_set_tab_cutouts">["request"] | null {',
      '  const request = readExactSerializableRecordOrNull(value, ["tabId", "cutouts"])',
      '  if (!request || typeof request.tabId !== "string" || !request.tabId || request.tabId.length > desktopCutoutLimits.tabIdBytes',
      '    || /[^A-Za-z0-9._:-]/u.test(request.tabId)) return null',
      "  const entries = readExactSerializableArray(request.cutouts, desktopCutoutLimits.count)",
      "  if (!entries) return null",
      "  const cutouts: DesktopTabCutout[] = []",
      "  for (const entry of entries) {",
      "    const row = readExactSerializableRecordOrNull(entry, " + JSON.stringify(keys) + ")",
      "    if (!row) return null",
      ...checks,
      "    cutouts.push({ " + keys.map(key => key + ": row." + key).join(", ") + " })",
      "  }",
      "  return { tabId: request.tabId, cutouts }",
      "}",
    ],
  }
}
