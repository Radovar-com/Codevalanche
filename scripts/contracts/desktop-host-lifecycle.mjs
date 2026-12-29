import { answer, keys, ptyWire, typeOf } from "./desktop-host-pty-wire.mjs"
// The PTY lifecycle has two producers of ended rows, plus a native-only
// invocation and an owner stamp that never cross in the request direction.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop PTY lifecycle: " + name)
  return condition
}
const compact = source => source.replace(/\s+/gu, " ")
const constant = (source, name) => readRustConstant(source, name).value

// Fail on additions and changed expressions, even when the JSON key survives.
// Flatten the nested counter pair only after checking its exact producer.
function record(source, anchor, fields) {
  const block = need(source.split(anchor + "json!({ ")[1]?.split(" })")[0], anchor)
  const expected = Object.entries(fields).map(([key, value]) => JSON.stringify(key) + ": " + value).join(", ")
  need(block === expected + ",", anchor + " row")
  return [...block.replace(/\{ [^{}]+ \}/gu, "{}").matchAll(/"(\w+)": /gu)].map(match => match[1])
}

function checkDirectory(controls, transcripts, keys) {
  const drops = "wire::Drops { dropped_bytes: runtime.dropped_bytes, dropped_chunks: runtime.dropped_chunks, }"
  need(controls.includes("Some(wire::Live { session_id, pid: session.pid, cwd: &session.plan.cwd, workspace_root: &session.plan.workspace_root, " +
    "workspace_id: session.plan.workspace_id.as_deref(), shell: wire::Shell(&session.plan.shell), owner: wire::Stamp(&session.plan.owner), started_at: &session.started_at, " +
    "scrollback_bytes: runtime.replay.retained_bytes(), produced_bytes: runtime.replay.produced_bytes, retained_from_offset: runtime.replay.retained_from_offset, " +
    "total_drops: " + drops + ", redacted_spans: runtime.redacted_spans, native_operation_results: [], redaction_fingerprints: [], redaction_failed_bytes: runtime.redaction_failed_bytes, })"), "live row")
  need(controls.includes("state.ended.push_back(json!(wire::Ended { session_id, state: wire::EndedState, owner: wire::Stamp(&session.plan.owner), " +
    "shell: wire::Shell(&session.plan.shell), cwd: &session.plan.cwd, workspace_root: &session.plan.workspace_root, workspace_id: session.plan.workspace_id.as_deref(), " +
    "pid: session.pid, started_at: &session.started_at, ended_at: exit.as_ref().map(|exit| exit.ended_at.as_str()), exit_code: exit.as_ref().and_then(|exit| exit.exit_code), " +
    "signal: (), closed_by_user: exit.as_ref().is_some_and(|exit| exit.closed_by_user), produced_bytes: runtime.replay.produced_bytes, " +
    "total_drops: " + drops + ", redacted_spans: runtime.redacted_spans, native_operation_results: [], }));"), "ended row")
  const common = { sessionId: "session_id", state: '"ended"' }
  const restored = record(need(transcripts.split("pub fn restart_ended_record(")[1], "restart"), "Some(", {
    ...common, owner: 'saved("owner")', shell: 'saved("shell")', cwd: 'saved("cwd")', workspaceRoot: 'saved("workspaceRoot")',
    workspaceId: 'saved("workspaceId")', pid: "0", startedAt: 'saved("startedAt")', endedAt: 'saved("endedAt")',
    exitCode: 'saved("exitCode")', signal: "Value::Null", closedByUser: "false",
    producedBytes: "produced_bytes", totalDrops: '{ "droppedBytes": 0, "droppedChunks": 0 }', redactedSpans: "0", nativeOperationResults: "[]",
  })
  need(transcripts.includes('"nativeOperationResults": [], })) .filter(crate::commands::pty::ended_row_readable)'), "restart check")
  need(keys.ended.join(",") === restored.join(","), "restart shape")
}

export function desktopPtyLifecycleContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs")).split("\n#[cfg(test)]\nmod tests")[0]
  const shim = rust("host_bridge")
  const native = rust("commands/pty")
  const plan = rust("commands/authorities/pty_plan")
  const authority = rust("commands/authorities/pty")
  const controls = compact(rust("commands/authorities/pty/session_controls"))
  const transcripts = compact(rust("commands/authorities/pty_transcripts"))
  const validation = compact(rust("commands/validation"))
  const schema = read("lib/desktop/host-contract/codevalancheDesktopHostPtySchemas.ts")
  const { requests: inputs, routes, failure } = ptyWire(read)
  const signatures = new Map()
  for (const method of ["plan", "start", "list"]) {
    const command = "pty_" + method
    const list = method === "list"
    const call = list ? "list: () => noArgs('pty_list')" : method + ": (request) => call('" + command + "', request)"
    need(bridge.includes(call) && shim.includes(command + ' => ("pty.' + method + '", HostGroup::Pty)') &&
      authority.includes('"pty.' + method + '" => self.' + method + (list ? "()" : "(request)")), method)
    const result = "Pty" + method[0].toUpperCase() + method.slice(1) + "Answer"
    signatures.set(command, { request: typeOf(inputs["pty." + method]), result })
  }
  const requests = compact(native)
  need(requests.includes('"pty.list" | "pty.subscribe" => { empty_request(payload, INVALID_INPUT)?;') &&
    requests.includes('"pty.plan", INVALID_INPUT, {"workspaceRoot": Text(MAX_PATH_LENGTH)}, {"workspaceId": Text(MAX_WORKSPACE_ID_LENGTH), "cwd": Text(MAX_PATH_LENGTH), "shell": Shell, "cols": Axis, "rows": Axis};') &&
    requests.includes('"pty.start", INVALID_INPUT, {"sessionId": Session}, {"approved": Approved, "cols": Axis, "rows": Axis}, pair("cols", "rows");') &&
    requests.includes("object.contains_key($x) != object.contains_key($y)") &&
    requests.includes("bool_field(object, key, INVALID_INPUT)") &&
    requests.includes("enum_field(object, key, SHELLS, INVALID_INPUT)") && requests.includes("super::authorities::pty_plan::SUPPORTED_SHELLS") &&
    requests.includes("integer_in(object, key, 0, MAX_VIEWPORT_AXIS, INVALID_INPUT)") &&
    requests.includes("bounded_string(object, key, max, INVALID_INPUT)") &&
    validation.includes("text.is_empty() || text.contains('\\0') || text.encode_utf16().count() > maximum"), "request policy")
  need(schema.includes('export type CodevalancheDesktopHostPtyPlanRequest = DesktopHostArgs<"pty_plan">["request"]') &&
    schema.includes('export type CodevalancheDesktopHostPtyApprovedStart = DesktopHostArgs<"pty_start">["request"]'), "request DTO")

  const limits = {
    ended: constant(authority, "MAX_ENDED_SESSIONS"), path: constant(native, "MAX_PATH_LENGTH"),
    project: constant(native, "MAX_WORKSPACE_ID_LENGTH"), cols: constant(plan, "DEFAULT_COLS"), rows: constant(plan, "DEFAULT_ROWS"),
  }
  need(Object.values(limits).every(value => Number.isSafeInteger(value) && value > 0), "bounds")
  const shells = constant(plan, "SUPPORTED_SHELLS")
  const platform = stripRustComments(read("desktop/native/rust/codevalanche-platform/src/pty.rs"))
  const interpreter = constant(read("desktop/native/rust/process-supervisor/src/lib.rs"), "WINDOWS_COMMAND_PROMPT_FILE_NAME")
  const invocations = Object.fromEntries([...platform.matchAll(/"([\w-]+)" => \(("[^"]+"|WINDOWS_COMMAND_PROMPT_FILE_NAME), &(\[[^\]]*\])\)/gu)]
    .map(([, shell, name, args]) => [shell, { executable: name.startsWith('"') ? JSON.parse(name) : interpreter, args: JSON.parse(args) }]))
  need(Array.isArray(shells) && shells.join(",") === Object.keys(invocations).join(",") &&
    plan.includes("crate::platform::pty::invocation(shell)") && compact(plan).includes("pub struct Invocation { pub executable: String, pub args: Vec<String>, }"), "shells")

  const declarations = compact(plan)
  need(declarations.includes('pub struct SpawnPlan { #[serde(rename = "workspaceRoot")] pub workspace_root: String, pub cwd: String, pub shell: String, pub invocation: Invocation, ' +
    "pub risk: &'static str, pub reason: Option<String>, pub cols: u16, pub rows: u16, pub owner: Owner, #[serde(skip)] pub workspace_id: Option<String>, }") &&
    declarations.includes('Owner::User { kind: "user", seam: "user_terminal_ui", agent_id: (), agent_label: (), agent_run_id: (), }') &&
    declarations.includes('#[serde(untagged)] pub enum Owner { User {') &&
    declarations.includes('#[serde(rename = "agentId")] agent_id: (), #[serde(rename = "agentLabel")] agent_label: (), #[serde(rename = "agentRunId")] agent_run_id: (),') &&
    declarations.includes('risk: "blocked", reason: Some(reason.to_owned()), cols: 0, rows: 0, owner: mint_user_owner()') &&
    declarations.includes('risk: "allow", reason: None, cols, rows, owner: mint_user_owner()'), "plan fields")
  const receipts = compact(authority)
  need(receipts.includes("Writer::<wire::Plan>::send(wire::Planned { ok: Yes, session_id: &session_id, plan: (&plan).into(), })") &&
    receipts.includes('let renderer_cancelled = request.get("approved").and_then(Value::as_bool) == Some(false)') &&
    receipts.includes("let response = Writer::<wire::Start>::send(wire::Started { ok: Yes, session_id: &session_id, pid: opened.1, started_at: &started_at, owner: wire::Stamp(&plan.owner), " +
      "environment: wire::Environment { allowed_names: &environment.receipt.allowed_names, withheld_count: environment.receipt.withheld_names.len(), refused_names: &environment.receipt.refused_names, }, })"), "receipts")
  need(controls.includes("Writer::<wire::List>::send(wire::Directory { ok: Yes, sessions, ended: wire::EndedRows(&state.ended), supports_bounded_replay: Yes, })") &&
    controls.includes("while state.ended.len() > MAX_ENDED_SESSIONS") && authority.includes("transcripts.restart_ended_record(session_id)"), "directory")
  const [planned] = routes["pty.plan"], [started, ordering] = routes["pty.start"], [list] = routes["pty.list"]
  const live = list.properties.sessions.items, ended = list.properties.ended.items
  const keysByRow = { live: keys(live), ended: keys(ended), plan: keys(planned), start: keys(started), list: keys(list),
    environment: keys(started.properties.environment), ordering: keys(ordering),
    planInput: keys(inputs["pty.plan"]), startInput: keys(inputs["pty.start"]) }
  checkDirectory(controls, transcripts, keysByRow)
  const failures = [...new Set([...authority.matchAll(/\bfailure\("(\w+)"\)/gu)].map(match => match[1]))].sort()
  need(failures.includes(ordering.properties.error.const), "errors")
  // Keep the existing stricter owner and invocation guards (including
  // historical plans), but prove they read precisely the exported members.
  const projected = planned.properties.plan, stamp = started.properties.owner
  function guard(name, shape) {
    const source = compact(schema).split("function " + name + "(")[1]
    const list = need(/readExactSerializableRecord\(\s*value, (\[[^\]]+\])/u.exec(source), name)[1]
    const fields = JSON.parse(list.replace(/,\s*\]$/u, "]"))
    need(fields.join(",") === keys(shape).join(","), name + " members")
  }
  guard("isCodevalancheDesktopHostPtySpawnPlan", projected)
  guard("isPtyInvocation", projected.properties.invocation)
  for (const variant of stamp.anyOf) guard("isCodevalancheDesktopHostPtyOwner", variant)
  for (const record of [projected, live, ended]) {
    need(typeOf(record.properties.owner) === typeOf(stamp), "session stamp")
  }
  const risks = [...new Set([...plan.matchAll(/\brisk: "(\w+)"|^ +"(\w+)" => (?:false|approved),$/gmu)].map(match => match[1] ?? match[2]))].sort()
  const written = JSON.parse(need(/const PTY_RISKS: ReadonlySet<string> = new Set\((\[[^\]]+\])\)/u.exec(schema), "risk guard")[1])
  need(plan.includes("match self.risk {") && risks.join() === written.sort().join(), "risks")
  const invocation = projected.properties.invocation
  const args = "ReadonlyArray<" + typeOf(invocation.properties.args.items) + ">"
  const view = typeOf(projected, { owner: "PtyStamp", invocation: "PtyInvocation", risk: risks.map(risk => JSON.stringify(risk)).join(" | ") })
  const sessionTypes = { owner: "PtyStamp", shell: "typeof ptyShells[number]", totalDrops: "PtyDrops" }
  return { signatures, lines: [
    "const ptyLifecycleLimits = " + JSON.stringify(limits) + " as const",
    "const ptyInvocations = " + JSON.stringify(invocations) + " as const",
    "const ptyShells = " + JSON.stringify(shells) + " as const",
    "const ptyLifecycleErrors = " + JSON.stringify(failures) + " as const",
    "const ptyOrderingReason = " + JSON.stringify(ordering.properties.reason.const),
    "const ptyDirectoryKeys = " + JSON.stringify(keysByRow) + " as const",
    "type PtyStamp = PtyOwner & (" + typeOf(stamp) + ")",
    "export type PtyInvocation = Readonly<" + typeOf(invocation, { args, executable: 'typeof ptyInvocations[keyof typeof ptyInvocations]["executable"]' }) + ">",
    "export type PtySpawnPlan = Readonly<" + view + ">",
    "type PtyPlanAnswer = " + answer(planned, { plan: "PtySpawnPlan" }),
    "type PtyStartAnswer = " + answer(started, { owner: "PtyStamp" },
      "PtyControlFailure | " + typeOf(ordering) + " | " + typeOf(failure, { error: "typeof ptyLifecycleErrors[number]" })),
    "type PtyLive = " + typeOf(live, sessionTypes),
    "type PtyEnded = " + typeOf(ended, sessionTypes),
    "type PtySession = Pick<PtyLive, keyof PtyLive & keyof PtyEnded>",
    "type PtyListAnswer = " + answer(list, { sessions: "PtyLive[]", ended: "PtyEnded[]" }),
    ...adapter,
  ] }
}

const adapter = String.raw`
export type DesktopPtyLifecycle = {
  plan(request: DesktopHostArgs<"pty_plan">["request"]): Promise<DesktopHostResult<"pty_plan">>
  /** The Studio can withdraw a start. Only the host's retained plan can authorize one. */
  start(request: DesktopHostArgs<"pty_start">["request"] & { approved?: false }): Promise<DesktopHostResult<"pty_start">>
  list(): Promise<DesktopHostResult<"pty_list">>
}
export type NativePtyLifecycle = {
  [K in keyof DesktopPtyLifecycle]: (...args: Parameters<DesktopPtyLifecycle[K]>) => Promise<unknown>
}

function ptyText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !value.includes("\0")
}

function readPtySession(row: Readonly<Record<string, unknown>>): PtySession | null {
  const { sessionId, pid, owner, cwd, workspaceRoot, workspaceId, startedAt, producedBytes, redactedSpans } = row
  const shell = ptyShells.find(name => name === row.shell)
  const totalDrops = readPtyDrops(row.totalDrops)
  if (!validPtySession(sessionId) || !ptyCount(pid) || pid > 0xffff_ffff || !shell || !isPtyOwner(owner) ||
    !ptyText(cwd, ptyLifecycleLimits.path) ||
    (!(workspaceRoot === "" && workspaceId === null) && !ptyText(workspaceRoot, ptyLifecycleLimits.path)) ||
    (workspaceId !== null && !ptyText(workspaceId, ptyLifecycleLimits.project)) || !ptyInstant(startedAt) ||
    !ptyCount(producedBytes) || !totalDrops || !ptyCount(redactedSpans) || !readExactSerializableArray(row.nativeOperationResults, 0)) return null
  return { sessionId, pid, owner, shell, cwd, workspaceRoot, workspaceId, startedAt, producedBytes, totalDrops, redactedSpans,
    nativeOperationResults: [] }
}

function readPtyDirectory(raw: unknown): PtyListAnswer {
  const envelope = readExactSerializableRecordOrNull(raw, ptyDirectoryKeys.list)
  if (envelope?.ok !== true || envelope.supportsBoundedReplay !== true) return ptyRefusalOrInvalid(raw)
  // Rust bounds ended records only. Never truncate a live directory.
  const current = readExactSerializableArray(envelope.sessions, Number.MAX_SAFE_INTEGER)
  const previous = readExactSerializableArray(envelope.ended, ptyLifecycleLimits.ended)
  const invalid = ptyFailure(ptyControlCodes.invalid)
  if (!current || !previous) return invalid
  const sessions: PtyLive[] = [], ended: PtyEnded[] = []
  const ids = new Set<string>()
  for (const value of current) {
    const row = readExactSerializableRecordOrNull(value, ptyDirectoryKeys.live)
    if (!row) return invalid
    const base = readPtySession(row)
    const { scrollbackBytes, retainedFromOffset, redactionFailedBytes } = row
    if (!base || ids.has(base.sessionId) || !ptyCount(scrollbackBytes) || !ptyCount(retainedFromOffset) ||
      scrollbackBytes !== base.producedBytes - retainedFromOffset || !ptyCount(redactionFailedBytes) ||
      !readExactSerializableArray(row.redactionFingerprints, 0)) return invalid
    ids.add(base.sessionId)
    sessions.push({ ...base, scrollbackBytes, retainedFromOffset, redactionFingerprints: [], redactionFailedBytes })
  }
  for (const value of previous) {
    const row = readExactSerializableRecordOrNull(value, ptyDirectoryKeys.ended)
    if (!row) return invalid
    const base = readPtySession(row)
    const { endedAt, exitCode, closedByUser } = row
    if (!base || ids.has(base.sessionId) || row.state !== "ended" || row.signal !== null ||
      (endedAt !== null && !ptyInstant(endedAt)) || typeof closedByUser !== "boolean" ||
      (exitCode !== null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)))) return invalid
    ids.add(base.sessionId)
    ended.push({ ...base, state: "ended", endedAt, exitCode, signal: null, closedByUser })
  }
  return { ok: true, sessions, ended, supportsBoundedReplay: true }
}

// Studio can pass shell: undefined. Omit optional undefined keys as the
// JSON bridge does, without evaluating accessors or hiding unexpected keys.
function ptyOptions(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== "object") return null
  try {
    const own = Object.keys(value)
    if (own.some(key => !keys.includes(key))) return null
    const row = readExactSerializableRecordOrNull(value, own)
    return row && Object.fromEntries(Object.entries(row).filter(([, entry]) => entry !== undefined))
  } catch {
    return null
  }
}

// Check only paths whose lexical result is known to the renderer. Home,
// relative and device paths depend on the host. Rust owns admission.
function matchesPtyPath(requested: string, actual: string, unix: boolean): boolean {
  const path = requested.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
  if (unix ? !path.startsWith("/") : !/^[A-Za-z]:[\\/]/u.test(path)) return true
  const absolute = unix ? path : path.replaceAll("\\", "/")
  const root = unix ? "/" : absolute.slice(0, 3)
  const segments: string[] = []
  for (const part of absolute.slice(root.length).split("/")) {
    if (!part || part === ".") continue
    if (part === "..") segments.pop()
    else segments.push(part)
  }
  return root + segments.join("/") === (unix ? actual : actual.replaceAll("\\", "/"))
}

function matchesPtyPlan(plan: unknown, request: DesktopHostArgs<"pty_plan">["request"]): plan is PtySpawnPlan {
  if (!isPtySpawnPlan(plan) || plan.owner.kind !== "user") return false
  const expected = ptyInvocations[plan.shell]
  if (!expected || expected.executable !== plan.invocation.executable || expected.args.length !== plan.invocation.args.length ||
    !expected.args.every((arg, index) => arg === plan.invocation.args[index])) return false
  if (plan.risk === "blocked") return plan.cols === 0 && plan.rows === 0 && plan.reason !== null
  const unix = plan.shell === "bash" || plan.shell === "zsh"
  if (!matchesPtyPath(request.workspaceRoot, plan.workspaceRoot, unix)) return false
  if (request.cwd && /\P{White_Space}/u.test(request.cwd)) {
    if (!matchesPtyPath(request.cwd, plan.cwd, unix)) return false
  } else if (plan.cwd !== plan.workspaceRoot) return false
  const limits = ptyControlLimits
  return plan.risk === "allow" && plan.reason === null && (!request.shell || plan.shell === request.shell) &&
    plan.cols === Math.min(limits.maxCols, Math.max(limits.minCols, request.cols ?? ptyLifecycleLimits.cols)) &&
    plan.rows === Math.min(limits.maxRows, Math.max(limits.minRows, request.rows ?? ptyLifecycleLimits.rows))
}

function ptyNames(value: unknown): string[] | null {
  const entries = readExactSerializableArray(value, Number.MAX_SAFE_INTEGER)
  if (!entries) return null
  const names: string[] = []
  for (const name of entries) {
    if (typeof name !== "string" || !name || name.includes("\0")) return null
    names.push(name)
  }
  return names
}

function readPtyStart(raw: unknown, sessionId: string, cancelled: boolean): PtyStartAnswer {
  const row = readExactSerializableRecordOrNull(raw, ptyDirectoryKeys.start)
  if (row?.ok !== true) {
    const ordering = readExactSerializableRecordOrNull(raw, ptyDirectoryKeys.ordering)
    if (ordering?.ok === false && ordering.error === ptyControlCodes.start &&
      ordering.message === null && ordering.reason === ptyOrderingReason) {
      return { ok: false, error: ptyControlCodes.start, reason: ptyOrderingReason, message: null }
    }
    const refusal = readExactSerializableRecordOrNull(raw, ptyControlKeys.failure)
    if (refusal?.ok === false && refusal.message === null) {
      for (const error of ptyLifecycleErrors) if (error === refusal.error) return { ok: false, error, message: null }
    }
    return ptyRefusalOrInvalid(raw)
  }
  const { pid, startedAt, owner } = row
  const receipt = readExactSerializableRecordOrNull(row.environment, ptyDirectoryKeys.environment)
  const allowedNames = ptyNames(receipt?.allowedNames), refusedNames = ptyNames(receipt?.refusedNames)
  if (cancelled || row.sessionId !== sessionId || !ptyCount(pid) || pid > 0xffff_ffff || !ptyInstant(startedAt) ||
    !isPtyOwner(owner) || owner.kind !== "user" || !receipt || !allowedNames || !refusedNames ||
    !ptyCount(receipt.withheldCount)) return ptyFailure(ptyControlCodes.invalid)
  return { ok: true, sessionId, pid, startedAt, owner, environment: { allowedNames, refusedNames, withheldCount: receipt.withheldCount } }
}

export function createDesktopPtyLifecycle(api: NativePtyLifecycle): DesktopPtyLifecycle {
  return {
    async list() {
      return readPtyDirectory(await api.list())
    },
    async plan(input): Promise<PtyPlanAnswer> {
      const request = ptyOptions(input, ptyDirectoryKeys.planInput)
      if (!isPtyPlanRequest(request) || !ptyText(request.workspaceRoot, ptyLifecycleLimits.path) ||
        (request.workspaceId !== undefined && !ptyText(request.workspaceId, ptyLifecycleLimits.project)) ||
        (request.cwd !== undefined && !ptyText(request.cwd, ptyLifecycleLimits.path))) return ptyFailure(ptyControlCodes.input)
      const raw = await api.plan(request)
      const row = readExactSerializableRecordOrNull(raw, ptyDirectoryKeys.plan)
      if (row?.ok !== true || !validPtySession(row.sessionId) || !matchesPtyPlan(row.plan, request)) return ptyRefusalOrInvalid(raw)
      return { ok: true, sessionId: row.sessionId, plan: row.plan }
    },
    async start(input) {
      const request = ptyOptions(input, ptyDirectoryKeys.startInput)
      if (!isPtyStartRequest(request) || request.approved === true) return ptyFailure(ptyControlCodes.input)
      const { approved, ...rest } = request
      return readPtyStart(await api.start(approved === false ? { ...rest, approved: false } : rest), rest.sessionId, approved === false)
    },
  }
}`.split("\n")
