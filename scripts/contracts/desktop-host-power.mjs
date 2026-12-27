// Power status, settings receipts and sleep notifications. The native producer is the
// Windows power crate. Both Rust readers must agree on every scope flag.
import { shellReply } from "./desktop-host-shell-replies.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop power: " + name)
  return condition
}
const compact = input => input.replace(/\s+/gu, " ")
const constant = (source, name) => readRustConstant(source, name).value
const camel = key => key.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase())
const same = (left, right) => left.join(",") === right.join(",")

function fields(source, name, expected) {
  const block = need(compact(source).split('#[serde(rename_all = "camelCase")] pub struct ' + name + " { ")[1]?.split(" }")[0], name)
  const entries = block.split(",").filter(Boolean).map(field => {
    const [, attr, key, type] = need(/^(#\[serde\((?:rename = "type"|flatten)\)\] )?pub (\w+): (.+)$/u.exec(field.trim()), name + " field")
    return [attr?.includes("rename") ? "type" : camel(key), attr?.includes("flatten") ? "flatten " + type : type]
  })
  need(same(entries.map(([key, type]) => key + ":" + type), expected), name + " fields")
  return entries.map(([key]) => key)
}

// Check the local settings receipt independently of activity publication.
function settingsReceipt(authority, boundary) {
  const uri = constant(authority, "WINDOWS_POWER_SETTINGS_URI")
  const host = compact(authority)
  const open = need(host.split("fn open_settings(&self) -> Value { ")[1], "settings owner")
  const errors = [...open.matchAll(/PowerSettings::send\(Refused::new\("(\w+)"\)\)/gu)].map(match => match[1])
  const [unsupported, failed] = errors
  need(errors.length === 2 &&
    open.startsWith('if !cfg!(windows) { return PowerSettings::send(Refused::new("' + unsupported + '")); } ' +
      'match (self.config.opener)(WINDOWS_POWER_SETTINGS_URI) { ' +
      'Ok(()) => PowerSettings::send(Opened { ok: Flag, uri: SettingsUri, mutated_power_plan: Flag, }), ' +
      'Err(OpenFailed) => PowerSettings::send(Refused::new("' + failed + '")), } }'), "settings writer")
  need(host.includes('"power.openWindowsPowerSettings" => self.open_settings()') &&
    boundary.includes('"power.openWindowsPowerSettings" => { if object.get("uri").and_then(Value::as_str) != Some(' +
      JSON.stringify(uri) + ') { return Err(Refusal(RESULT_INVALID)); } ' +
      'if object.get("mutatedPowerPlan").and_then(Value::as_bool) != Some(false) { return Err(Refusal(RESULT_INVALID)); } Ok(()) }'),
    "settings validation")
  return { uri, errors }
}

export function desktopPowerContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  const shim = rust("host_bridge")
  const commands = rust("commands/power")
  const authority = rust("commands/authorities/power")
  const native = stripRustComments(read("desktop/native/rust/codevalanche-windows-power/src/lib.rs"))
  const producer = compact(native), host = compact(authority), boundary = compact(commands)
  need(shim.includes('power_get_status => ("power.getStatus", HostGroup::Power)') &&
    host.includes('"power.getStatus" => self.get_status()') &&
    boundary.includes('"power.getStatus" | "power.onEvent" | "power.openWindowsPowerSettings" => { empty_request(request, REQUEST_INVALID)') &&
    bridge.includes("getStatus: () => noArgs('power_get_status')"), "status route")
  const channel = need(/\("power.onEvent", "([^"]+)"\)/u.exec(shim), "channel")[1]
  need(bridge.includes("onEvent: (callback) => subscribe('" + channel + "', callback)"), "event route")

  const capabilities = fields(native, "HostCapabilities", ["systemRequiredRequest:bool", "lidPolicyRead:bool"])
  const status = fields(native, "StatusEnvelope", [
    "type:&'static str", "held:bool", "activeTaskCount:u32", "lidCloseAction:&'static str",
    "powerSource:&'static str", "capabilities:HostCapabilities", "claims:flatten PowerScopeClaims",
  ])
  const sleep = fields(native, "SleepInterruptionEnvelope", [
    "type:&'static str", "suspendedAtMs:u64", "resumedAtMs:Option<u64>", "activeTaskCountAtSuspend:u32",
    "executedWhileSuspended:bool", "reconciled:bool",
  ])
  need(producer.includes('StatusEnvelope { kind: "status", held: ledger.held, active_task_count: ledger.active_task_count, lid_close_action: read_lid_close_action().as_str(), ' +
    'power_source: read_power_source().as_str(), capabilities: host_capabilities(), claims: PowerScopeClaims::scoped(), }') &&
    producer.includes('SleepInterruptionEnvelope { kind: "sleepInterruption", suspended_at_ms, resumed_at_ms: ledger.resumed_at_ms, ' +
      'active_task_count_at_suspend: ledger.active_task_count_at_suspend, executed_while_suspended: false, reconciled: true, }'), "producers")
  need(host.includes('has_exact_keys(record, &["systemRequiredRequest", "lidPolicyRead"])') &&
    host.includes('frame.get("executedWhileSuspended").and_then(Value::as_bool) == Some(false)') &&
    boundary.includes('if active < 0 || (held && active < 1)') &&
    host.includes('PowerStatus::send(Status { ok: Flag, status: StatusFrame(frame), authority_available, active_task_count: snapshot.active_task_count, ' +
      'hold_reason: HoldReason(decision.reason), activity_state: ActivityState(activity_state(&(self.config.observer)())), })') &&
    host.includes('PowerStatus::send(Unavailable { ok: Flag, error: error.to_owned(), authority_available, active_task_count: snapshot.active_task_count, })') &&
    host.includes('Ok(frame) => unavailable(frame.get("code").and_then(Value::as_str).unwrap_or("host_frame_refused"))') &&
    host.includes('Err(code) => unavailable(code)'), "adapters")

  const scope = constant(native, "POWER_REQUEST_SCOPE")
  const keys = constant(authority, "SCOPE_CLAIM_KEYS")
  need(scope === constant(rust("commands/power_wire_constants.generated"), "POWER_REQUEST_SCOPE") &&
    scope === constant(rust("commands/authorities/power_wire_constants.generated"), "SCOPE") && keys[0] === "scope", "scope")
  fields(native, "PowerScopeClaims", ["scope:&'static str", ...keys.slice(1).map(key => key + ":bool")])
  const scopeBlock = need(producer.split("PowerScopeClaims { scope: POWER_REQUEST_SCOPE, ")[1]?.split(" }")[0], "scope fields")
  const flags = Object.fromEntries([...scopeBlock.matchAll(/(\w+): (true|false),/gu)].map(([, key, value]) => [camel(key), value === "true"]))
  need(same(Object.keys(flags), keys.slice(1)) && Object.entries(flags).every(([key, value]) => {
    const check = 'is("' + key + '", ' + value + ')'
    return host.includes(check) && boundary.includes(check)
  }), "scope checks")
  const actions = constant(commands, "LID_CLOSE_ACTIONS"), sources = constant(commands, "POWER_SOURCES")
  need(same(actions, constant(authority, "LID_CLOSE_ACTIONS")) && same(sources, constant(authority, "POWER_SOURCES")) &&
    same(actions, [...native.matchAll(/LidCloseAction::\w+ => "(\w+)"/gu)].map(match => match[1])) &&
    same(sources, [...native.matchAll(/PowerSource::\w+ => "(\w+)"/gu)].map(match => match[1])), "native enums")
  const reasons = constant(commands, "HOLD_REASONS"), states = constant(commands, "ACTIVITY_STATES")
  need(reasons.every(value => host.includes('reason: "' + value + '"')) &&
    states.every(value => authority.split("pub fn activity_state(")[1]?.split("\n}")[0]?.includes(JSON.stringify(value))), "status enums")
  const values = {
    scope: { scope, ...flags }, keys: { capabilities, status: [...status.slice(0, -1), ...keys], sleep },
    settings: settingsReceipt(authority, boundary),
    actions, sources, reasons, states, invalid: constant(commands, "RESULT_INVALID"),
    errors: [constant(shim, "UNAUTHORIZED"), constant(shim, "AUTHORITY_UNAVAILABLE"), constant(commands, "REQUEST_INVALID"), constant(commands, "RESULT_INVALID")],
  }
  return {
    signatures: new Map([
      ["power_get_status", { request: "null", result: "PowerStatusAnswer" }],
      ["power_open_windows_power_settings", { request: "null", result: "PowerSettingsAnswer" }],
    ]),
    lines: [...Object.entries(values).map(([key, value]) => "const power" + key[0].toUpperCase() + key.slice(1) + " = " +
      JSON.stringify(value) + " as const"),
      "const powerScopeKeys = Object.keys(powerScope) as (keyof typeof powerScope)[]",
      "type PowerSettingsAnswer = " + shellReply(read, "PowerSettings", "typeof powerSettings.errors[number] | typeof powerErrors[number]"),
      "type PowerStatusSummary = " + shellReply(read, "PowerStatus"),
      "type DesktopPowerResume = " + shellReply(read, "PowerEvent"),
      ...adapter],
  }
}

export function desktopPowerActivityContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs"))
  const owner = rust("commands/authorities/power")
  const commands = rust("commands/power")
  const boundary = compact(commands), validation = compact(rust("commands/validation"))
  const kinds = constant(commands, "QUALIFYING_KINDS")
  const limits = { claims: constant(commands, "MAX_CLAIMS"), workIdUtf16: constant(commands, "MAX_WORK_ID") }
  need(rust("host_bridge").includes('power_publish_activity => ("power.publishActivity", HostGroup::Power)') &&
    bridge.includes("publishActivity: (claims) => call('power_publish_activity', { claims })") &&
    compact(rust("commands/authorities/mod")).includes('if path == "power.publishActivity" { let response = update_activity .publish_activity(request, || registered_power.record_renderer_activity(request)); return if response.get("ok").and_then(Value::as_bool) == Some(true) { registered_power.reconcile_published_activity() } else { response }; }') &&
    compact(owner).includes("PowerActivity::send(Published { ok: Flag, active_task_count: snapshot.active_task_count, held, hold_reason: HoldReason(decision.reason), })"), "activity route")
  need(limits.claims === constant(owner, "MAX_CLAIMS_PER_OWNER") && same(kinds, constant(owner, "QUALIFYING_KINDS")) &&
    boundary.includes('let object = exact_object(request, &["claims"], &[], REQUEST_INVALID)?; let claims = array_field(object, "claims", MAX_CLAIMS, REQUEST_INVALID)?;') &&
    boundary.includes('let entry = exact_object(claim, &["kind", "workId"], &[], REQUEST_INVALID)?; enum_field(entry, "kind", QUALIFYING_KINDS, REQUEST_INVALID)?; let work_id = bounded_string(entry, "workId", MAX_WORK_ID, REQUEST_INVALID)?; if work_id.trim() != work_id || work_ids.contains(&work_id)') &&
    validation.includes("text.is_empty() || text.contains('\\0') || text.encode_utf16().count() > maximum") &&
    validation.includes("if entries.len() > maximum"), "activity request")
  // The registration can return early before the power writer is reached.
  const admission = need(rust("commands/authorities/update").split("fn publish_activity<F>(")[1]?.split("\n    }")[0], "activity admission")
  const errors = [...admission.matchAll(/return failure\("(\w+)"\);/gu)].map(match => match[1])
  need(errors.length && errors.length === admission.split("return failure(").length - 1, "admission errors")
  return {
    signatures: new Map([["power_publish_activity", { request: "DesktopPowerPublication", result: "PowerPublicationAnswer" }]]),
    lines: [
      "export const powerPublicationLimits = Object.freeze(" + JSON.stringify(limits) + ")",
      "const powerClaimKinds = " + JSON.stringify(kinds) + " as const",
      "const powerAdmissionErrors = " + JSON.stringify(errors) + " as const",
      "type PowerPublicationAnswer = " + shellReply(read, "PowerActivity") +
        " | { ok: false; error: typeof powerErrors[number] | typeof powerAdmissionErrors[number] }",
      ...publication,
    ],
  }
}

const publication = String.raw`
export type DesktopPowerPublication = {
  readonly claims: readonly { readonly kind: typeof powerClaimKinds[number]; readonly workId: string }[]
}

export function isDesktopPowerPublication(value: unknown): value is DesktopPowerPublication {
  const request = readExactSerializableRecordOrNull(value, ["claims"])
  const claims = readExactSerializableArray(request?.claims, powerPublicationLimits.claims)
  if (!claims) return false
  const ids = new Set<string>()
  for (const raw of claims) {
    const row = readExactSerializableRecordOrNull(raw, ["kind", "workId"])
    if (!row || !powerClaimKinds.some(kind => row.kind === kind)) return false
    const id = row.workId
    if (typeof id !== "string" || !id || id.length > powerPublicationLimits.workIdUtf16 ||
      /[\0\p{Cs}]|^\p{White_Space}|\p{White_Space}$/u.test(id) || ids.has(id)) return false
    ids.add(id)
  }
  return true
}

export function readDesktopPowerPublication(value: unknown): PowerPublicationAnswer | { ok: false; error: "unknown_owner" } | null {
  const denied = readExactSerializableRecordOrNull(value, ["ok", "error"])
  if (denied?.ok === false) {
    if (denied.error === "unknown_owner") return { ok: false, error: "unknown_owner" }
    for (const error of [...powerErrors, ...powerAdmissionErrors]) if (denied.error === error) return { ok: false, error }
  }
  const row = readExactSerializableRecordOrNull(value, ["ok", "activeTaskCount", "held", "holdReason"])
  if (row?.ok !== true || !powerCount(row.activeTaskCount, 0xffff_ffff) || typeof row.held !== "boolean") return null
  for (const holdReason of powerReasons) {
    if (holdReason !== row.holdReason) continue
    // The host can fail to confirm a requested hold. The converse is impossible.
    if (!validPowerDecision(holdReason, row.activeTaskCount) || (row.held && holdReason !== "holding")) return null
    return { ok: true, activeTaskCount: row.activeTaskCount, held: row.held, holdReason }
  }
  return null
}

// The earlier bridge could acknowledge publication without returning the ledger.
export function desktopPowerPublicationReceipt(value: unknown) {
  return readDesktopPowerPublication(value) ?? { ok: readExactSerializableRecordOrNull(value, ["ok"])?.ok === true }
}`.split("\n")

const adapter = String.raw`
export function readDesktopPowerSettings(raw: unknown):
  DesktopHostResult<"power_open_windows_power_settings"> | { ok: false; error: "unavailable" } | null {
  const row = readExactSerializableRecordOrNull(raw, ["ok", "uri", "mutatedPowerPlan"])
  if (row?.ok === true && row.uri === powerSettings.uri && row.mutatedPowerPlan === false) {
    return { ok: true, uri: powerSettings.uri, mutatedPowerPlan: false }
  }
  const refusal = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  if (refusal?.ok !== false) return null
  // The retired desktop bridge also reported absence as a reply.
  if (refusal.error === "unavailable") return { ok: false, error: "unavailable" }
  for (const error of [...powerErrors, ...powerSettings.errors]) {
    if (refusal.error === error) return { ok: false, error }
  }
  return null
}

type PowerStatusFrame = typeof powerScope & {
  type: "status"
  held: boolean
  activeTaskCount: number
  lidCloseAction: typeof powerActions[number]
  powerSource: typeof powerSources[number]
  capabilities: { systemRequiredRequest: boolean; lidPolicyRead: boolean }
}

type PowerStatusAnswer = PowerStatusSummary | { ok: false; error: typeof powerErrors[number] }
// Earlier native frames can precede resume. The shell detector always has both times.
export type DesktopPowerInterruption = Readonly<Omit<DesktopPowerResume, "resumedAtMs"> & { resumedAtMs: DesktopPowerResume["resumedAtMs"] | null }>

function powerCount(value: unknown, limit = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= limit
}

function readPowerFrame(raw: unknown): PowerStatusFrame | null {
  const frame = readExactSerializableRecordOrNull(raw, powerKeys.status)
  if (frame?.type !== "status" || typeof frame.held !== "boolean" || !powerCount(frame.activeTaskCount, 0xffff_ffff) ||
    (frame.held && !frame.activeTaskCount) || powerScopeKeys.some(key => frame[key] !== powerScope[key])) return null
  const caps = readExactSerializableRecordOrNull(frame.capabilities, powerKeys.capabilities)
  const lidCloseAction = powerActions.find(item => item === frame.lidCloseAction)
  const powerSource = powerSources.find(item => item === frame.powerSource)
  if (!lidCloseAction || !powerSource || typeof caps?.systemRequiredRequest !== "boolean" || typeof caps.lidPolicyRead !== "boolean") return null
  return { ...powerScope, type: "status", held: frame.held, activeTaskCount: frame.activeTaskCount, lidCloseAction, powerSource,
    capabilities: { systemRequiredRequest: caps.systemRequiredRequest, lidPolicyRead: caps.lidPolicyRead } }
}

// decide_hold checks the preference before the count, then the authority.
function validPowerDecision(reason: typeof powerReasons[number], count: number) {
  if (reason === "setting_off") return true
  return reason === "no_qualifying_work" ? count === 0 : count > 0
}

function readPowerStatus(raw: unknown): DesktopHostResult<"power_get_status"> {
  const refused = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  if (refused?.ok === false) {
    for (const error of powerErrors) if (error === refused.error) return { ok: false, error }
  }
  const failure = readExactSerializableRecordOrNull(raw, ["ok", "error", "authorityAvailable", "activeTaskCount"])
  // The host can forward its own non-empty refusal code in this shape.
  if (failure?.ok === false && typeof failure.error === "string" && failure.error.trim() &&
    typeof failure.authorityAvailable === "boolean" && powerCount(failure.activeTaskCount)) {
    return { ok: false, error: failure.error, authorityAvailable: failure.authorityAvailable, activeTaskCount: failure.activeTaskCount }
  }
  const row = readExactSerializableRecordOrNull(raw, ["ok", "status", "authorityAvailable", "activeTaskCount", "holdReason", "activityState"])
  if (row?.ok === true && typeof row.authorityAvailable === "boolean" && powerCount(row.activeTaskCount)) {
    const status = readPowerFrame(row.status)
    const holdReason = powerReasons.find(reason => reason === row.holdReason)
    const activityState = powerStates.find(state => state === row.activityState)
    // The host ledger and renderer snapshot are two different observations.
    if (status && holdReason && activityState && validPowerDecision(holdReason, row.activeTaskCount)) {
      return { ok: true, status, holdReason, activityState, authorityAvailable: row.authorityAvailable, activeTaskCount: row.activeTaskCount }
    }
  }
  return { ok: false, error: powerInvalid }
}

export function desktopPowerStatus(raw: unknown): PowerStatusSummary {
  const answer = readPowerStatus(raw)
  if ("authorityAvailable" in answer) return answer
  return { ...answer, authorityAvailable: false, activeTaskCount: 0 }
}

function desktopPowerInterruption(raw: unknown): DesktopPowerInterruption | null {
  const row = readExactSerializableRecordOrNull(raw, powerKeys.sleep)
  if (row?.type !== "sleepInterruption" || row.executedWhileSuspended !== false) return null
  const { suspendedAtMs, resumedAtMs, activeTaskCountAtSuspend, reconciled } = row
  if (!powerCount(suspendedAtMs) || !suspendedAtMs || (resumedAtMs !== null && !powerCount(resumedAtMs)) ||
    !powerCount(activeTaskCountAtSuspend, 0xffff_ffff) || typeof reconciled !== "boolean") return null
  return { type: "sleepInterruption", suspendedAtMs, resumedAtMs, activeTaskCountAtSuspend, executedWhileSuspended: false, reconciled }
}`.split("\n")

// The same channel carries every validated native frame, plus the two
// suspend paths in the shell. Only sleep interruptions belong in the UI.
export function desktopPowerEvents(read) {
  const rust = file => compact(stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split(/#\[cfg\(test\)\]\s*mod tests\s*\{/u)[0])
  const native = stripRustComments(read("desktop/native/rust/codevalanche-windows-power/src/lib.rs"))
  const host = rust("commands/authorities/power"), producer = compact(native)
  const protocol = constant(native, "POWER_PROTOCOL_VERSION")
  const keys = constant(host, "SCOPE_CLAIM_KEYS")
  const ready = fields(native, "ReadyEnvelope", ["type:&'static str", "protocolVersion:u32", "pid:u32", "platform:&'static str", "capabilities:HostCapabilities"])
  const hold = fields(native, "HoldEnvelope", ["type:&'static str", "held:bool", "activeTaskCount:u32", "claims:flatten PowerScopeClaims"])
  const released = fields(native, "ReleasedEnvelope", ["type:&'static str", "held:bool", "reason:&'static str"])
  const refusal = fields(native, "RefusalEnvelope", ["type:&'static str", "code:String"])
  need(protocol === constant(rust("commands/authorities/power_wire_constants.generated"), "PROTOCOL_VERSION") &&
    producer.includes('ReadyEnvelope { kind: "ready", protocol_version: POWER_PROTOCOL_VERSION, pid: std::process::id(), platform: platform_name(), capabilities: host_capabilities(), }') &&
    producer.includes('HoldEnvelope { kind: "hold", held: ledger.held, active_task_count: ledger.active_task_count, claims: PowerScopeClaims::scoped(), }') &&
    producer.includes('ReleasedEnvelope { kind: "released", held: false, reason, }') &&
    producer.includes('RefusalEnvelope { kind: "refusal", code: code.to_string(), }'), "event producers")

  const reader = need(host.split("pub fn read_power_frame(")[1]?.split("accepted.then_some(value) }")[0], "event reader")
  const variants = [...reader.matchAll(/"(\w+)" => \{/gu)].map(match => match[1])
  need(same(variants, ["ready", "hold", "released", "status", "sleepInterruption", "refusal"]) &&
    reader.includes('frame.get("protocolVersion").and_then(Value::as_i64) == Some(PROTOCOL_VERSION)') &&
    reader.includes('frame.get("held").and_then(Value::as_bool) == Some(true)') &&
    reader.includes('frame.get("held").and_then(Value::as_bool) == Some(false)') &&
    reader.includes('frame.get("executedWhileSuspended").and_then(Value::as_bool) == Some(false)') &&
    reader.endsWith("_ => false, }; ") &&
    host.includes('if read_power_frame(&frame).is_none() { return Err("host_frame_refused"); } sink(frame.clone()); Ok(frame)'),
  "event forwarding")

  const detector = rust("commands/authorities/power_events")
  const args = "sleep_interruption_frame(interruption.suspended_at_ms, interruption.resumed_at_ms, interruption.active_tasks)"
  need(detector.includes('pub fn sleep_interruption_frame( suspended_at_ms: u64, resumed_at_ms: u64, active_task_count_at_suspend: usize, ) -> Value { PowerEvent::send(Interruption { ' +
    'kind: SleepKind, suspended_at_ms, resumed_at_ms, active_task_count_at_suspend, ' +
    'executed_while_suspended: Flag, reconciled: active_task_count_at_suspend > 0, }) }') &&
    detector.includes("let native_sink = Arc::clone(&config.sink);") &&
    detector.includes("if let Some(interruption) = interruption { native_sink(" + args + "); }") &&
    detector.includes("if let Some(interruption) = interruption { sink(" + args + "); }"), "suspend producers")

  const register = rust("commands/authorities/mod"), studio = rust("lib")
  const channel = need(/\("power\.onEvent", "([^"]+)"\)/u.exec(rust("host_bridge")), "event channel")[1]
  const js = compact(read("desktop/src-tauri/src/desktop-host-bridge.js")).split(" power: { ")[1]?.split(" }, ")[0]
  need(register.includes("event_sink: config.power_event_sink.clone(),") &&
    register.includes("active_tasks: Arc::new(move || suspend_tasks.active_task_count()), sink: config.power_event_sink.clone(),") &&
    studio.includes('let power_channel = host_bridge::subscription_channel("power.onEvent")') &&
    studio.includes("power_event_sink: host_bridge::subscription_emitter(app.clone(), power_channel),") &&
    js?.includes("onEvent: (callback) => subscribe('" + channel + "', callback)"), "event route")
  return { channel, lines: [
    "const powerProtocol = " + protocol + " as const",
    "const powerEventKeys = " + JSON.stringify({ ready, hold: [...hold.slice(0, -1), ...keys], released, refusal }) + " as const",
    ...eventAdapter,
  ] }
}

const eventAdapter = String.raw`
export type DesktopPowerEvent =
  | { type: "ready"; protocolVersion: typeof powerProtocol; pid: number; platform: string; capabilities: PowerStatusFrame["capabilities"] }
  | (typeof powerScope & { type: "hold"; held: true; activeTaskCount: number })
  | { type: "released"; held: false; reason: string }
  | PowerStatusFrame | DesktopPowerInterruption
  | { type: "refusal"; code: string }

function powerText(value: unknown): value is string {
  return typeof value === "string" && /\P{White_Space}/u.test(value)
}

export function desktopPowerEvent(raw: unknown): DesktopPowerEvent | null {
  const sleep = desktopPowerInterruption(raw)
  if (sleep) return sleep
  const ready = readExactSerializableRecordOrNull(raw, powerEventKeys.ready)
  if (ready?.type === "ready" && ready.protocolVersion === powerProtocol && powerCount(ready.pid, 0xffff_ffff) && ready.pid && powerText(ready.platform)) {
    const caps = readExactSerializableRecordOrNull(ready.capabilities, powerKeys.capabilities)
    if (typeof caps?.systemRequiredRequest !== "boolean" || typeof caps.lidPolicyRead !== "boolean") return null
    return { type: "ready", protocolVersion: powerProtocol, pid: ready.pid, platform: ready.platform,
      capabilities: { systemRequiredRequest: caps.systemRequiredRequest, lidPolicyRead: caps.lidPolicyRead } }
  }
  const hold = readExactSerializableRecordOrNull(raw, powerEventKeys.hold)
  if (hold?.type === "hold" && hold.held === true && powerCount(hold.activeTaskCount, 0xffff_ffff) && hold.activeTaskCount &&
    powerScopeKeys.every(key => hold[key] === powerScope[key])) {
    return { ...powerScope, type: "hold", held: true, activeTaskCount: hold.activeTaskCount }
  }
  const released = readExactSerializableRecordOrNull(raw, powerEventKeys.released)
  if (released?.type === "released" && released.held === false && powerText(released.reason)) {
    return { type: "released", held: false, reason: released.reason }
  }
  const refusal = readExactSerializableRecordOrNull(raw, powerEventKeys.refusal)
  if (refusal?.type === "refusal" && powerText(refusal.code)) return { type: "refusal", code: refusal.code }
  return readPowerFrame(raw)
}

export function subscribeDesktopPower(bridge: { onEvent(callback: (value: unknown) => void): () => void },
  callback: (event: DesktopSubscriptionFrames["power.onEvent"]["frame"]) => void) {
  let active = true
  const stop = bridge.onEvent(value => {
    if (!active) return
    const event = desktopPowerEvent(value)
    if (event) callback(event)
  })
  return () => { if (active) { active = false; stop() } }
}`.split("\n")
