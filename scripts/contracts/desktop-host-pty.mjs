import { keys, ptyWire, typeOf } from "./desktop-host-pty-wire.mjs"
// Terminal control acknowledgements. Plan, start, replay and directory
// records have independent lifecycles and are not control acknowledgements.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop PTY: " + name)
  return condition
}
const constant = (source, name) => readRustConstant(source, name).value

export function desktopPtyContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  const shim = rust("host_bridge")
  const validation = rust("commands/validation")
  const native = rust("commands/pty")
  const authority = rust("commands/authorities/pty")
  const plan = rust("commands/authorities/pty_plan")
  const controls = rust("commands/authorities/pty/session_controls").replace(/\s+/gu, " ")
  const id = need(/pub fn is_pty_session_id\(value: &str\) -> bool \{\s*!value\.is_empty\(\)\s*&& value\.len\(\) <= (\d+)\s*&& value\s*\.bytes\(\)\s*\.all\(\|byte\| byte\.is_ascii_alphanumeric\(\) \|\| byte == b'_' \|\| byte == b'-'\)/u.exec(validation), "id")
  const bounds = {
    sessionBytes: Number(id[1]),
    writeUtf16: constant(native, "MAXIMUM_WRITE_LENGTH"),
    axis: constant(native, "MAX_VIEWPORT_AXIS"),
    minCols: constant(plan, "MIN_COLS"), maxCols: constant(plan, "MAX_COLS"),
    minRows: constant(plan, "MIN_ROWS"), maxRows: constant(plan, "MAX_ROWS"),
  }
  need(Object.values(bounds).every(value => Number.isSafeInteger(value) && value > 0) &&
    bounds.minCols <= bounds.maxCols && bounds.minRows <= bounds.maxRows, "bounds")
  need(plan.includes("clamp(cols, MIN_COLS, MAX_COLS, DEFAULT_COLS)") && plan.includes("clamp(rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS)") &&
    controls.includes("let (cols, rows) = clamp_viewport(") && native.includes("data.encode_utf16().count() > MAXIMUM_WRITE_LENGTH") &&
    native.includes("if data.is_empty()") && native.includes("if is_pty_session_id(text) => Ok(())"), "controls policy")

  const invalid = need(/pub fn validate_response\([^]*?return Err\(Refusal\("(\w+)"\)\)/u.exec(native), "invalid answer")[1]
  const start = need(/fn close\(&self, request: &Value\) -> Value \{[^]*?return failure\("(\w+)"\)/u.exec(controls), "close refusal")[1]
  const codes = {
    owner: need(/Refusal\("(codevalanche_pty_owner_invalid)"\)/u.exec(native), "owner refusal")[1],
    invalid, start, input: constant(native, "INVALID_INPUT"), tooLarge: constant(native, "INPUT_TOO_LARGE"),
    session: constant(native, "INVALID_SESSION_ID"),
  }
  const wire = ptyWire(read)
  const { routes, requests } = wire
  const refusals = [constant(shim, "UNAUTHORIZED"), constant(shim, "AUTHORITY_UNAVAILABLE"), wire.unauthorized.properties.error.const]
  need(native.includes("fields::failure(refusal.code())") && authority.includes("fields::{failure,") &&
    native.includes("integer_in(object, key, 0, MAX_VIEWPORT_AXIS, INVALID_INPUT)") &&
    native.includes("Self::Session => session_id(object.get(key))?"), "failure envelope")
  const closeReason = routes["pty.close"][1].properties.reason.const
  need(authority.includes("pid: u32,") &&
    controls.includes("Writer::<wire::Close>::send(wire::Closed { ok: Yes, cancelled_before_spawn: had_plan, session_id: &session_id, closed: Yes, pid, })") &&
    controls.includes("Writer::<wire::Close>::send(wire::Missing { ok: Yes, cancelled_before_spawn, session_id: &session_id, closed: No, reason: wire::Unknown, })"),
    "close result")
  need(controls.includes("Writer::<wire::Interrupt>::send(wire::InterruptAck { ok: self.control(session_id, interrupt_frame(step)), escalated: step == InterruptStep::Escalate, })") &&
    controls.includes('Writer::<wire::Write>::send(wire::WriteAck { ok: self.control(session_id, json!({ "type": "write"') &&
    controls.includes("Writer::<wire::Resize>::send(wire::ResizeAck { ok, cols, rows })"), "control results")

  const signatures = new Map()
  const transport = []
  const keysByMethod = {}
  for (const method of ["write", "interrupt", "resize", "close"]) {
    const command = "pty_" + method
    const path = "pty." + method
    need(shim.includes(command + ' => ("' + path + '", HostGroup::Pty)') && authority.includes('"' + path + '" => self.' + method + '(request)'), "Desktop path mismatch " + command)
    const request = requests[path], replies = routes[path]
    const fields = keys(request)
    const args = fields.join(", ")
    const suffix = method === "write" ? "Write" : method === "resize" ? "Resize" : "Session"
    const rules = fields.map(key => JSON.stringify(key) + ": " + (key === "sessionId" ? "Session" : key === "data" ? "Data" : "Axis"))
    need(native.includes(JSON.stringify(path) + ", " + (suffix === "Session" ? "INVALID_SESSION_ID" : "INVALID_INPUT") + ", {" + rules.join(", ") + "}, {};"), "arguments " + method)
    need(bridge.includes(method + ": (" + args + ") => call('" + command + "', { " + args + " })"), "Missing Studio call " + command)
    const result = method === "close" ? "PtyCloseAnswer" : typeOf(replies[0])
    signatures.set(command, { request: typeOf(request), result: result + " | PtyControlFailure" })
    keysByMethod[method] = keys(replies[0])
    const named = fields.map(key => key + ': DesktopHostArgs<"' + command + '">["request"]["' + key + '"]').join(", ")
    transport.push("  " + method + "(" + named + '): Promise<DesktopHostResult<"' + command + '">>')
  }
  keysByMethod.missing = keys(routes["pty.close"][1])
  keysByMethod.failure = keys(wire.failure)
  keysByMethod.refused = keys(wire.unauthorized)
  return { signatures, lines: [
    "const ptyControlLimits = " + JSON.stringify(bounds) + " as const",
    "const ptyControlCodes = " + JSON.stringify(codes) + " as const",
    "const ptyControlRefusals = " + JSON.stringify(refusals) + " as const",
    "const ptyUnknownSession = " + JSON.stringify(closeReason),
    "const ptyControlKeys = " + JSON.stringify(keysByMethod) + " as const",
    "type PtyControlCode = typeof ptyControlCodes[keyof typeof ptyControlCodes]",
    "type PtyControlFailure = " + typeOf(wire.unauthorized, {error:"typeof ptyControlRefusals[number]"}) +
      " | " + typeOf(wire.failure, {error:"PtyControlCode"}),
    "type PtyCloseAnswer = " + routes["pty.close"].map(item => typeOf(item)).join(" | "),
    "export type DesktopPtyControls = {", ...transport, "}",
    ...adapter,
  ] }
}

const adapter = `
export type NativePtyControls = {
  [K in keyof DesktopPtyControls]: (...args: Parameters<DesktopPtyControls[K]>) => Promise<unknown>
}
function ptyFailure(error: PtyControlCode): PtyControlFailure {
  return { ok: false, error, message: null }
}
function ptyRefusalOrInvalid(raw: unknown): PtyControlFailure {
  const refused = readExactSerializableRecordOrNull(raw, ptyControlKeys.refused)
  if (refused?.ok === false) {
    for (const error of ptyControlRefusals) if (refused.error === error) return { ok: false, error }
  }
  const failure = readExactSerializableRecordOrNull(raw, ptyControlKeys.failure)
  if (failure?.ok === false && failure.message === null) {
    for (const error of Object.values(ptyControlCodes)) if (failure.error === error) return ptyFailure(error)
  }
  return ptyFailure(ptyControlCodes.invalid)
}
function validPtySession(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= ptyControlLimits.sessionBytes && !/[^A-Za-z0-9_-]/u.test(value)
}
function validPtySize(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= ptyControlLimits.axis
}

export function createDesktopPtyControls(api: NativePtyControls): DesktopPtyControls {
  const limits = ptyControlLimits
  return {
    async write(sessionId, data) {
      if (!validPtySession(sessionId)) return ptyFailure(ptyControlCodes.session)
      if (typeof data !== "string" || !data) return ptyFailure(ptyControlCodes.input)
      if (data.length > limits.writeUtf16) return ptyFailure(ptyControlCodes.tooLarge)
      const raw = await api.write(sessionId, data)
      const row = readExactSerializableRecordOrNull(raw, ptyControlKeys.write)
      return typeof row?.ok === "boolean" ? { ok: row.ok } : ptyRefusalOrInvalid(raw)
    },
    async resize(sessionId, cols, rows) {
      if (!validPtySession(sessionId)) return ptyFailure(ptyControlCodes.session)
      if (!validPtySize(cols) || !validPtySize(rows)) return ptyFailure(ptyControlCodes.input)
      const raw = await api.resize(sessionId, cols, rows)
      const row = readExactSerializableRecordOrNull(raw, ptyControlKeys.resize)
      if (typeof row?.ok !== "boolean" || typeof row.cols !== "number" || typeof row.rows !== "number" ||
        row.cols !== Math.min(limits.maxCols, Math.max(limits.minCols, cols)) ||
        row.rows !== Math.min(limits.maxRows, Math.max(limits.minRows, rows))) return ptyRefusalOrInvalid(raw)
      return { ok: row.ok, cols: row.cols, rows: row.rows }
    },
    async interrupt(sessionId) {
      if (!validPtySession(sessionId)) return ptyFailure(ptyControlCodes.session)
      const raw = await api.interrupt(sessionId)
      const row = readExactSerializableRecordOrNull(raw, ptyControlKeys.interrupt)
      if (typeof row?.ok !== "boolean" || typeof row.escalated !== "boolean") return ptyRefusalOrInvalid(raw)
      return { ok: row.ok, escalated: row.escalated }
    },
    async close(sessionId): Promise<DesktopHostResult<"pty_close">> {
      if (!validPtySession(sessionId)) return ptyFailure(ptyControlCodes.session)
      const raw = await api.close(sessionId)
      const row = readExactSerializableRecordOrNull(raw, ptyControlKeys.close)
        ?? readExactSerializableRecordOrNull(raw, ptyControlKeys.missing)
      if (row?.ok !== true || row.sessionId !== sessionId || typeof row.cancelledBeforeSpawn !== "boolean") return ptyRefusalOrInvalid(raw)
      const cancelledBeforeSpawn = row.cancelledBeforeSpawn
      if (row.closed === true && "pid" in row && typeof row.pid === "number" && Number.isInteger(row.pid) && row.pid >= 0 && row.pid <= 0xffff_ffff) {
        return { ok: true, sessionId, cancelledBeforeSpawn, closed: true, pid: row.pid }
      }
      if (row.closed === false && "reason" in row && row.reason === ptyUnknownSession) {
        return { ok: true, sessionId, cancelledBeforeSpawn, closed: false, reason: ptyUnknownSession }
      }
      return ptyFailure(ptyControlCodes.invalid)
    },
  }
}`.split("\n")
