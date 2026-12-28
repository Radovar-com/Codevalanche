import { tsType } from "./agent-schema-type.mjs"
import { readNativeReply } from "./native-replies.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

function historyOperation(read) {
  const operation = readNativeReply(read, "runs.list")
  if (operation.method !== "GET" || operation.action !== "agent.run") throw Error("Invalid native history route")
  // Keep the emitted page, both refusals and the cached row tied to the declaration.
  const source = file => stripRustComments(read("desktop/native/rust/codevalanche-agent-runtime/src/http/runs/" + file)).replace(/\s+/gu, "")
  const listing = source("listing.rs")
  const handler = listing.split("fnhistory_list(")[1]?.split("fnhistory_runs_read_from_journal(")[0]
  const row = source("history.rs").split("pubfnrow(")[1]?.split("Ok(row)")[0]
  const edge = source("edge.rs").split("fnschema(")[1]?.split("pubfnapproval(")[0]
  if (!listing.includes("ifpath==RUNS_PATH{self.history_list(ctx,request).map(Some)}") ||
      !listing.includes('Err(error)=>reply(500,json!({"ok":false,"error":error.message,"runs":[]}),true)') ||
      !handler?.includes('edge::schema(history_contract::QUERY,&query,history_contract::INVALID_QUERY,None,&[]);ifparsed["ok"]!=true{returnOk(history_contract::invalid_query(&parsed["body"]));}') ||
      !edge?.includes('.take(MAX_ISSUES)') || !edge.includes('letmutbody=json!({"ok":false,"error":error});') ||
      !edge.includes('body["issues"]=json!(issues);json!({"ok":false,"status":400,"body":body})') ||
      !handler.includes("self.history_list_page(ctx,&query).unwrap_or_else(history_contract::failure)") ||
      !handler.includes('rows.push(row["item"].clone());') ||
      !handler.includes("letresponse=history_contract::page(&rows,shadows.as_deref());") ||
      !row?.includes('"item":{"runId":first["runId"],"status":core.status,') ||
      !row.includes('"workspaceId":non_empty(&state["workspace"]["id"]),') ||
      !row.includes('"conversationId":non_empty(&state["workspace"]["conversationId"]),') ||
      !row.includes('"workspaceRoot":workspace_root_from_ref(root_ref.as_str()),"workspaceRootRef":root_ref,')) {
    throw Error("Unsupported native history response")
  }
  return operation
}

// Emit field guards and the TypeScript input from the same open Rust record.
// Required nested fields apply to a present object, never to a missing old column.
function historyFields(policy) {
  try {
    return historyReader(policy)
  } catch {
    throw Error("Unsupported protocol read declaration")
  }
}

function historyReader(policy) {
  const { success, invalidQuery, failure } = policy.response ?? {}
  const page = success?.properties?.runs
  const row = page?.items
  const id = row?.properties?.runId
  const issues = invalidQuery?.properties?.issues
  const empty = failure?.properties?.runs
  const shape = (schema, keys) => schema?.type === "object" && schema.required?.join?.() === keys
  if (success?.status !== 200 || !shape(success, "ok,runs") || success.properties?.ok?.const !== true ||
      page?.type !== "array" || !shape(row, "runId") || id?.type !== "string" ||
      !Number.isSafeInteger(id.minLength) || id.minLength < 1 ||
      !["status", "workspaceId", "conversationId", "workspaceRoot", "workspaceRootRef"].every(key =>
        row.properties[key]?.type?.join?.() === "string,null") ||
      invalidQuery?.status !== 400 || !shape(invalidQuery, "ok,error,issues") || invalidQuery.properties?.ok?.const !== false ||
      invalidQuery.properties.error?.const !== policy.errors[0] || issues?.type !== "array" ||
      !Number.isSafeInteger(issues.maxItems) || issues.maxItems < 1 ||
      failure?.status !== 500 || !shape(failure, "ok,error,runs") || failure.properties?.ok?.const !== false ||
      failure.properties.error?.type !== "string" || empty?.type !== "array" || empty.maxItems !== 0) {
    throw Error("Unsupported protocol read declaration")
  }
  function guard(path, field) {
    if (field.anyOf) return "(" + field.anyOf.map(item => guard(path, item)).join(" || ") + ")"
    if (field.enum) return "(" + field.enum.map(item => path + " === " + JSON.stringify(item)).join(" || ") + ")"
    if (Array.isArray(field.type)) return "(" + field.type.map(type => guard(path, { ...field, type })).join(" || ") + ")"
    switch (field.type) {
      case "string": return "typeof " + path + ' === "string"' + (field.minLength === undefined ? "" :
        field.minLength === 1 ? " && !!" + path + ".trim()" : " && Array.from(" + path + ".trim()).length >= " + field.minLength)
      case "null": return path + " === null"
      case "boolean": return "typeof " + path + ' === "boolean"'
      case "integer": return "typeof " + path + ' === "number" && Number.isSafeInteger(' + path + ")" +
        (field.minimum === undefined ? "" : " && " + path + " >= " + field.minimum)
      case "array": return "Array.isArray(" + path + ") && " + path + ".every((entry: unknown) => " + guard("entry", field.items) + ")"
      case "object": return "record(" + path + ") &&\n    " + Object.entries(field.properties).map(([name, member]) => {
        const key = path + "[" + JSON.stringify(name) + "]"
        const valid = guard(key, member)
        return field.required.includes(name) ? valid : "(" + key + " === undefined || " + valid + ")"
      }).join(" &&\n    ")
      default: throw Error("Unsupported protocol read declaration")
    }
  }
  const members = { ...failure.properties, ...success.properties }
  const kinds = { ok: "boolean", runs: "CodevalancheAgentStudioRunHistoryItem[]", error: tsType(failure.properties.error) }
  if (Object.keys(members).sort().join() !== Object.keys(kinds).sort().join()) throw Error("Unsupported protocol read declaration")
  return [
    "/** The page as Studio reads it: the rows it could read, and why the others are missing. */",
    "export type RunHistoryAnswer = { " + Object.keys(members).map(name =>
      name + (success.required.includes(name) ? ": " : "?: ") + kinds[name]).join("; ") + " }",
    "export type StoredRunRow = Record<string, unknown> & " + tsType(row),
    "",
    "function declaredHistoryRow(value: unknown): value is StoredRunRow {",
    "  return " + guard("value", row),
    "}",
    "",
    "function historyAttachment(value: unknown): value is " + tsType(row.properties.confirmedAttachments.items) + " {",
    "  return " + guard("value", row.properties.confirmedAttachments.items),
    "}",
    "",
    "function historicalRow(row: Record<string, unknown>) {",
    "  const value = { ...row }",
    "  const counts = record(value.proofClaimCounts) ? value.proofClaimCounts : {}",
    "  value.proofClaimCounts = { ...counts,",
    ...Object.entries(row.properties.proofClaimCounts.properties).map(([name, field]) =>
      "    " + name + ": " + guard("counts." + name, field) + " ? counts." + name + " : 0,"),
    "  }",
    "  if (Array.isArray(value.confirmedAttachments)) value.confirmedAttachments = value.confirmedAttachments.filter(historyAttachment)",
    ...Object.entries(row.properties).filter(([name]) =>
      !["runId", "status", "workspaceId", "conversationId", "workspaceRoot", "workspaceRootRef", "proofClaimCounts"].includes(name))
      .map(([name, field]) => "  if (value." + name + " !== undefined && !(" + guard("value." + name, field) + ")) delete value." + name),
    "  return value",
    "}",
  ].join("\n")
}

export function protocolReads(read) {
  return {
    "runs.list": historyOperation(read),
    "admissions.receipt": readNativeReply(read, "admissions.receipt"),
  }
}

const limit = (item, unit) => item?.unit === unit && Number.isSafeInteger(item.value) && item.value > 0
const supported = policy => policy.deadlines.engine?.unit === "ms" && policy.deadlines.engine.value === null &&
  limit(policy.deadlines.clientAttempt, "ms") && limit(policy.limits.workspaceRoot, "unicodeScalars") && policy.errors.length > 0

export function renderProtocolReads(ops, start, read) {
  return renderLookupAndHistory(ops) + renderStartReceipt(start, ops["admissions.receipt"], read) + renderSendFinal(start, read)
}

function renderLookupAndHistory(ops) {
  const list = ops["runs.list"]
  const lookup = ops["admissions.receipt"]
  const query = list.querySchema.properties
  const fields = lookup.request.properties
  const reply = lookup.response.properties
  const sequences = Object.keys(reply).filter(name => name.endsWith("Seq"))
  if (!supported(list.policy) || !supported(lookup.policy) || !limit(lookup.policy.deadlines.pendingStop, "ms") ||
      list.method !== "GET" || lookup.method !== "POST" || lookup.policy.values?.successStatus !== 200 ||
      !limit(list.policy.limits.capabilityId, "unicodeScalars") ||
      !["workspaceRoot", "capabilityId"].every(key => query[key]?.type === "string" && query[key].maxLength === list.policy.limits[key].value) ||
      !fields.admissionKey?.pattern || !fields.workspaceId?.anyOf?.[0]?.pattern || !fields.conversationId?.anyOf?.[0]?.pattern ||
      !fields.workspaceRoot?.pattern || fields.workspaceRoot.maxLength !== lookup.policy.limits.workspaceRoot.value ||
      reply.ok?.const !== true || reply.status?.enum?.[0] !== "accepted" || reply.received?.type !== "boolean" ||
      sequences.length !== 6 || !sequences.every(name => reply[name]?.type?.join?.() === "integer,null" &&
        Number.isSafeInteger(reply[name].minimum) && reply[name].minimum > 0)) throw Error("Unsupported protocol read declaration")
  const patterns = { admissionKey: fields.admissionKey.pattern, workspaceId: fields.workspaceId.anyOf[0].pattern,
    conversationId: fields.conversationId.anyOf[0].pattern, workspaceRoot: fields.workspaceRoot.pattern }
  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    'import type { agentMessageRoutes } from "../generated/contracts/agent-message/index.ts"',
    'import type { AgentMessageResponses } from "./codevalancheAgentMessage.generated.ts"',
    'import type { CodevalancheAgentProtocolFetch, CodevalancheAgentRunHistoryInput } from "./codevalancheAgentProtocolClient.ts"',
    'import type { CodevalancheAgentStudioRunHistoryItem } from "./codevalancheAgentStudioProjection.ts"',
    "",
    "export const historyPolicy = " + JSON.stringify(list.policy, null, 2) + " as const",
    historyFields(list.policy),
    "export const receiptPolicy = " + JSON.stringify(lookup.policy, null, 2) + " as const",
    "const patterns = {",
    ...Object.entries(patterns).map(([field, value]) => "  " + field + ": new RegExp(" + JSON.stringify(value) + ', "u"),'),
    "}",
    "const sequenceMinimum = " + JSON.stringify(Object.fromEntries(sequences.map(name => [name, reply[name].minimum])), null, 2) + " as const",
    "const accepted = " + JSON.stringify(reply.status.enum[0]),
    CLIENT,
  ].join("\n")
}

const CLIENT = String.raw`
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function fits(value: string, limit: number) {
  return value.length <= limit * 2 && !/[\uD800-\uDFFF]/u.test(value) && Array.from(value).length <= limit
}

export function historyQuery(input: CodevalancheAgentRunHistoryInput) {
  const params: string[] = []
  for (const key of ["workspaceRoot", "capabilityId"] as const) {
    const raw = input[key]
    if (raw == null) continue
    if (typeof raw !== "string") return null
    const text = raw.trim()
    if (!fits(text, historyPolicy.limits[key].value)) return null
    if (text) params.push(key + "=" + encodeURIComponent(text))
  }
  return params.length ? "?" + params.join("&") : ""
}

export function historyAnswer(ok: boolean, value: unknown, parseItem: (row: StoredRunRow, legacy: boolean) => CodevalancheAgentStudioRunHistoryItem | null, status?: number): RunHistoryAnswer {
  const invalid = { ok: false, runs: [], error: historyPolicy.errors[1] }
  if (!record(value)) return invalid
  const { success, invalidQuery, failure } = historyPolicy.response
  if (!ok) {
    if (typeof value.error !== "string" || value.ok === true) return invalid
    if (status === invalidQuery.status && (value.ok !== invalidQuery.properties.ok.const ||
        value.error !== invalidQuery.properties.error.const || "runs" in value ||
        !Array.isArray(value.issues) || value.issues.length > invalidQuery.properties.issues.maxItems)) return invalid
    if (status === failure.status && (value.ok !== failure.properties.ok.const ||
        !Array.isArray(value.runs) || value.runs.length > failure.properties.runs.maxItems)) return invalid
    return { ok: false, runs: [], error: value.error }
  }
  // Old adapters omit the status. A partial HTTP page cannot prove that omitted runs are gone.
  if ((status !== undefined && status !== success.status) || value.ok !== success.properties.ok.const ||
      "error" in value || "issues" in value || !Array.isArray(value.runs)) return invalid
  const runs: CodevalancheAgentStudioRunHistoryItem[] = []
  for (const row of value.runs) {
    // Statusless adapters historically supplied partial counters and optional display fields.
    const legacy = status === undefined
    const candidate = legacy && record(row) && !declaredHistoryRow(row) ? historicalRow(row) : row
    if (!declaredHistoryRow(candidate)) continue
    const item = parseItem(candidate, legacy)
    if (item) runs.push(item)
  }
  // A partial page can add known rows, but never proves the absence of an older run.
  if (runs.length !== value.runs.length) return { ...invalid, runs }
  return { ok: true, runs, error: undefined }
}

type AdmissionAnswer = AgentMessageResponses["admissions.receipt"]
export type SendReceiptTarget = Pick<AdmissionAnswer, "admissionKey" | "workspaceRoot" | "incidentId"> & {
  workspaceId: string
  conversationId: string
}

// Both the first stream frame and the later lookup prove the same received send.
// Old frames can lack the echoed root, claim and terminal evidence.
// The engine echoes the registered folder, not the path that was asked for: a folder
// opened through a link has two names. The workspace id is what binds the project.
export function receivedSendReceipt(payload: unknown, scope: SendReceiptTarget) {
  if (!record(payload) || payload.received !== true || payload.admissionKey !== scope.admissionKey ||
      payload.workspaceId !== scope.workspaceId || payload.conversationId !== scope.conversationId ||
      (scope.incidentId && payload.incidentId !== scope.incidentId) ||
      ("workspaceRoot" in payload && !present(payload.workspaceRoot)) ||
      ("ok" in payload && payload.ok !== true) || ("status" in payload && payload.status !== accepted) ||
      "error" in payload || typeof payload.runId !== "string" || !payload.runId.trim()) return null
  const { runId, claimSeq, terminalSeq } = payload
  for (const [field, minimum] of Object.entries(sequenceMinimum)) {
    const sequence = payload[field]
    if (sequence != null && (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < minimum)) {
      return { runId, phase: "unknown" as const }
    }
  }
  if (typeof terminalSeq === "number") return { runId, phase: "terminal" as const }
  if (typeof claimSeq === "number") return { runId, phase: "claimed" as const }
  if (terminalSeq === null && claimSeq === null) return { runId, phase: "unclaimed" as const }
  return { runId, phase: "unknown" as const }
}

export async function lookupSendReceipt(scope: SendReceiptTarget, fetchImpl: CodevalancheAgentProtocolFetch,
  signal: AbortSignal, route: typeof agentMessageRoutes["admissions.receipt"]) {
  const { admissionKey, workspaceId, workspaceRoot, conversationId } = scope
  if (signal.aborted || typeof admissionKey !== "string" || !patterns.admissionKey.test(admissionKey) ||
      typeof workspaceId !== "string" || !patterns.workspaceId.test(workspaceId) ||
      typeof conversationId !== "string" || !patterns.conversationId.test(conversationId) ||
      typeof workspaceRoot !== "string" || !fits(workspaceRoot, receiptPolicy.limits.workspaceRoot.value) ||
      !patterns.workspaceRoot.test(workspaceRoot)) return null
  const response = await fetchImpl(route.path, {
    method: route.method, headers: { "content-type": "application/json" },
    body: JSON.stringify({ admissionKey, workspaceId, workspaceRoot, conversationId }), cache: "no-store", signal,
  })
  if (!response.ok || signal.aborted || (response.status !== undefined && response.status !== receiptPolicy.values.successStatus)) return null
  const answer: unknown = await response.json()
  if (signal.aborted || !record(answer) || answer.ok !== true || answer.status !== accepted) return null
  return receivedSendReceipt(answer, scope)
}
`

export function renderStartReceipt(op, lookup, read) {
  const file = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/"
  const code = name => stripRustComments(read(file + name + ".rs")).replace(/\s+/gu, " ")
  const sender = code("send_stream")
  const attach = code("start"), replay = code("start_queue"), writer = code("start/reply")
  const record = code("../../runtime/send_admission")
  const frame = op.sse.send_receipt
  const fields = op.response.properties
  const receipt = fields.receipt.properties
  const minimum = fields.stateSeq.minimum, version = frame.properties.decisionVersion.const
  const ids = ["admissionKey", "incidentId", "workspaceId", "workspaceRoot", "conversationId", "runId", "toolCallId"]
  const sequences = Object.keys(lookup.response.properties).filter(name => name.endsWith("Seq"))
  const fieldsWritten = [...record.matchAll(/receipt\["(\w+)"\] = json!\((?:facts|stop)\.(\w+)\);/gu)]
  const required = [...ids, "received", ...sequences].sort()
  const matching = (keys, wanted) => JSON.stringify([...keys].sort()) === JSON.stringify(wanted)
  if (frame.$ref !== "#/operations/runs.start/response" || frame.properties.ok.const !== true ||
      !matching(frame.required, ["incidentId", "ok", "receipt", "requestId", "runId", "state"]) ||
      frame.properties.state.type !== "object" || frame.properties.runId.type !== "string" ||
      frame.properties.requestId.type !== "string" || fields.incidentId.type !== "string" ||
      !matching(Object.keys(receipt), required) || !matching(fields.receipt.required, required) ||
      ids.some(name => receipt[name].type !== "string") || receipt.received.const !== true ||
      sequences.some(name => receipt[name].type?.join() !== "integer,null" ||
        receipt[name].minimum !== lookup.response.properties[name].minimum) ||
      fields.stateSeq.type !== "integer" || minimum !== 1 || version !== 1 ||
      !matching(fieldsWritten.map(([, field]) => field), [...sequences, "toolCallId"].sort()) ||
      !fieldsWritten.every(([, field, member]) => member === field.replace(/^stop/u, "").replace(/[A-Z]/gu, c => "_" + c.toLowerCase()).replace(/^_/u, "")) ||
      !record.includes('"runId":run,"admissionKey":start["sendAdmissionKey"],"workspaceId":workspace["id"], "workspaceRoot":root,"conversationId":workspace["conversationId"],"received":record.received()') ||
      !record.includes('receipt["incidentId"] = incident.clone();') ||
      !sender.includes('if admitted["ok"] == false { return Ok(RunStreamAnswer::Refused(response)); }') ||
      !sender.includes('admitted["ok"] == true && admitted["receipt"]["received"] == true && admitted["receipt"]["runId"] == *id') ||
      !sender.includes('admitted["stateSeq"].as_u64().filter(|seq| *seq > 0)') ||
      !sender.includes('if state_seq.is_some() { admitted["decisionVersion"] = json!(1)') ||
      !sender.includes('protocol::frame("send_receipt", &encoded)') ||
      !sender.includes('protocol::frame("send_receipt", first)') ||
      !attach.includes("let mut response = Value::Object(Map::new());") ||
      !replay.includes('let mut body = json!({"requestId":ctx.request_id,"ok":true,"runId":run});') ||
      !attach.includes("reply::accepted(&ctx.request_id, &run, &response, &state).map(Some)") ||
      !writer.includes("Reply::send_state(200, body, Some(state))?") ||
      !writer.includes('response.headers.insert("cache-control".into(), "no-store, max-age=0".into())') ||
      !replay.includes("super::service::encoded(200, body, Some(&state), &[], true)") ||
      !attach.includes('response["receipt"] = receipt; if let Some(sequence) = state_sequence { response["stateSeq"] = json!(sequence); }')) {
    throw Error("Unsupported native send admission")
  }
  return `
type SendScope = {
  admissionKey: string
  workspaceId?: string | null
  workspaceRoot?: string | null
  conversationId?: string | null
  incidentId?: string
}

function present(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

// Older protocol adapters did not expose a status. The envelope reader
// has already checked the HTTP success flag and the common error fields.
export function isConfirmedStart(value: unknown, status: unknown, incident?: string) {
  return (status === undefined || status === 200) && record(value) && value.ok === true &&
    present(value.requestId) && present(value.runId) && !("holdingRunId" in value) &&
    record(value.state) && value.state.runId === value.runId &&
    (!("incidentId" in value) || (present(value.incidentId) && (!incident || value.incidentId === incident)))
}

// Before a receipt the stream is unbound. Old sends may have no echoed
// root, inner incident id, tool id or sequence counters. Never accept an
// identity mismatch when the native sender supplies those fields.
export function readStartReceipt(value: unknown, scope: SendScope) {
  if (!record(value) || !record(value.receipt) || !present(scope.admissionKey) ||
      !present(value.runId) || (value.ok && !present(value.requestId)) ||
      (scope.incidentId && scope.incidentId !== value.incidentId) ||
      (value.incidentId != null && !present(value.incidentId))) return null
  const receipt = value.receipt
  if (!present(receipt.workspaceId) || !present(receipt.conversationId) ||
      ("incidentId" in receipt && (!present(receipt.incidentId) || receipt.incidentId !== value.incidentId)) ||
      ("toolCallId" in receipt && !present(receipt.toolCallId)) ||
      ("workspaceRoot" in receipt && !present(receipt.workspaceRoot))) return null
  const proof = receivedSendReceipt(receipt, {
    admissionKey: scope.admissionKey,
    workspaceId: scope.workspaceId || receipt.workspaceId,
    conversationId: scope.conversationId || receipt.conversationId,
    workspaceRoot: scope.workspaceRoot || (typeof receipt.workspaceRoot === "string" ? receipt.workspaceRoot : ""),
  })
  if (!proof || proof.runId !== value.runId) return null
  const sequence = (seq: unknown) =>
    typeof seq === "number" && Number.isSafeInteger(seq) && seq >= ${minimum} ? seq : undefined
  const state = sequence(value.stateSeq)
  return {
    runId: proof.runId, state,
    terminal: proof.phase === "terminal" ? sequence(receipt.terminalSeq) : undefined,
    decisionVersion: state && value.decisionVersion === ${version} ? ${version} as const : undefined,
  }
}
`
}

export function renderSendFinal(op, read) {
  const base = "desktop/native/rust/codevalanche-agent-runtime/src/"
  const code = file => stripRustComments(read(file)).replace(/\s+/gu, " ")
  const states = code(base + "kernel_run_status.rs")
  const stream = code(base + "http/runs/send_stream.rs")
  const service = code(base + "http/runs/service.rs")
  const project = code("desktop/src-tauri/src/native_route_extensions/agents.rs")
  const final = op.sse.final_response
  const fields = final.properties
  const mapping = states.split("fn terminal_outcome(")[1]?.split("_ => None,")[0] ?? ""
  const pairs = [...mapping.matchAll(/Self::(\w+) => Some\("(\w+)"\),/gu)].map(([, variant, result]) => {
    const name = states.split('")] ' + variant + ',')[0].split('#[serde(rename = "').at(-1)
    if (!/^[a-z_]+$/u.test(name)) throw Error("Unsupported terminal status")
    return [name, result]
  })
  const usage = fields.usageRateLimit
  if (final.required.join() !== "runId,headSeq" || fields.runId.type !== "string" ||
      fields.headSeq.type !== "integer" || fields.headSeq.minimum !== 0 ||
      fields.assistantBodySha256.pattern !== "^[0-9a-f]{64}$" || fields.assistantBodySha256.type !== "string" ||
      pairs.length !== 3 || new Set(pairs.map(([name]) => name)).size !== pairs.length ||
      pairs.map(([, result]) => result).join() !== fields.nativeTerminalOutcome.enum.join() ||
      usage.required.join() !== "providerId" || usage.properties.providerId.type !== "string" ||
      !["fiveHourStatus", "rateLimitType"].every(key => usage.properties[key].type.join() === "string,null") ||
      !["fiveHourResetsAt", "rateLimitObservedAt"].every(key => usage.properties[key].type.join() === "number,null") ||
      !stream.includes('value["headSeq"] = json!(head); project(ctx, &receipt, &mut value);') ||
      !stream.includes('add_native_terminal_outcome(&mut value, status)') ||
      !service.includes('if envelope["ok"] == true { if let Some(outcome) = status.and_then(RunStatus::terminal_outcome) { envelope["nativeTerminalOutcome"] = json!(outcome);') ||
      !project.includes('result["assistantBodySha256"] = json!(digest);')) {
    throw Error("Unsupported native Send final")
  }
  return `
// Read by codevalancheSendFinalRead.ts.
export const nativeSendOutcomes = ${JSON.stringify(pairs)} as const
export const transcriptDigest = new RegExp(${JSON.stringify(fields.assistantBodySha256.pattern)}, "u")
`
}
