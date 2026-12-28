// Read-only diagnostic snapshot. No service control, subscriptions or runtime
// queries. The enums below are public metadata, never a live session value.
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop sidecar: " + name)
  return condition
}
const compact = input => input.replace(/\s+/gu, " ")
const constant = (source, name) => readRustConstant(source, name).value

export function desktopSidecarContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  const shim = rust("host_bridge")
  const boundary = rust("commands/security_state")
  const rawProducer = rust("commands/authorities/security_state/sidecar_state").replaceAll("\r", "")
  const producer = compact(rawProducer)
  const supervisor = rust("sidecar_supervisor/status")
  need(shim.includes('sidecar_get_state => ("sidecar.getState", HostGroup::SecurityState)') &&
    bridge.includes("getState: () => noArgs('sidecar_get_state')") &&
    compact(boundary).includes('"sidecar.getState" | "sidecar.onEvent" => { empty_request(request, REQUEST_INVALID)') &&
    rust("commands/authorities/security_state").includes('"sidecar.getState" => (self.config.sidecar_state)()'), "route")
  const checks = need(compact(boundary).split('"sidecar.getState" | "sidecar.onEvent" => { if object.contains_key("ok")')[1], "responses")
  need(checks.includes('exact_object(response, &["ok", "error"], &[], RESULT_INVALID)') &&
    checks.includes('enum_field(failure, "error", SIDECAR_ERRORS, RESULT_INVALID)') &&
    checks.includes("attempt >= 0 && attempt <= maximum") && supervisor.includes("pub restart_attempt: u32,") &&
    supervisor.includes("pub max_restarts: u32,"), "counters and errors")
  const keys = [...need(/exact_object\( response, &\[ ([^\]]+)\], &\[\], RESULT_INVALID,/u.exec(checks), "frame")[1]
    .matchAll(/"(\w+)"/gu)].map(match => match[1])
  need(keys.join(",") === "status,restartAttempt,maxRestarts,reason,proxyState,identityMode,sessionState", "keys")
  const fieldsOnWire = readSerdeStructFields(rawProducer, "SidecarFrame", { context: "Desktop sidecar", renderType: type => type })
  need(fieldsOnWire.length === keys.length && fieldsOnWire.every(([key, type], index) =>
    key === keys[index] && type === (["restartAttempt", "maxRestarts"].includes(key) ? "u32" : "DiagnosticLabel")), "frame fields")
  const tail = "proxy_state, identity_mode, session_state, })"
  need(producer.includes("json!(SidecarFrame { status, restart_attempt: 0, max_restarts: 0, reason, " + tail) &&
    producer.includes("json!(SidecarFrame { status: snapshot.phase.as_str(), restart_attempt: snapshot.restart_attempt.min(snapshot.max_restarts), " +
      "max_restarts: snapshot.max_restarts, reason: snapshot.reason.as_str(), " + tail), "producers")
  const lists = {
    status: "SIDECAR_STATUSES", reason: "SIDECAR_REASONS", proxyState: "PROXY_STATES",
    identityMode: "IDENTITY_MODES", sessionState: "SESSION_STATES",
  }
  const values = {}
  for (const [field, name] of Object.entries(lists)) {
    need(checks.includes('enum_field(object, "' + field + '", ' + name + ', RESULT_INVALID)'), field)
    values[field] = constant(boundary, name)
  }
  for (const [field, kind] of [["status", "SidecarPhase"], ["reason", "SidecarReason"]]) {
    const declarations = need(supervisor.split("impl " + kind + " {")[1]?.split("\n    }")[0], kind)
    const variants = [...declarations.matchAll(/Self::\w+ => "(\w+)"/gu)].map(match => match[1])
    need(variants.length > 0 && variants.every(item => values[field].includes(item)), kind + " variants")
  }
  // The headless producer has no supervisor.
  const combinations = [...producer.matchAll(/=> \("(\w+)", "(\w+)"\)/gu)]
  need(combinations.length === 3 && combinations.every(([, status, reason]) =>
    values.status.includes(status) && values.reason.includes(reason)), "headless")
  const errors = [...new Set([...constant(boundary, "SIDECAR_ERRORS"), constant(boundary, "RESULT_INVALID"),
    constant(shim, "UNAUTHORIZED"), constant(shim, "AUTHORITY_UNAVAILABLE")])]
  const ceiling = constant(boundary, "MAX_SIDECAR_RESTARTS")
  need(checks.includes("attempt <= maximum && maximum <= MAX_SIDECAR_RESTARTS"), "native ceiling")
  need(Number.isSafeInteger(ceiling) && ceiling >= 0 && ceiling <= 0xffff_ffff, "renderer ceiling range")
  const fields = keys.map(key => "  readonly " + key + ": " + (Object.hasOwn(lists, key) ? "typeof sidecarValues." + key + "[number]" : "number"))
  return {
    signatures: new Map([["sidecar_get_state", { request: "null", result: "DesktopSidecarAnswer" }]]),
    lines: [
      "const sidecarKeys = " + JSON.stringify(keys) + " as const",
      "const sidecarValues = " + JSON.stringify(values) + " as const",
      "const sidecarErrors = " + JSON.stringify(errors) + " as const",
      "const sidecarMaxRestarts = " + ceiling,
      "type DesktopSidecarAnswer = {", ...fields, '} | { readonly ok: false; readonly error: typeof sidecarErrors[number] }',
      ...reader,
    ],
  }
}

const reader = String.raw`
export function readDesktopSidecarAnswer(raw: unknown): DesktopHostResult<"sidecar_get_state"> | null {
  const refused = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  if (refused?.ok === false) {
    for (const error of sidecarErrors) if (error === refused.error) return { ok: false, error }
  }
  const row = readExactSerializableRecordOrNull(raw, sidecarKeys)
  if (!row) return null
  const { restartAttempt, maxRestarts } = row
  if (typeof restartAttempt !== "number" || !Number.isInteger(restartAttempt) || restartAttempt < 0 ||
    typeof maxRestarts !== "number" || !Number.isInteger(maxRestarts) ||
    restartAttempt > maxRestarts || maxRestarts > sidecarMaxRestarts) return null
  const status = sidecarValues.status.find(value => value === row.status)
  const reason = sidecarValues.reason.find(value => value === row.reason)
  const proxyState = sidecarValues.proxyState.find(value => value === row.proxyState)
  const identityMode = sidecarValues.identityMode.find(value => value === row.identityMode)
  const sessionState = sidecarValues.sessionState.find(value => value === row.sessionState)
  if (!status || !reason || !proxyState || !identityMode || !sessionState) return null
  return { status, restartAttempt, maxRestarts, reason, proxyState, identityMode, sessionState }
}`.split("\n")
