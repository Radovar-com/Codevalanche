// Compile the actual non-test route guard against one changed input at a time.
// The preceding Cargo export tests exercise the real declaration bodies. Here
// the structs are real and their initializers are isolated. No checkout file is changed.
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"
import { messageOperations } from "./message-operations.mjs"
import { getEnvironment } from "../../lib/config/environment.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const http = "desktop/native/rust/codevalanche-agent-runtime/src/http/"
const defaultRouteDefinition = resolve(root, "desktop/native/rust/codevalanche-projects/src/route_definition.rs")
const defaultGuard = resolve(root, http + "runs/action_routes.rs")
const defaultOwnerEntries = resolve(root, http + "runs/message_owner_entries.rs")
const defaultMessageContract = resolve(root, http + "runs/message_contract.rs")
const defaultActionContract = resolve(root, http + "runs/action_contract.rs")
const defaultRead = file => readFileSync(resolve(root, file), "utf8").replaceAll("\r", "")
const names = ["approve", "cancel", "question"]
const messageParts = ["errors", "limits", "deadlines"]
const policyFields = ["request", "response", "errors", "limits", "deadlines", "values"]
const validMessageMutations = new Set(["untyped", "placeholder", "duplicate", "method", "path", "action", ...messageParts])
const REGISTRY_START = "CV_MESSAGE_OWNERS_START\n"
const REGISTRY_END = "\nCV_MESSAGE_OWNERS_END"
const rustIdent = /^[A-Za-z_][A-Za-z0-9_]*$/u

function isAbortSummary(row) {
  return row.level === "error" &&
    row.code === null &&
    Array.isArray(row.spans) &&
    row.spans.length === 0 &&
    /^aborting due to (?:\d+ )?previous errors?(?:; .*)?$/u.test(row.message)
}

function runRustc(args, input) {
  const result = spawnSync("rustc", args, {
    cwd: root,
    env: getEnvironment(),
    input,
    windowsHide: true,
    stdio: ["pipe", "ignore", "pipe"],
  })
  if (result.error || result.signal) throw result.error ?? Error("Interrupted compiler")
  const diagnostics = result.stderr.toString().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
  return { status: result.status, diagnostics }
}

// Expand the shared `owners!` invocation from `message_owner_entries.rs` through
// rustc with a metadata-only macro expansion. No custom cfg, no lint allow, no
// binary execution, and no dependence on whitespace, comments, or entry order.
export function readMessageOwners(entriesPath = defaultOwnerEntries) {
  const normalized = resolve(entriesPath).replaceAll("\\", "/")
  const input = [
    "macro_rules! owners {",
    "    (typed { $($name:literal => $typed:path),+ $(,)? }) => {",
    "        compile_error!(concat!(",
    '            "CV_MESSAGE_OWNERS_START\\n",',
    '            $($name, "\\t", stringify!($typed), "\\n",)+',
    '            "CV_MESSAGE_OWNERS_END"',
    "        ));",
    "    };",
    "}",
    "include!(" + JSON.stringify(normalized) + ");",
  ].join("\n") + "\n"
  const { status, diagnostics } = runRustc([
    "--crate-name", "agent_route_registry",
    "--edition=2021",
    "--crate-type=lib",
    "--error-format=json",
    "--emit=metadata",
    "-o", "-",
    "-",
  ], input)
  const abortSummaries = diagnostics.filter(isAbortSummary)
  const singleAbort = abortSummaries.length === 0 || (
    abortSummaries.length === 1 &&
    /^aborting due to (?:1 )?previous error(?:; .*)?$/u.test(abortSummaries[0].message)
  )
  const errors = diagnostics.filter(row => row.level === "error" && !isAbortSummary(row))
  const marker = errors.find(row =>
    row.code === null &&
    Array.isArray(row.spans) &&
    row.spans.length > 0 &&
    row.message.startsWith(REGISTRY_START) &&
    row.message.endsWith(REGISTRY_END))
  if (status !== 1 || !singleAbort || errors.length !== 1 || !marker) {
    throw Error("Failed to read message owners from Rust: " +
      JSON.stringify(errors.map(row => [row.code?.code ?? null, row.message])))
  }
  const body = marker.message.slice(REGISTRY_START.length, -REGISTRY_END.length)
  const lines = body.length === 0 ? [] : body.split("\n")
  const entries = lines.map(line => {
    const columns = line.split("\t")
    if (columns.length !== 2) throw Error("Invalid message owner declaration: " + line)
    const [id, rawPath] = columns
    const segments = rawPath.split("::").map(part => part.trim())
    if (!id || segments.length < 2 || segments.at(-1) !== "operation_contract" ||
        segments.some(part => !rustIdent.test(part))) {
      throw Error("Invalid message owner declaration: " + line)
    }
    const moduleParts = segments.slice(0, -1)
    return { id, modulePath: moduleParts.join("::") + "::", moduleParts }
  })
  if (entries.length !== 24 ||
      new Set(entries.map(entry => entry.id)).size !== 24 ||
      new Set(entries.map(entry => entry.modulePath)).size !== 24) {
    throw Error("Missing typed message declarations")
  }
  return entries
}

export function createRouteBuildProbe(options = {}) {
  const read = options.readFile ?? defaultRead
  const log = options.log === undefined ? line => console.log(line) : options.log
  const routeDefinitionPath = resolve(options.routeDefinitionPath ?? defaultRouteDefinition).replaceAll("\\", "/")
  const ownerEntriesPath = resolve(options.ownerEntriesPath ?? defaultOwnerEntries)
  const guardPath = resolve(options.guardPath ?? defaultGuard).replaceAll("\\", "/")
  const messageContractPath = resolve(options.messageContractPath ?? defaultMessageContract).replaceAll("\\", "/")
  const actionContractPath = resolve(options.actionContractPath ?? defaultActionContract).replaceAll("\\", "/")
  const routes = options.routesSource ?? read(http + "bindings.rs")
  const typed = readMessageOwners(ownerEntriesPath)
  const operations = messageOperations(read).operations

  function renderOwner(id, mutation) {
    const operation = operations[id]
    if (!operation || !(operation.request || operation.policy.request || operation.method === "GET") ||
        !(operation.response || operation.sse || operation.policy.response) ||
        !messageParts.every(field => operation.policy[field])) {
      throw Error("Incomplete message " + id)
    }
    const { method, path, action } = operation
    const head = { method, path, action }
    const policy = { ...operation.policy }
    if (mutation === "placeholder") {
      head.path = head.path.replace("{runId}", "{runId]")
      if (head.path === operation.path) throw Error("No-op placeholder mutation for " + id)
    }
    if (mutation === "duplicate") {
      head.path = operations["runs.read"].path.replace("{runId}", "[runId]")
      if (head.path === operations["runs.read"].path) throw Error("No alternate placeholder")
    }
    if (messageParts.includes(mutation)) delete policy[mutation]
    if (Object.hasOwn(head, mutation)) head[mutation] += "_other"
    if (mutation === "untyped") return "pub const fn operation_contract() -> crate::Value { crate::Value }"
    // Preserve the actual envelope variant. The isolated compiler uses a stub
    // json! macro so no payload construction or external dependency is needed.
    const spec = JSON.stringify({ ...operation, ...head, policy })
    return "use crate::Value; pub const fn operation_contract() -> crate::http::runs::message_contract::Message { " +
      "crate::http::runs::message_contract::declare!(" + spec + ") }"
  }

  function declaredOwner(id, mutation) {
    if (mutation !== undefined && !validMessageMutations.has(mutation)) {
      throw Error("No-op unknown message mutation " + mutation + " for " + id)
    }
    const rendered = renderOwner(id, mutation)
    if (mutation !== undefined && rendered === renderOwner(id)) {
      throw Error("No-op message mutation " + mutation + " for " + id)
    }
    return rendered
  }

  function mutateRoutes(label, source, transform) {
    const changed = transform(source)
    if (changed === source) throw Error("No-op route mutation " + label)
    return changed
  }

  function fixture(table, missing, untyped, omitted, mutation, target) {
    const tree = {}
    function put(parts, source) {
      const leaf = parts.pop()
      let node = tree
      for (const part of parts) node = node[part] ??= {}
      node[leaf] = source
    }
    function modules(node) {
      return Object.entries(node).map(([name, body]) =>
        typeof body === "string" ? body : "pub mod " + name + " {\n" + modules(body) + "\n}").join("\n")
    }
    const callback = "pub fn operation_contract() -> crate::Value { crate::Value }"
    for (const entry of typed) {
      put(["http", ...entry.moduleParts, "decl"], declaredOwner(entry.id, entry.id === target ? mutation : undefined))
    }
    for (const name of names) {
      const policy = policyFields.filter(field => name !== "approve" || field !== omitted)
        .map(field => field + (field === "errors" ? ": Vec::new()" : ": crate::Value")).join(", ")
      const owner = [
        "use super::action_contract::{ActionContract, ActionPolicy};",
        "pub(super) fn operation_contract() -> ActionContract {",
        "  ActionContract { route: super::action_routes::" + name.toUpperCase() + ",",
        "    native_schema: None, wire_request: crate::Value, required: crate::Value,",
        "    wire_response: crate::Value, browser: None, policy: ActionPolicy { " + policy + " } }",
        "}",
      ].join("\n")
      put(["http", "runs", name, "decl"], name === missing ? "" : name === untyped ? callback : owner)
    }
    put(["http", "routes", "table"], "include!(" + JSON.stringify(routeDefinitionPath) + ");\n" + table)
    put(["http", "runs", "message"], "#[path = " + JSON.stringify(messageContractPath) + "] pub(in crate::http) mod message_contract;")
    put(["http", "runs", "contract"], "#[path = " + JSON.stringify(actionContractPath) + "] mod action_contract;")
    put(["http", "runs", "guard"], "#[path = " + JSON.stringify(guardPath) + "] mod action_routes;")
    return "extern crate self as serde_json;\npub struct Value;\nmacro_rules! json { ($value:tt) => { crate::Value } }\n" + modules(tree)
  }

  function probe(label, table, missing, untyped, omitted, mutation, target = "workspaces.close") {
    if (label !== "control") {
      if (!missing && !untyped && !omitted && !mutation && table === routes) {
        throw Error("No-op route probe " + label)
      }
      if (missing && !names.includes(missing)) throw Error("No-op missing owner probe " + label)
      if (untyped && !names.includes(untyped)) throw Error("No-op untyped owner probe " + label)
      if (omitted && !policyFields.includes(omitted)) throw Error("No-op policy probe " + label)
      if (mutation && !typed.some(entry => entry.id === target)) {
        throw Error("No-op message target probe " + label)
      }
    }
    const expected = omitted ? "E0063" : untyped || mutation === "untyped" ? "E0308" : missing ? "E0425" : label === "control" ? null : "E0080"
    const input = fixture(table, missing, untyped, omitted, mutation, target)
    const { status, diagnostics } = runRustc(["--crate-name", "agent_route_probe", "--edition=2021", "--crate-type=lib",
      "--error-format=json", "--emit=metadata", "-o", "-", "-"], input)
    const errors = diagnostics.filter(row => row.level === "error" && row.code)
    const valid = expected === null ? status === 0 : status === 1 &&
      errors.length === 1 && errors[0].code.code === expected &&
      (omitted ? errors[0].message.includes(omitted) && errors[0].message.includes("ActionPolicy")
        : mutation === "untyped" ? errors[0].rendered?.includes("Message") && errors[0].rendered?.includes("Value")
        : mutation === "placeholder" ? errors[0].message.includes("Unbalanced route placeholder")
        : mutation === "duplicate" ? errors[0].message.includes("Duplicate message declaration")
        : mutation ? errors[0].message.includes(messageParts.includes(mutation) ? "Missing message error, limit or deadline policy"
          : "Message declaration does not match exactly one native route")
        : untyped ? errors[0].rendered?.includes("ActionContract") && errors[0].rendered?.includes("Value")
        : missing ? errors[0].message.includes("operation_contract") && errors[0].message.includes(missing)
        : errors[0].message.includes("Agent route declaration missing or native method, path or action changed"))
    if (!valid) throw Error("Unexpected route compiler result " + label + ": " +
      JSON.stringify(errors.map(row => [row.code.code, row.message])))
    const result = { label, status, diagnostic: expected }
    if (log) log(JSON.stringify(result))
    return result
  }

  function runAll() {
    const results = []
    const run = (...args) => results.push(probe(...args))
    run("control", routes)
    run("undeclared", mutateRoutes("undeclared", routes, source => source.replace(/\];\s*$/u,
      '    RouteDefinition { path: "/api/codevalanche-desktop/agent/runs/[runId]/undeclared", methods: &[("POST", "agent.run")] },\n];')))
    run("replaced", mutateRoutes("replaced", routes, source => source.replace("/[runId]/effort", "/[runId]/undeclared")))
    for (const name of names) {
      run("changed-" + name, mutateRoutes("changed-" + name, routes, source => source.replace("/[runId]/" + name + '"', '/[runId]/undeclared"')))
      run("missing-" + name, routes, name)
    }
    for (const name of names) results.push(probe("untyped-" + name, routes, null, name))
    for (const field of policyFields) results.push(probe("missing-policy-" + field, routes, null, null, field))
    for (const change of ["untyped", "method", "path", "action", ...messageParts]) {
      run("message-" + change, routes, null, null, null, change)
    }
    for (const [id, change] of [
      ["runs.recoveryState", "errors"], ["runs.read", "untyped"], ["runs.running", "path"],
      ["live.stream", "action"], ["live.stream", "deadlines"],
      ["runs.events.detail", "path"], ["runs.events.detail", "errors"], ["runs.events.detail", "untyped"],
      ["runs.events", "limits"], ["runs.observe", "deadlines"], ["runs.execute.stream", "action"],
    ]) {
      run("message-" + id + "-" + change, routes, null, null, null, change, id)
    }
    results.push(probe("message-duplicate", routes, null, null, null, "duplicate", "runs.events"))
    results.push(probe("message-placeholder", routes, null, null, null, "placeholder", "runs.events"))
    run("message-runs.request-path", routes, null, null, null, "path", "runs.request")
    run("message-runs.list-action", routes, null, null, null, "action", "runs.list")
    run("message-promptQueue.tick-errors", routes, null, null, null, "errors", "promptQueue.tick")
    run("message-runs.queuedSteer-limits", routes, null, null, null, "limits", "runs.queuedSteer")
    run("message-chatAttachments.read-deadlines", routes, null, null, null, "deadlines", "chatAttachments.read")
    run("message-chatAttachments.upload-untyped", routes, null, null, null, "untyped", "chatAttachments.upload")
    run("message-promptQueue.read-path", routes, null, null, null, "path", "promptQueue.read")
    run("message-promptQueue.intent-untyped", routes, null, null, null, "untyped", "promptQueue.intent")
    return results
  }

  return { typed, routes, operations, fixture, probe, runAll }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createRouteBuildProbe().runAll()
}
