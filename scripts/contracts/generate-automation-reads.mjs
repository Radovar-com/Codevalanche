import { isDeepStrictEqual } from "node:util"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stripRustComments } from "./wire-constant-readers.mjs"

export const automationReadsOutput = "lib/generated/contracts/workspace-routes/automation-reads.ts"
const requireWire = (value, label) => {
  if (!value) throw Error("Automation read contract " + label)
  return value
}
const compact = source => source.replace(/"(?:\\.|[^"\\\r\n])*"|\s+/gu, part => part.startsWith('"') ? part : "")
const has = (source, fragment) => requireWire(source.includes(compact(fragment)), fragment)
const camelCase = key => key.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase())

// The fast path reads only the local record! declarations. The release path
// renders the compiled schema independently and requires byte-for-byte parity.
// Every reply is held to its Rust declaration; these are written only for the readers that name them.
const inside = new Set(["Fired", "Skipped", "Retried", "TickError", "Unreadable", "WorkspaceRow"])
const unread = new Set(["CheckedAttempt", "Manual", "Started", "Runs"])

function renderReplies(source, compiled) {
  const records = new Map()
  const primitives = { string: "z.string()", boolean: "z.boolean()", integer: "count", object: "z.looseObject({})" }
  const scalar = new Map([...source.matchAll(/scalar!\((\w+),"(\w+)"\);/gu)]
    .map(([, name, kind]) => [name, requireWire(primitives[kind], kind)]))
  const wire = type => {
    const nested = /^(Vec|Option|Flag)<(.+)>$/u.exec(type)
    if (!nested) return scalar.get(type) ?? requireWire(records.has(type) && type + "Reply", type)
    if (nested[1] === "Flag") return "z.literal(" + nested[2] + ")"
    return nested[1] === "Vec" ? "z.array(" + wire(nested[2]) + ")" : wire(nested[2]) + ".nullable()"
  }
  const add = (name, value) => {
    requireWire(!records.has(name), name)
    records.set(name, value)
  }
  for (const match of source.matchAll(/record!\{(\w+)\{([^{}]+)\}(?:optional\{([^{}]+)\})?\}|variants!\{(\w+)\{([^{}]+)\}\}/gu)) {
    if (match[4]) {
      const branches = match[5].split(",").map(row => wire(requireWire(/^\w+\((\w+)\)$/u.exec(row), row)[1]))
      add(match[4], "z.union([" + branches.join(", ") + "])")
      continue
    }
    const fields = {}
    for (const [part, suffix] of [[match[2], ""], [match[3] ?? "", ".optional()"]]) {
      for (const field of part.split(",").filter(Boolean)) {
        const [, type, key] = requireWire(/^\w+:([\w<>]+)=>"(\w+)"$/u.exec(field), field)
        requireWire(!Object.hasOwn(fields, key), key)
        fields[key] = wire(type) + suffix
      }
    }
    add(match[1], fields)
  }
  has(source, "member(&mut map, ARCHIVE, &self.archive)?")
  const archive = requireWire(/constARCHIVE:&str="(\w+)";/u.exec(source), "beat archive")[1]
  add("Beat", { ...records.get("Tick"), [archive]: wire("Object") })
  records.delete("Tick")
  const lines = descriptors => [...records.keys()].flatMap(name => {
    const shape = requireWire(descriptors.get(name), name)
    if (unread.has(name)) return []
    const start = (inside.has(name) ? "" : "export ") + "const " + name + "Reply = "
    if (typeof shape === "string") return [start + shape]
    return [start + "z.strictObject({", ...Object.entries(shape).map(([key, value]) => "  " + key + ": " + value + ","), "})"]
  })
  const expected = lines(records)
  if (compiled === undefined) return expected

  const actual = new Map()
  const visit = schema => {
    if (schema.anyOf) {
      requireWire(schema.anyOf.length === 2 && schema.anyOf[1].type === "null", "nullable")
      return visit(schema.anyOf[0]) + ".nullable()"
    }
    if (schema.type === "array") return "z.array(" + visit(schema.items) + ")"
    if (typeof schema.const === "boolean") return "z.literal(" + schema.const + ")"
    if (!schema.title) return requireWire(primitives[schema.type], schema.type)
    let shape
    if (schema.oneOf) {
      shape = "z.union([" + schema.oneOf.map(visit).join(", ") + "])"
    } else {
      requireWire(schema.type === "object" && schema.additionalProperties === false, schema.title)
      shape = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) =>
        [key, visit(value) + (schema.required.includes(key) ? "" : ".optional()")]))
    }
    const name = schema.title
    requireWire(records.has(name) && JSON.stringify(shape) === JSON.stringify(records.get(name)), name)
    actual.set(name, shape)
    return name + "Reply"
  }
  visit(compiled.error)
  const routes = [...source.matchAll(/(\w+)\((\w+)\)=>\d+,"([A-Z]+)";/gu)]
  requireWire(routes.length === 10 && compiled.operations.length === routes.length, "operations")
  for (const [index, { name, method, response }] of compiled.operations.entries()) {
    const [, marker, type, verb] = routes[index]
    requireWire(name === marker && verb === method && type === response.title, marker)
    visit(response)
  }
  return lines(actual)
}

// The same operation marker selects the native response and the input.
// Only the request envelope is projected. Domain-specific definition members
// and the decision payload keep their existing readers.
function renderInputs(routes, source, replies, model, compiled) {
  const table = requireWire(/constAUTOMATION_ROUTES:[^=]+=&\[([^\]]+)\]/u.exec(routes), "route table")[1]
  const paths = [...table.matchAll(/\("([^"]+)","([A-Z, ]+)",?\)/gu)]
  const declaration = Object.fromEntries([...source.matchAll(/([A-Z]+):(Text|Switch|Fragment)="(\w+)";/gu)]
    .map(([, symbol, kind, key]) => [symbol, { key, kind }]))
  const view = requireWire(/constOWNERSHIP:&str="(\w+)";/u.exec(source), "ownership view")[1]
  if (compiled) {
    requireWire(isDeepStrictEqual(compiled.fields, declaration) && compiled.ownership === view, "compiled fields")
  }
  const fields = compiled?.fields ?? declaration
  const ownership = compiled?.ownership ?? view
  const names = Object.values(fields).map(field => field.key)
  requireWire(paths.length === 7 && names.length === 8 && new Set(names).size === names.length, "request fields")
  for (const [symbol, kind] of Object.entries({ ROOT: "Text", PROJECT: "Text", FILTER: "Text", VIEW: "Text",
    LIMIT: "Text", RUN: "Text", LATEST: "Switch", DECISION: "Fragment" })) {
    requireWire(fields[symbol]?.kind === kind, symbol)
  }
  const action = requireWire(/fnvalidate_action_body\([\s\S]*?for\(key,max\)in\[\("(\w+)",\d+\),\("(\w+)",\d+\)\]/u.exec(model), "action keys")
  requireWire(fields.ROOT.key === action[1] && fields.RUN.key === action[2], "action text fields")
  has(model, '.get("' + fields.LATEST.key + '").is_some_and(|v| !v.is_boolean())')
  for (const fragment of [
    "input::PROJECT.value(&r.body)", "input::PROJECT.first(&r.query)", "input::ROOT.text(&r.body)",
    "input::ROOT.first(&r.query)", "input::FILTER.first(&r.query)", "input::LIMIT.first(&r.query)",
    "input::ROOT.all(&r.query)", "input::PROJECT.all(&r.query)", "input::DECISION.get(&r.body)",
    "validate_action_body(&r.body)?", "validate_body(&r.body)?",
  ]) has(routes, fragment)
  requireWire(routes.split("nonempty(input::RUN.text(&r.body),error)?").length === 3, "run identity")
  const specs = new Map([...source.matchAll(/(\w+)=>(Body|Query|Empty)\[([A-Z,]*)\]\[([A-Z,]*)\];/gu)]
    .map(([, name, location, required, optional]) => [name, { location, required, optional }]))
  const entries = [...replies.matchAll(/(\w+)\(\w+\)=>(\d+),"([A-Z]+)";/gu)]
  requireWire(entries.length === 10 && specs.size === entries.length, "request operations")
  const output = ["export const automationInputs = {"]
  const bodies = ["export type AutomationBody = {"]
  for (const [index, [, name, route, method]] of entries.entries()) {
    const [, path, allowed] = requireWire(paths[Number(route)], name)
    const { location, required, optional } = requireWire(specs.get(name), name)
    const expected = path.endsWith("/tick") ? "Empty" : ["GET", "DELETE"].includes(method) ? "Query" : "Body"
    requireWire(location === expected && allowed.split(", ").includes(method), name)
    const operation = compiled?.operations[index]
    const keys = {}
    const members = []
    const bind = (list, suffix) => list ? list.split(",").map(symbol => {
      const field = requireWire(fields[symbol], name + "." + symbol)
      requireWire(!Object.hasOwn(keys, symbol), "duplicate input " + name)
      keys[symbol] = field.key
      const type = symbol === "PROJECT" ? "string | null" :
        { Text: "string", Switch: "boolean", Fragment: "unknown" }[field.kind]
      members.push(JSON.stringify(field.key) + suffix + ": " + type)
      return field.key
    }) : []
    const request = { source: location, required: bind(required, ""), optional: bind(optional, "?") }
    if (compiled) {
      requireWire(operation?.name === name && operation.method === method && operation.path === path &&
        isDeepStrictEqual(operation.request, request), "compiled request " + name)
    }
    const routePath = (operation?.path ?? path).replace(":automationId", ":param")
    const row = { path: routePath, method: operation?.method ?? method, keys, ...(name === "Runs" ? { ownership } : {}) }
    output.push("  " + name + ": " + JSON.stringify(row) + ",")
    if (location === "Body") bodies.push("  " + name + ": { " + members.join("; ") + " }")
  }
  return [...output, "} as const", ...bodies, "}"]
}

export function renderAutomationReads(read, compiled) {
  const native = file => stripRustComments(read("desktop/domains/automations/src/" + file + ".rs").replaceAll("\r", ""))
  const routes = compact(native("routes"))
  const replies = compact(native("reply"))
  const runtime = compact(native("runtime"))
  const changes = compact(native("runtime/changes"))
  const projection = compact(native("runtime/projection"))
  const model = native("model")
  const schema = JSON.parse(read("lib/generated/contracts/automation-delivery/schema.json")).definitions
  const values = name => {
    const row = schema[name]
    requireWire(row?.type === "string" && Array.isArray(row.enum) && row.enum.length &&
      row.enum.every(item => typeof item === "string") && new Set(row.enum).size === row.enum.length, name)
    return row.enum
  }
  const writeStatus = requireWire(/constSUCCESS:u16=(\d+);/u.exec(replies), "automation status")
  if (compiled !== undefined) requireWire(compiled.status === Number(writeStatus[1]), "compiled status")
  const retry = requireWire(/run\["attempt"\]=json!\(row\["attempt"\]\.as_u64\(\)\.unwrap_or\((\d+)\)\+(\d+)\)/u.exec(runtime), "retry attempt")
  const checks = [...changes.matchAll(/(?:Some\((?:true|false)\)|None)=>\("([a-z_]+)",CompletionOutcomeV1::\w+\)/gu)].map(match => match[1])
  requireWire(checks.length === 3 && new Set(checks).size === 3, "change check")
  has(changes, 'check: check.into(), attempt: lease.identity.attempt()')
  has(changes, 'run_id: token.into()')
  has(changes, 'self.dispatch_agent(c, w, &g, &lease, run).map(reply::Started::Approved)')
  has(runtime, 'conversation: accepted.conversation_id.map(|id| reply::StoredText(Value::String(id)))')
  has(runtime, 'conversation: source.get("conversationId").cloned().map(reply::StoredText)')
  has(runtime, 'run_id: run_id.into(), already_requested: None')
  has(runtime, 'run_id: run_id.into(), already_requested: Some(already)')
  has(compact(native("runtime/beat_reply")), 'let archive = reply::Object(self.beat.reconcile_archive(c, now)?)')
  has(replies, 'Ok(reply) => (SUCCESS, reply.body(), None)')
  has(replies, 'error: error.wire_error()')
  has(replies, 'Self(run["attempt"].clone())')
  has(replies, 'Self(row.public_view())')
  const probes = [
    'reply::send(&r.path, self.dispatch(&r))',
    'Reply::Create(reply::Saved { ok: Flag, automation: (&a).into() })',
    'Reply::Edit(reply::Saved { ok: Flag, automation: (&edited).into() })',
    'Reply::Delete(reply::Deleted { ok: Flag })',
    'return self.decide_change(&r.context, &w, id, decision, r.now_ms).map(Reply::Run)',
    'Reply::Run(result.without_attempt())',
    'self.cancel(&r.context, &w, id, run, r.now_ms).map(Reply::Cancel)',
    'self.manual(&r.context, &w, id, Some(run), input::LATEST.enabled(&r.body), r.now_ms,).map(Reply::Retry)',
    '"GET" => self.list(&w, r.now_ms).map(Reply::List)',
    'root: w.root.clone(), zone: w.time_zone.clone(), items, health: Object(health)',
    'automation: (&a).into(), schedule_label: schedule_label(&a.trigger)?',
    'next_run_at: next_run(&a, w, now)?.map(iso).transpose()?, running: active.is_some()',
    'if suffix == "/runs" && input::VIEW.first(&r.query) == Some(input::OWNERSHIP)',
    'root: root.into(), ok: Flag, runs, id: named.map(str::to_owned)',
    'reply::Ownership { ok: Flag, workspaces }', 'automation: StoredText(r["automationId"].clone())',
    'filter.is_empty() || v["automationId"] == filter',
    'runs: visible.into_iter().map(Object).collect()',
    'occurrences: notes.unwrap_or_default().into_iter().map(Object).collect()',
    'notes.is_err().then(|| "automation_occurrences_unreadable".to_owned())',
    'n["disposition"] = json!(if n["skipReason"] == "previous_run_running" { "deferred" } else { "skipped" })',
    'health: Object(self.scheduler_health()?), background: Object(self.beat.background_health())',
    'self.beat_reply(&r.context, r.now_ms).map(Reply::Tick)',
  ]
  for (const fragment of probes) has(routes, fragment)
  has(runtime, 'health["runningCount"] = json!(state.leases().count())')
  has(runtime, 'health["runningRunIds"] = json!(state.leases().map(|lease| &lease.run_id).collect::<Vec<_>>())')
  has(runtime, 'health["schedulerAlive"] = json!(!health["lastTickAt"].is_null())')
  has(projection, '{"projectionId":e.projection_id,"authorityId":e.authority_id,"automationId":automation_id,"scheduledForMs":e.scheduled_for_ms,"occurredAtMs":e.occurred_at_ms,"skipReason":e.skip_reason}')
  const delivery = values("DeliveryKindV1").map(key => {
    const variant = camelCase(key).replace(/^./u, letter => letter.toUpperCase())
    return requireWire(new RegExp('DeliveryKindV1::' + variant + '=>"([a-z_]+)"').exec(projection), key)[1]
  })
  const history = requireWire(/\.unwrap_or\((\d+)\)\.clamp\(1,(\d+)\)asusize\}else\{(\d+)\}/u.exec(routes), "history")
  requireWire(history[1] === history[3], "history default")
  const ownership = requireWire(/\.runs\(\)\?\.into_iter\(\)\.take\((\d+)\)\.map/u.exec(routes), "ownership")
  const watch = native("watch")
  const types = new Map([
    ["String", "z.string()"], ["bool", "z.boolean()"], ["u64", "count"],
    ["Value", "z.unknown()"], ["RetryPolicyV1", "RetryWire"], ["MisfirePolicyV1", "MisfireWire"],
    ["Cooldown", "CooldownWire"], ["crate::ChangeWatch", "WatchWire"],
    ["ChangeResult", "WatchResultWire"], ["Resolution", "WatchResolutionWire"],
  ])
  const structure = (source, name, hidden = []) => {
    const fields = requireWire(new RegExp('#\\[serde\\(rename_all = "camelCase"\\)\\]\npub(?:\\(crate\\))? struct ' + name + " \\{\\n([^}]+)\\}", "u").exec(source), name)[1]
    const members = new Map()
    let skip = false
    for (const line of fields.trimEnd().split("\n")) {
      if (/^    #\[serde\(default(?: = "[a-z_]+"|, skip_serializing_if = "Option::is_none")?\)\]$/u.test(line)) {
        skip = line.includes("skip_serializing_if")
        continue
      }
      const match = requireWire(/^    (?:pub(?:\(crate\))? )?(\w+): (?:Option<([\w:]+)>|([\w:]+)),$/u.exec(line), line)
      const type = requireWire(types.get(match[2] ?? match[3]), line)
      members.set(camelCase(match[1]), type + (match[2] ? skip ? ".optional()" : ".nullable()" : ""))
      skip = false
    }
    for (const key of hidden) requireWire(members.delete(key), name + "." + key)
    return [...members].map(([key, type]) => "  " + key + ": " + type + ",")
  }
  const enumeration = (source, name, rename) => {
    const body = requireWire(new RegExp("enum " + name + " \\{([^{}]+)\\}", "u").exec(source), name)
    requireWire(source.slice(0, body.index).replace(/\n(?:pub )?$/u, "").endsWith('#[serde(rename_all = "' + rename + '")]'), name + " names")
    return body[1].split(",").map(part => part.trim()).filter(Boolean).map(part => {
      requireWire(/^[A-Z][A-Za-z]*$/u.test(part), name + "." + part)
      return rename === "snake_case" ? part.replace(/(?!^)([A-Z])/gu, "_$1").toLowerCase() : part[0].toLowerCase() + part.slice(1)
    })
  }
  // The reply hides the members that only the engine compares.
  const view = requireWire(/fn public_view\([^]*?\n    \}/u.exec(watch), "watch view")[0]
  requireWire(view.includes('automation.get_mut("watch")'), "watch view")
  const hidden = [...view.matchAll(/fields\.remove\("(\w+)"\)/gu)].map(match => match[1])
  // The delivery outcomes, and the two words the history writes itself.
  const finished = enumeration(stripRustComments(read("desktop/native/rust/codevalanche-automation-delivery/src/contract.rs").replaceAll("\r", "")), "CompletionOutcomeV1", "snake_case")
  const opened = requireWire(/"startedAt":[^{}]+"outcome":"(\w+)"/u.exec(projection), "opened run")[1]
  const kept = [...projection.matchAll(/row\["outcome"\]=json!\("(\w+)"\)/gu)].map(match => match[1])
  const outcomes = [...new Set([opened, ...finished, ...kept])]
  const lines = [
    "// Generated by scripts/contracts/generate-automation-reads.mjs",
    'import { z } from "zod"',
    "",
    "export const automationWriteStatus = " + writeStatus[1],
    "export const firstRetryAttempt = " + (Number(retry[1]) + Number(retry[2])),
    "export const ChangeCheckWire = z.enum(" + JSON.stringify(checks) + ")",
    "export const ownershipDepth = " + ownership[1],
    "export const historyDefault = " + history[1],
    "export const historyMaximum = " + history[2],
    "const count = z.number().int().nonnegative()",
    "export const TriggerFiredWire = z.enum(" + JSON.stringify(delivery) + ")",
    "export const ScheduleWire = z.enum(" + JSON.stringify(values("SchedulePresetV1")) + ")",
    "export const MisfireWire = z.enum(" + JSON.stringify(values("MisfirePolicyV1")) + ")",
    "export const RetryWire = z.object({",
    "  strategy: z.enum(" + JSON.stringify(values("RetryStrategyV1")) + "),",
    "  maxAttempts: count, baseDelayMs: count, maxDelayMs: count, retryCanceled: z.boolean(),",
    "})",
    "const CooldownWire = z.object({ enabled: z.boolean(), afterConsecutiveFailures: count, cooldownMs: count })",
    "export const RunOutcomeWire = z.enum(" + JSON.stringify(outcomes) + ")",
    "const WatchResolutionWire = z.enum(" + JSON.stringify(enumeration(watch, "Resolution", "camelCase")) + ")",
    "export const WatchResultWire = z.object({", ...structure(watch, "ChangeResult"), "})",
    "export const WatchWire = z.object({", ...structure(watch, "ChangeWatch", hidden), "})",
    "export const AutomationWire = z.object({", ...structure(model, "Automation"), "})",
    ...renderReplies(replies, compiled),
    ...renderInputs(routes, compact(native("request")), replies, compact(model), compiled),
  ]
  has(compact(model), 'pub struct Cooldown { pub enabled: bool, pub after_consecutive_failures: u32, pub cooldown_ms: i64, }')
  for (const key of ["strategy", "maxAttempts", "baseDelayMs", "maxDelayMs", "retryCanceled"]) {
    requireWire(schema.RetryPolicyV1?.required?.includes(key), key)
  }
  return lines.join("\n") + "\n"
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const read = path => readFileSync(path, "utf8").replaceAll("\r", "")
  const compiled = process.argv.includes("--from-stdin") ? JSON.parse(readFileSync(0, "utf8")) : undefined
  const rendered = renderAutomationReads(read, compiled)
  if (process.argv.includes("--write")) writeFileSync(automationReadsOutput, rendered)
  else requireWire(read(automationReadsOutput) === rendered, automationReadsOutput)
}
