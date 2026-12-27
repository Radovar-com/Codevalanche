import { verifyActionOwnerEvidence } from "./operation-inventory.mjs"

// The same pure projection is used for generation, parity and in-memory mutation checks.
const clients = { "runs.approve": "approveRun", "runs.question": "answerQuestion", "runs.cancel": "cancelRun" }
const quote = value => JSON.stringify(value)
const record = value => value !== null && typeof value === "object" && !Array.isArray(value)

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!record(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key => {
    if (key === "__proto__") throw new Error("Invalid contract property")
    return [key, canonical(value[key])]
  }))
}

function requireRule(condition, path) {
  if (!condition) throw new Error("Invalid agent action contract: " + path)
}

function vocabulary(values, path) {
  requireRule(Array.isArray(values) && values.length > 0 && values.every(v => typeof v === "string" && v.length)
    && new Set(values).size === values.length, path)
}

function checkPolicy(id, policy) {
  requireRule(record(policy) && record(policy.limits) && record(policy.values) && record(policy.deadlines), id + ".policy")
  requireRule(Number.isSafeInteger(policy.successStatus) && policy.successStatus >= 200 && policy.successStatus < 300, id + ".successStatus")
  vocabulary(policy.errors, id + ".errors")
  for (const [key, entries] of Object.entries(policy.values)) vocabulary(entries, id + ".values." + key)
  for (const [key, bound] of Object.entries(policy.limits)) {
    requireRule(Number.isSafeInteger(bound?.value) && bound.value >= 0 && typeof bound.unit === "string" && bound.unit.length,
      id + ".limits." + key)
  }
  for (const [key, time] of Object.entries(policy.deadlines)) {
    requireRule(time?.unit === "ms" && (time.value === null || (Number.isSafeInteger(time.value) && time.value > 0)),
      id + ".deadlines." + key)
  }
  requireRule(policy.deadlines.clientAttempt?.value > 0 && Object.hasOwn(policy.deadlines, "engine"), id + ".deadlines")
}

function natural(value, path) {
  requireRule(Number.isSafeInteger(value) && value >= 0, path)
  return String(value)
}

// Compile only supported JSON Schema constraints. A new keyword needs a reader before it ships.
function validator(schema, path) {
  requireRule(record(schema), path)
  const { type, ...rules } = schema
  for (const annotation of ["$schema", "title", "description"]) delete rules[annotation]
  function supported(...keys) {
    for (const key of Object.keys(rules)) requireRule(keys.includes(key), path + "." + key)
  }
  if (rules.enum) {
    supported("enum")
    requireRule(!type || type === "string", path)
    vocabulary(rules.enum, path)
    return "z.enum(" + quote(rules.enum) + ")"
  }
  if (Object.hasOwn(rules, "const")) {
    supported("const")
    requireRule(rules.const === null || ["string", "number", "boolean"].includes(typeof rules.const), path)
    requireRule(!type || (rules.const === null ? type === "null" : typeof rules.const === type), path)
    return "z.literal(" + quote(rules.const) + ")"
  }
  if (type === "object" && (rules.oneOf || rules.anyOf)) {
    const { oneOf, anyOf, ...shared } = rules
    const alternatives = oneOf ?? anyOf
    requireRule(!(oneOf && anyOf) && Array.isArray(alternatives) && alternatives.length > 1, path)
    const variants = alternatives.map((branch, index) => {
      requireRule(record(branch) && (!branch.type || branch.type === "object"), path + "." + index)
      const properties = { ...branch.properties }
      for (const key of branch.required ?? []) {
        requireRule(Object.hasOwn(shared.properties ?? {}, key) || Object.hasOwn(properties, key), path + "." + key)
        if (!Object.hasOwn(properties, key)) properties[key] = shared.properties[key]
      }
      return validator({ type, ...branch, properties }, path + "." + index)
    })
    // Apply the shared shape first. Branches provide additional constraints, not replacement fields.
    const alternativesRule = (oneOf ? "z.xor([" : "z.union([") + variants.join(", ") + "])"
    return validator({ type, ...shared }, path) + ".refine(matches(" + alternativesRule + "))"
  }
  if (Array.isArray(type) || rules.anyOf || rules.oneOf) {
    if (!Array.isArray(type)) {
      supported(rules.oneOf ? "oneOf" : "anyOf")
      requireRule(!type, path)
    }
    const choices = Array.isArray(type) ? type.map(t => ({ ...rules, type: t })) : rules.anyOf ?? rules.oneOf
    requireRule(Array.isArray(choices) && choices.length > 0, path)
    const parts = choices.map((part, i) => validator(part, path + "." + i))
    return parts.length === 1 ? parts[0] : (rules.oneOf ? "z.xor([" : "z.union([") + parts.join(", ") + "])"
  }
  if (type === "object") {
    supported("properties", "required", "additionalProperties")
    const { properties = {}, required = [], additionalProperties: extra } = rules
    requireRule(record(properties) && Array.isArray(required) && required.every(key => Object.hasOwn(properties, key)), path)
    if (record(extra) && Object.keys(extra).length) {
      requireRule(!Object.keys(properties).length, path)
      return "z.record(z.string(), " + validator(extra, path + ".*") + ")"
    }
    requireRule(extra === undefined || typeof extra === "boolean" || record(extra), path)
    const fields = Object.entries(properties).map(([field, rule]) =>
      quote(field) + ": " + validator(rule, path + "." + field) + (required.includes(field) ? "" : ".optional()"))
    return (extra === false ? "z.strictObject" : "z.looseObject") + "({ " + fields.join(", ") + " })"
  }
  if (type === "array") {
    supported("items", "minItems", "maxItems")
    let expression = "z.array(" + validator(rules.items, path + "[]") + ")"
    if (rules.minItems !== undefined) expression += ".min(" + natural(rules.minItems, path) + ")"
    if (rules.maxItems !== undefined) expression += ".max(" + natural(rules.maxItems, path) + ")"
    return expression
  }
  if (type === "string") {
    supported("minLength", "maxLength", "pattern", "unit")
    let expression = "z.string()"
    if (rules.pattern !== undefined) {
      requireRule(typeof rules.pattern === "string", path)
      expression += ".regex(new RegExp(" + quote(rules.pattern) + ', "u"))'
    }
    // JSON Schema counts code points, not JavaScript UTF-16 code units.
    const lengths = { unicodeScalars: "Array.from(s).length", utf16: "s.length", bytes: "new TextEncoder().encode(s).length" }
    const unit = rules.unit ?? "unicodeScalars"
    requireRule(Object.hasOwn(lengths, unit), path + ".unit")
    if (rules.minLength !== undefined) expression += ".refine(s => " + lengths[unit] + " >= " + natural(rules.minLength, path) + ")"
    if (rules.maxLength !== undefined) expression += ".refine(s => " + lengths[unit] + " <= " + natural(rules.maxLength, path) + ")"
    return expression
  }
  if (type === "integer" || type === "number") {
    supported("minimum", "maximum")
    let expression = type === "integer" ? "z.int()" : "z.number()"
    for (const [key, method] of [["minimum", "min"], ["maximum", "max"]]) {
      if (rules[key] === undefined) continue
      requireRule(Number.isFinite(rules[key]), path + "." + key)
      expression += "." + method + "(" + rules[key] + ")"
    }
    return expression
  }
  supported()
  if (type === "null" || type === "boolean") return "z." + type + "()"
  throw new Error("Unsupported agent action schema at " + path)
}

// No transport is installed here. The caller supplies command headers, scheduling and retries.
const runtime = `
type Action = keyof typeof operationContracts
type ResponseLike = { ok: boolean; status?: number; json(): Promise<unknown> }
type Send = (path: string, init: { method: string; body: string }) => Promise<ResponseLike>
type Prepared = { path: string; method: string; body: string }

const scopes = operationContracts["runs.approve"].policy.values.approvalScopes
export type ApprovalScope = typeof scopes[number]
export function isApprovalScope(value: unknown): value is ApprovalScope {
  return scopes.some(scope => scope === value)
}

export function isActionError(id: Action, value: unknown): boolean {
  const { errors, values } = operationContracts[id].policy
  return typeof value === "string" && (errors.some(code => code === value) ||
    values.terminalErrorPrefix.some(prefix => value.startsWith(prefix) && value.length > prefix.length))
}

function hasControl(text: string) {
  return Array.from(text).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
}

export function isApprovalId(value: unknown): value is string {
  return requests["runs.approve"].shape.approvalId.safeParse(value).success
}

function validRunId(id: Action, runId: string) {
  return typeof runId === "string" && runId.length > 0 && !hasControl(runId) && runId !== "." && runId !== ".." &&
    Array.from(runId).length <= operationContracts[id].policy.limits.runId.value
}

function prepare(id: Action, runId: string, input: AgentActionRequests[Action]): Prepared {
  if (!validRunId(id, runId)) throw new TypeError("Invalid run id")
  // Serialize once. Validate exactly the bytes to be posted, including custom toJSON results.
  const body = JSON.stringify(input)
  if (typeof body !== "string") throw new TypeError("Invalid action body")
  const wire: unknown = JSON.parse(body)

  if (id === "runs.approve") {
    const result = requests[id].safeParse(wire)
    if (!result.success) throw new TypeError("Invalid approval request")
    const approval = result.data
    if (!isApprovalScope(approval.scope) || !isApprovalId(approval.approvalId)) throw new TypeError("Invalid approval")
  }
  if (id === "runs.question") {
    const result = requests[id].safeParse(wire)
    if (!result.success) throw new TypeError("Invalid question request")
    const question = result.data
    if ((question.answers === undefined) === (question.elicitation === undefined)) throw new TypeError("Invalid question response")
  }
  if (id === "runs.cancel") {
    const result = requests[id].safeParse(wire)
    if (!result.success) throw new TypeError("Invalid cancel request")
    const { pressedAt, viewEpoch, viewSeq } = result.data
    if ((viewEpoch !== undefined || viewSeq !== undefined) &&
        (viewEpoch === undefined || viewSeq === undefined || !pressedAt)) throw new TypeError("Invalid cancel cursor")
  }
  const route = agentMessageRoutes[id]
  return { path: route.path(runId), method: route.method, body }
}

function inspect<T extends {
  ok: boolean; runId?: string | null; error?: string | null; code?: string
  state?: { runId?: string | null; status: string }
}>(schema: z.ZodType<T>, runId: string, body: unknown): T | null {
  const result = schema.safeParse(body)
  if (!result.success) return null
  const receipt = result.data
  if (receipt.runId != null && receipt.runId !== runId) return null
  if (receipt.state?.runId !== undefined && receipt.state.runId !== runId) return null
  if (receipt.code !== undefined && typeof receipt.code !== "string") return null
  if (receipt.ok && (receipt.error || receipt.code)) return null
  if (!receipt.ok && !receipt.error?.trim() && !receipt.code?.trim()) return null
  return receipt
}

function inspectCancel(runId: string, body: unknown) {
  const receipt = inspect(responses["runs.cancel"], runId, body)
  if (!receipt || (receipt.stoppedRunId !== undefined && receipt.stoppedRunId !== runId)) return null
  return receipt
}

function inspectCancelResponse(runId: string, body: unknown, httpOk: boolean) {
  const receipt = inspectCancel(runId, body)
  if (!receipt || httpOk) return receipt
  // Transport errors may describe a refusal, but cannot attest to a run or queue effect.
  const values = operationContracts["runs.cancel"].policy.values
  if (receipt.ok || receipt.state !== undefined || receipt.queuePause !== undefined ||
      receipt.answerKept !== undefined || receipt.stoppedRunId !== undefined || receipt.successorKept !== undefined ||
      values.terminalErrorPrefix.some(prefix => receipt.error?.startsWith(prefix)) ||
      values.targetStartedAfterPress.some(code => receipt.error === code)) return null
  return receipt
}

function inspectDecision<T extends {
  ok: boolean; resumed?: boolean; nextRunId?: string; delivered?: boolean
  state?: { status: string }; error?: string | null; code?: unknown
}>(id: "runs.approve" | "runs.question", runId: string, receipt: T | null, status?: number) {
  if (!receipt) return null
  // A server or transport failure cannot retire a decision or blame an input field.
  // Keep the text of unrelated failures and allow older adapters without a status.
  const policy = operationContracts[id].policy
  if (status !== undefined && status !== policy.successStatus &&
      !(Number.isInteger(status) && status >= 400 && status < 500)) {
    const values = policy.values
    if (values.closedRequestErrors.some(code => receipt.code === code || receipt.error === code) ||
        values.terminalErrorPrefix.some(prefix => receipt.error?.startsWith(prefix)) ||
        ("invalidFormErrors" in values && values.invalidFormErrors.some(code => receipt.error === code))) return null
  }
  if (receipt.state && !agentMessageRunStatuses.some(status => status === receipt.state?.status)) return null
  const error = receipt.error
  if (error) {
    for (const prefix of operationContracts[id].policy.values.terminalErrorPrefix) {
      if (!error.startsWith(prefix)) continue
      // Only a terminal event belonging to this run can retire its decision card.
      const owner = prefix + runId + ":"
      const event = error.slice(owner.length)
      if (!error.startsWith(owner) || !Object.hasOwn(agentMessageRunEventLabels, event) ||
          !agentMessageRunStatuses.some(status => event === "run." + status)) return null
    }
  }
  if (receipt.resumed === true && (!receipt.ok || !receipt.nextRunId?.trim() || receipt.delivered === true)) return null
  if (receipt.nextRunId !== undefined && (!receipt.ok || receipt.resumed !== true || receipt.nextRunId === runId || !validRunId(id, receipt.nextRunId))) return null
  if (!receipt.ok && receipt.delivered === true) return null
  return receipt
}

export function isAgentActionTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && (
    ("code" in error && error.code === "native_request_timeout") || ("name" in error && error.name === "TimeoutError"))
}

async function read<T extends { ok: boolean }>(
  id: Action, response: ResponseLike, decode: (body: unknown) => T | null,
) {
  let payload: unknown
  try {
    payload = await response.json()
  } catch (error) {
    if (isAgentActionTimeout(error)) throw error
    payload = null
  }
  const receipt = decode(payload)
  // Older host adapters omit the status. A 2xx alone cannot confirm a final decision.
  const finalStatus = response.status === undefined || response.status === operationContracts[id].policy.successStatus
  if (!receipt || (response.ok && !finalStatus) || (receipt.ok && response.ok !== true)) {
    return { ok: false, requestId: "unknown", error: "invalid_agent_protocol_response" } as const
  }
  return receipt
}
`

// The serial Rust export can run alone or inside the full named suite.
// Generating a changed document never replaces the independent build gate.
export function nativeActionExport(stdout) {
  const marker = "CV_AGENT_ACTIONS_WIRE "
  const owner = "test http::runs::action_routes::tests::export_agent_action_contracts ..."
  const rows = stdout.split(/\r?\n/u).map(row => row.trimEnd()).filter(Boolean)
  const count = /^running ([1-9]\d*) tests?$/u.exec(rows.shift() ?? "")?.[1]
  const passed = /^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in \d+(?:\.\d+)?s$/u.exec(rows.pop() ?? "")?.[1]
  const index = rows.indexOf(owner)
  const payload = rows[index + 1]
  requireRule(count && count === passed && index !== -1 &&
    payload?.startsWith(marker) && rows[index + 2] === "ok", "unconfirmed native action export")
  rows.splice(index, 3, owner + " ok")
  requireRule(rows.length === Number(count) && new Set(rows).size === rows.length &&
    rows.every(row => /^test [\w:]+ \.\.\. ok$/u.test(row)), "incomplete native action export")
  const { messages, actionOwners, ...document } = JSON.parse(payload.slice(marker.length))
  requireRule(record(messages) && Object.keys(document).length === 1 && record(document.operations), "native action export")
  verifyActionOwnerEvidence({ source: marker.trim(), actionOwners, operations: document.operations }, document.operations)
  renderAgentActions(document)
  return { document, messages }
}

export function nativeActionDocument(stdout) {
  return nativeActionExport(stdout).document
}

export function renderAgentActions(document) {
  const operations = canonical(document?.operations)
  requireRule(record(operations) && quote(Object.keys(operations)) === quote(Object.keys(clients).sort()), "operations")
  const requestLines = []
  const responseLines = []
  const methods = []
  for (const [id, name] of Object.entries(clients)) {
    const { policy, method, path, action, studio, request, response } = operations[id]
    checkPolicy(id, policy)
    requireRule(policy.limits.runId?.unit === "unicodeScalars", id + ".limits.runId")
    requireRule(policy.limits.commandId?.unit === "bytes" &&
      policy.limits.commandId.value === operations["runs.approve"].policy.limits.commandId.value, id + ".limits.commandId")
    requireRule(method === "POST" && typeof path === "string" && path.includes("{runId}") && action === "agent.run", id)
    requireRule(record(request?.properties) && record(response?.properties) && Array.isArray(studio?.required), id)
    const input = policy.schemas?.request
    const output = policy.schemas?.response
    requireRule(record(input) && record(output), id + ".policy.schemas")
    requireRule(input.type === "object" && output.type === "object" && !output.base &&
      output.required?.includes("ok") && output.properties.ok?.type === "boolean" &&
      output.properties.error && output.properties.state && output.properties.requestId && output.properties.runId,
      id + ".response")
    const body = { ...input, required: [...new Set([...(input.required ?? []), ...studio.required])] }
    for (const [field, schema] of [["request", request], ["response", response]]) {
      const precise = policy.schemas[field]
      for (const key of Object.keys(schema.properties)) {
        requireRule(Object.hasOwn(precise.properties, key), id + "." + field + "." + key)
      }
    }
    const key = quote(id)
    requestLines.push("  " + key + ": " + validator(body, id + ".request") + ",")
    responseLines.push("  " + key + ": " + validator(output, id + ".response") + ",")
    const cancel = id === "runs.cancel"
    methods.push(`
async function read${name[0].toUpperCase() + name.slice(1)}(runId: string, response: ResponseLike): Promise<AgentActionResponses[${key}]> {
  return read(${key}, response, body => ${cancel ? "inspectCancelResponse(runId, body, response.ok === true)" : "inspectDecision(" + key + ", runId, inspect(responses[" + key + "], runId, body), response.status)"})
}

export const ${name} = Object.assign(
  async (runId: string, input: AgentActionRequests[${key}], send: Send) => {
    const { path, method, body } = prepare(${key}, runId, input)
    return read${name[0].toUpperCase() + name.slice(1)}(runId, await send(path, { method, body }))
  },
  {
    prepare: (runId: string, input: AgentActionRequests[${key}]) => prepare(${key}, runId, input),
    read: read${name[0].toUpperCase() + name.slice(1)},${cancel ? "\n    accepts: (runId: string, value: unknown) => inspectCancel(runId, value) !== null," : ""}
  },
)
`)
  }
  const approval = operations["runs.approve"].policy
  vocabulary(approval.values.approvalScopes, "approvalScopes")
  requireRule(quote(approval.schemas.request.properties.scope?.enum) === quote(approval.values.approvalScopes), "approvalScopes")
  const approvalId = approval.schemas.request.properties.approvalId
  requireRule(approval.limits.approvalId?.unit === "utf16" && approvalId.unit === approval.limits.approvalId.unit &&
    approvalId.maxLength === approval.limits.approvalId.value && approvalId.type === "string" && approvalId.pattern, "approvalId")
  requireRule(operations["runs.question"].policy.limits.questionOptions?.unit === "items", "questionOptions")
  const question = operations["runs.question"].policy
  for (const key of ["elicitationFormats", "elicitationEmailPattern", "elicitationDatePattern", "elicitationDateTimePattern"]) {
    const path = "runs.question.values." + key
    vocabulary(question.values[key], path)
    requireRule(question.values[key].every(value => value.trim().length > 0), path)
    if (key !== "elicitationFormats") {
      requireRule(question.values[key].length === 1, path)
      try { new RegExp(question.values[key][0], "u") }
      catch { throw new Error("Invalid expression at " + path) }
    }
  }
  const limit = question.limits.elicitationInput
  const content = question.schemas.request.properties.elicitation?.properties?.content
  const variants = content?.additionalProperties?.anyOf
  const text = Array.isArray(variants) ? variants.filter(field => field?.type === "string") : []
  requireRule(limit?.unit === "unicodeScalars" && text.length === 1 &&
    text[0].unit === limit.unit && text[0].maxLength === limit.value, "elicitationInput")
  const cancel = operations["runs.cancel"].policy
  vocabulary(cancel.values.defaultReason, "defaultReason")
  requireRule(cancel.limits.timeoutRetries?.unit === "items", "timeoutRetries")
  requireRule(cancel.schemas.response.properties.queuePause?.anyOf?.length > 0, "queuePause.anyOf")

  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    'import { z } from "zod"',
    'import { agentMessageRoutes, agentMessageRunStatuses, agentMessageRunEventLabels, type AgentMessageRequests } from "../agent-message/index.ts"',
    "",
    "export const operationContracts = " + JSON.stringify(operations, null, 2) + " as const",
    "",
    "function matches(schema: z.ZodType) {",
    "  return (value: unknown) => schema.safeParse(value).success",
    "}",
    "",
    "const requests = {", ...requestLines, "}",
    "const responses = {", ...responseLines, "}",
    "export type AgentActionRequests = { [K in keyof typeof requests]: AgentMessageRequests[K] & z.input<(typeof requests)[K]> }",
    "export type AgentActionResponses = { [K in keyof typeof responses]: z.output<(typeof responses)[K]> }",
    runtime,
    ...methods,
  ].join("\n")
}
