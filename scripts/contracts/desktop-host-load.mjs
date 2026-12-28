// DesktopHost sends a Value so Rust can return its structured refusal also on
// malformed input. Project the closed request checks and the Serde sample here.
import { shellReply } from "./desktop-host-shell-replies.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"

const native = "desktop/src-tauri/src/"
const context = "Host load"
const need = (condition, name) => {
  if (!condition) throw new Error(context + ": " + name)
  return condition
}
const positive = (source, name) => {
  const { value } = readRustConstant(source, name)
  need(Number.isSafeInteger(value) && value > 0, name)
  return value
}
const typeName = name => name.startsWith("HostLoad") ? name : "HostLoad" + name

// Emit predicates from the same fields as the types. Option fields are always
// present and nullable. Reject unhandled Serde attributes instead of guessing.
function snapshotContract(source, version) {
  const lines = []
  const types = new Set()
  const max = positive(source, "HEAVIEST_MAX")
  const data = stripRustComments(source).split("#[cfg(test)]")[0].replace(/^[ \t]*\n/gmu, "")
  const enums = /^#\[derive\([^\n]*\bSerialize\b[^\n]*\)\]\n#\[serde\(rename_all = "camelCase"\)\]\npub enum (\w+) \{([^}]+)\}/gmu
  for (const [, name, body] of data.matchAll(enums)) {
    const variants = body.replace("#[default]", "").trim().split(",").map(value => value.trim()).filter(Boolean)
    need(variants.length && variants.every(value => /^[A-Z]\w*$/u.test(value)) && new Set(variants).size === variants.length, name)
    const members = variants.map(value => JSON.stringify(value[0].toLowerCase() + value.slice(1)))
    const type = typeName(name)
    lines.push("export type " + type + " = " + members.join(" | "),
      "function is" + type + "(value: unknown): value is " + type + " {",
      "  return " + members.map(member => "value === " + member).join(" || "), "}")
    types.add(name)
  }
  const structs = [...data.matchAll(/^pub struct (\w+) \{/gmu)].map(match => match[1])
  for (const name of structs) types.add(name)
  need(types.has("HostLoadSnapshot"), "missing snapshot")
  function renderType(rust) {
    if (types.has(rust)) return [typeName(rust), key => "is" + typeName(rust) + "(" + key + ")"]
    if (rust === "String" || rust === "bool") {
      const type = rust === "String" ? "string" : "boolean"
      return [type, key => "typeof " + key + ' === "' + type + '"']
    }
    if (rust === "f64") return ["number", key => "Number.isFinite(" + key + ")"]
    if (rust === "i64" || rust === "u64") return ["number", key => "isLoadInteger(" + key + ", " + (rust === "u64") + ")"]
    const [, kind, inner] = need(/^(Option|Vec)<(\w+)>$/u.exec(rust), "unmapped field " + rust)
    const [type, check] = renderType(inner)
    if (kind === "Option") return [type + " | null", key => "(" + key + " === null || " + check(key) + ")"]
    return ["ReadonlyArray<" + type + ">", key => "Array.isArray(" + key + ") && " + key + ".every(item => " + check("item") + ")"]
  }
  for (const name of structs) {
    const fields = readSerdeStructFields(data, name, { context, renderType: type => type })
    const type = typeName(name)
    if (name === "HostLoadSnapshot") {
      need(fields.some(([key, raw]) => key === "v" && raw === "u32") &&
        fields.some(([key, raw]) => key === "heaviest" && raw === "Vec<HeavyRun>"), "snapshot version or heaviest")
    }
    const checks = []
    lines.push((["HostLoadCpu", "HostLoadMemory", "HostLoadPressure"].includes(type) ? "" : "export ") + "type " + type + " = {")
    for (const [key, raw] of fields) {
      const [field, check] = name === "HostLoadSnapshot" && key === "v"
        ? [String(version), item => item + " === " + version] : renderType(raw)
      lines.push("  readonly " + key + ": " + field)
      checks.push("    && Object.hasOwn(value, " + JSON.stringify(key) + ") && " + check("value." + key))
      if (name === "HostLoadSnapshot" && key === "heaviest") checks.push("    && value.heaviest.length <= " + max)
    }
    lines.push("}", "function is" + type + "(value: unknown): value is " + type + " {", "  return isLoadObject(value)", ...checks, "}")
  }
  return lines
}

// Read the Rust request cases. A nullable request, an omitted field and an
// explicit null id are three different wire values. Only watch accepts all three.
function requests(source) {
  const cases = need(/pub fn validate_request\([^]*?match action \{([^]*?)\n    \}/u.exec(source), "requests")[1]
  const nullable = new Set([...cases.matchAll(/"(\w+)" if request\.is_null\(\) => Ok\(None\),/gu)].map(match => match[1]))
  const objects = new Map()
  const shape = /"(\w+)" => (match )?watcher_id\(exact_object\(request, &\[([^\]]*)\], &\[([^\]]*)\], REQUEST_INVALID\)\?\.get\("(\w+)"\)\)/gu
  for (const [, method, checked, required, optional, key] of cases.matchAll(shape)) {
    need(key === "watcherId" && !objects.has(method), "request field " + method)
    const field = JSON.stringify(key)
    const strict = required === field && !optional && checked && cases.includes("None => Err(Refusal(REQUEST_INVALID))")
    const loose = !required && optional === field && !checked
    need(strict || loose, "request shape " + method)
    objects.set(method, "{ " + key + (strict ? ": string" : "?: string | null") + " }")
  }
  need(nullable.size === 2 && nullable.has("watch") && nullable.has("snapshot") &&
    objects.size === 2 && objects.has("watch") && objects.has("unwatch"), "request cases")
  return method => [objects.get(method), nullable.has(method) ? "null" : null].filter(Boolean).join(" | ")
}

function replies(read, source) {
  const cases = source.split("let service = crate::host_load::service();")[1]?.split("\n}")[0]?.replace(/\s+/gu, " ")
  need(cases?.includes('"watch" => { let id = id.unwrap_or_else(new_watcher_id); service.watch(&format!("{STUDIO_PREFIX}{id}"), crate::host_load::STUDIO_LEASE); Watch::send(Watching { ok: Flag, watcher_id: id, snapshot: service.latest() }) }') &&
    cases.includes('"unwatch" => { if let Some(id) = id { service.unwatch(&format!("{STUDIO_PREFIX}{id}")); } Unwatch::send(Ack { ok: Flag }) }') &&
    cases.endsWith('_ => Snapshot::send(Sample { ok: Flag, snapshot: service.latest() }), }'), "response writers")
  return new Map(["Watch", "Unwatch", "Snapshot"].map(name =>
    [name.toLowerCase(), shellReply(read, name, "typeof hostLoadErrors[number]")]))
}

export function hostLoadContract(read, bridge) {
  const source = stripRustComments(read(native + "commands/host_load.rs")).split("#[cfg(test)]")[0]
  const service = read(native + "host_load.rs")
  const snapshot = read("desktop/native/rust/codevalanche-host-load/src/snapshot.rs")
  const version = positive(snapshot, "HOST_LOAD_SNAPSHOT_VERSION")
  const event = readRustConstant(service, "HOST_LOAD_EVENT").value
  const lease = positive(service, "STUDIO_LEASE")
  const limit = positive(source, "MAX_WATCHER_ID")
  const errors = ["REQUEST_INVALID", "UNAUTHORIZED"].map(name => readRustConstant(source, name).value)
  need(bridge.includes("subscribe('" + event + "', callback") && bridge.includes("payload.v === " + version + " ? payload"), "event")
  need(source.includes("crate::host_load::STUDIO_LEASE") && lease >= 3, "lease")
  need(source.includes("match validate_request(action, request)") && source.includes("let denied = Refused::new(refusal.code());") &&
    source.includes("None | Some(Value::Null) => Ok(None)") && source.includes("!id.is_empty()") &&
    source.includes("id.len() <= MAX_WATCHER_ID") &&
    source.includes("id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))"), "watcher id")
  const sampling = file => stripRustComments(read("desktop/native/rust/codevalanche-host-load/src/" + file + ".rs")).split("#[cfg(test)]")[0]
  need(sampling("sampler").includes("pub fn latest(&self) -> Option<HostLoadSnapshot>") &&
    sampling("model").includes("v: HOST_LOAD_SNAPSHOT_VERSION,") && sampling("attribution").includes("runs.truncate(HEAVIEST_MAX)"),
    "snapshot producer")
  const request = requests(source)
  const result = replies(read, source)
  const signatures = new Map()
  const commands = readRustConstant(source, "HOST_LOAD_COMMANDS").value
  const calls = new Map([
    ["snapshot", "() => noArgs('host_load_snapshot')"],
    ["watch", "(watcherId) => call('host_load_watch', watcherId ? { watcherId } : null)"],
    ["unwatch", "(watcherId) => call('host_load_unwatch', { watcherId })"],
  ])
  need(commands.length === calls.size, "command count")
  for (const command of commands) {
    const method = command.replace(/^host_load_/u, "")
    const body = source.split("pub async fn " + command + "(")[1]?.split("\n}")[0]
    need(body?.includes('Ok(answer("' + method + '", &request))') && body.includes(method[0].toUpperCase() + method.slice(1) + "::send(Refused::new(UNAUTHORIZED))"), command)
    need(calls.has(method) && bridge.includes(method + ": " + calls.get(method)), "adapter " + command)
    signatures.set(command, { request: need(request(method), "request " + method), result: need(result.get(method), "result " + method) })
  }

  return { signatures, lines: [
    "export const HOST_LOAD_EVENT = " + JSON.stringify(event),
    "export const HOST_LOAD_LEASE_MS = " + lease,
    "const hostLoadWatcherLimit = " + limit,
    "const hostLoadErrors = " + JSON.stringify(errors) + " as const",
    ...snapshotContract(snapshot, version),
    ...adapter,
  ] }
}

const adapter = `
function isLoadObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function isLoadInteger(value: unknown, unsigned: boolean) {
  return typeof value === "number" && Number.isSafeInteger(value) && (!unsigned || value >= 0)
}
export function parseHostLoadSnapshot(value: unknown): HostLoadSnapshot | null {
  return isHostLoadSnapshot(value) ? value : null
}
function isWatcherId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= hostLoadWatcherLimit && !/[^A-Za-z0-9_-]/u.test(value)
}
type LoadCommand = "host_load_watch" | "host_load_unwatch" | "host_load_snapshot"
type HostLoadId = DesktopHostArgs<"host_load_unwatch">["request"]["watcherId"]
export type HostLoadBridge = {
  readonly watch: (watcherId?: HostLoadId) => Promise<unknown>
  readonly unwatch: (watcherId: HostLoadId) => Promise<unknown>
  readonly snapshot: () => Promise<unknown>
}

export function isHostLoadRequest<K extends LoadCommand>(command: K, value: unknown): value is DesktopHostArgs<K>["request"] {
  if (value === null) return command === "host_load_watch" || command === "host_load_snapshot"
  if (command === "host_load_snapshot" || !isLoadObject(value) || Object.keys(value).some(key => key !== "watcherId")) return false
  if (!Object.hasOwn(value, "watcherId")) return command === "host_load_watch" && !("watcherId" in value)
  return isWatcherId(value.watcherId) || (command === "host_load_watch" && value.watcherId === null)
}

type LoadCall = { [K in LoadCommand]: [command: K, request: DesktopHostArgs<K>["request"]] }[LoadCommand]
export function invokeHostLoad<K extends LoadCommand>(bridge: HostLoadBridge, command: K,
  request: DesktopHostArgs<K>["request"]): Promise<DesktopHostResult<K> | null>
export async function invokeHostLoad(bridge: HostLoadBridge, ...[command, request]: LoadCall): Promise<DesktopHostResult<LoadCommand> | null> {
  if (!isHostLoadRequest(command, request)) return null
  const reply = command === "host_load_snapshot" ? await bridge.snapshot()
    : command === "host_load_watch" ? await bridge.watch(request?.watcherId ?? undefined) : await bridge.unwatch(request.watcherId)
  if (!isLoadObject(reply) || !Object.hasOwn(reply, "ok")) return null
  if (reply.ok === false && !("watcherId" in reply) && !("snapshot" in reply) && Object.hasOwn(reply, "error")) {
    for (const error of hostLoadErrors) if (reply.error === error) return { ok: false, error }
  }
  if (reply.ok !== true || "error" in reply) return null
  if (command === "host_load_unwatch") return "snapshot" in reply || "watcherId" in reply ? null : { ok: true }
  if (!Object.hasOwn(reply, "snapshot") || (reply.snapshot !== null && !isHostLoadSnapshot(reply.snapshot))) {
    // Release an allocated lease even if its first sample cannot be decoded.
    // On renewal the caller retains its known id for retry and cleanup.
    if (command === "host_load_watch" && !request?.watcherId && Object.hasOwn(reply, "watcherId") && isWatcherId(reply.watcherId)) {
      void invokeHostLoad(bridge, "host_load_unwatch", { watcherId: reply.watcherId }).catch(() => undefined)
    }
    return null
  }
  if (command === "host_load_snapshot") return "watcherId" in reply ? null : { ok: true, snapshot: reply.snapshot }
  if (!Object.hasOwn(reply, "watcherId") || !isWatcherId(reply.watcherId)) return null
  if (request?.watcherId && request.watcherId !== reply.watcherId) return null
  return { ok: true, watcherId: reply.watcherId, snapshot: reply.snapshot }
}`.split("\n")
