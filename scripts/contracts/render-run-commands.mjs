import { readNativeReply } from "./native-replies.mjs"
import { compactOperation, readRunOperation } from "./read-run-operation.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

function quotaShape(response) {
  const shape = response?.quotaCheckpoint
  const fields = shape?.properties
  const names = "checkpointId,status,provider,modelId,authRoute,resetAt,rateLimitType,resumePolicy,physicalAttemptCount"
  if (shape?.type !== "object" || shape.required?.join?.() !== names || Object.keys(fields ?? {}).join() !== names ||
      fields.checkpointId?.type !== "string" || fields.checkpointId.pattern !== "^csq_[0-9a-f]{40}$" ||
      fields.status?.enum?.join?.() !== "paused_quota,claimed,started,resumed,completed,ambiguous,cancelled" ||
      fields.resumePolicy?.enum?.join?.() !== "redispatch_same_request,continue_exact_inflight,user_review_required" ||
      !["provider", "modelId", "authRoute"].every(key => fields[key]?.type === "string" && fields[key].minLength === 1) ||
      fields.resetAt?.type?.join?.() !== "string,null" || fields.resetAt.format !== "date-time" ||
      fields.rateLimitType?.type?.join?.() !== "string,null" ||
      fields.physicalAttemptCount?.type !== "integer" || fields.physicalAttemptCount.minimum !== 1) {
    throw Error("Unsupported run command declaration")
  }
  return fields
}

function verifyQuotaProjection(read, op) {
  const fields = quotaShape(op.policy.response)
  const code = name => compactOperation(read("desktop/native/rust/codevalanche-agent-runtime/src/" + name + ".rs"))
  const owner = code("runtime/quota")
  const flow = code("runtime/quota_flow")
  const completion = code("http/runs/completion")
  const projection = owner.split("pubfnproject(state:&Value)->Value{")[1]
  const terms = fields.status.enum.slice(1).map(value => JSON.stringify(value)).join("|")
  const policy = fields.resumePolicy.enum.map(value => JSON.stringify(value)).join(",")
  const keys = Object.keys(fields).map(key => {
    const name = JSON.stringify(key)
    const source = key === "status" ? 'state["lifecycle"]["state"]' :
      key === "physicalAttemptCount" ? "attempts.map_or(0,Vec::len)" :
      (key === "resetAt" || key === "rateLimitType") ? "latest[" + name + "]" : "state[" + name + "]"
    return name + ":" + source
  })
  if (!projection?.startsWith('letattempts=state["attempts"].as_array();letlatest=attempts.and_then(|a|a.last()).unwrap_or(&Value::Null);serde_json::json!({' + keys.join(",") + "})}") ||
      !owner.includes('id.len()!=44||!id.starts_with("csq_")||!id[4..].bytes().all(|b|b.is_ascii_digit()||(b\'a\'..=b\'f\').contains(&b))') ||
      !owner.includes('"provider","modelId","authRoute",]{ifstate[field].as_str().is_none_or(|s|s.is_empty())') ||
      !owner.includes('![' + policy + ',].contains(&state["resumePolicy"].as_str().unwrap_or(""))') ||
      !owner.includes('state["attempts"].as_array().filter(|a|!a.is_empty()).ok_or_else(fail)?') ||
      !owner.includes('!a["rateLimitType"].is_null()&&!a["rateLimitType"].is_string()') ||
      !owner.includes('if!a["resetAt"].is_null(){time(a["resetAt"].as_str().ok_or_else(fail)?)?;') ||
      !owner.includes("chrono::DateTime::parse_from_rfc3339(s)") ||
      !owner.includes('"quota_paused"|"released"=>status=="paused_quota",' + terms + "=>{status==kind}") ||
      flow.split("letprojection=quota::project(&checkpoint);").length !== 3 ||
      flow.split("run.quota_pause=Some(projection);").length !== 3 ||
      !code("runtime/execution").includes("quota_pause:r.quota_pause.clone(),quota_pause_error:r.quota_pause_error.clone(),") ||
      !completion.includes('letSome(checkpoint)=status.quota_pauseelse{returnOk(Completion::Thrown(error));};letenvelope=json!({"requestId":ctx.request_id,"ok":false,"runId":id,"quotaCheckpoint":checkpoint,"error":error});') ||
      !completion.includes("Ok(state)=>encoded(" + op.policy.values.successStatus + ",envelope,Some(&state),&[],false)?")) {
    throw Error("Unsupported native quota projection")
  }
}

export function runCommands(read) {
  const code = name => stripRustComments(read("desktop/native/rust/codevalanche-agent-runtime/src/http/runs/" + name + ".rs")).replace(/\s+/gu, "")
  const answer = 'encoded(200,json!({"requestId":context.request_id,"ok":true,"runId":id}),Some(&state),&[],false,'
  if (!code("execution").includes("Ok(state)=>Completion::Response(run_contract::finished(&context.request_id,id,&state)?)") ||
      !code("completion").includes(answer.replace("context.", "ctx.").replace("&state", "wire_state"))) {
    throw Error("Unsupported native command answer")
  }
  const commands = {
    "runs.input": readNativeReply(read, "runs.input"),
    "runs.execute": readNativeReply(read, "runs.execute"),
    "runs.recover": readRunOperation(read, "recover/choice_contract.rs", {
      RECOVER_SCHEMA: "service.rs", DECISIONS: "recover.rs", INVALID_DECISION: "recover.rs", OUTCOME_UNKNOWN: "recover.rs",
      DISPLAY_PROMPT_MAX_UNITS: "recover.rs", START_BOUND_MS: "recover.rs",
    }),
  }
  verifyQuotaProjection(read, commands["runs.execute"])
  return commands
}

const limit = (item, unit) => item?.unit === unit && Number.isSafeInteger(item.value) && item.value > 0
const unlimited = item => item?.unit === "ms" && item.value === null
export function renderRunCommands(ops) {
  const request = ops["runs.input"]
  const run = ops["runs.execute"]
  const choice = ops["runs.recover"]
  const decisions = choice.studio.fields.decision?.enum
  quotaShape(run.policy.response)
  const direct = run.policy.response.direct
  if (direct?.finished?.status !== run.policy.values?.successStatus ||
      direct?.refused?.status !== run.policy.values?.successStatus ||
      !["finished", "refused", "missing", "retired", "thrown"].every(name => {
        const branch = direct?.[name]
        return Number.isInteger(branch?.status) && branch.body?.properties?.ok?.const === (name === "finished") &&
          branch.body.required?.includes("ok") && branch.body.additionalProperties === false
      })) throw Error("Unsupported run command declaration")
  if (![request, run, choice].every(op => op.method === "POST") ||
      ![request, run].every(op => unlimited(op.policy.deadlines.engine) && unlimited(op.policy.deadlines.clientAttempt) &&
        op.policy.values?.successStatus === 200 && op.response.$type === "CodevalancheAgentApiResponse") ||
      !limit(request.policy.limits.toolCallId, "unicodeScalars") ||
      request.policy.limits.toolCallId.value !== request.request.properties.toolCallId?.anyOf?.[0]?.maxLength ||
      request.studio.fields.capabilityId?.type !== "string" || request.studio.fields.providerId?.type !== "string" ||
      !limit(run.policy.limits.reason, "unicodeScalars") ||
      run.policy.limits.reason.value !== run.request.properties.reason?.anyOf?.[0]?.maxLength ||
      !run.policy.values.finish || !run.policy.values.defaultReason ||
      !limit(choice.policy.deadlines.engineStart, "ms") || !limit(choice.policy.deadlines.clientAttempt, "ms") ||
      choice.policy.deadlines.engineStart.value >= choice.policy.deadlines.clientAttempt.value ||
      !limit(choice.policy.limits.displayPrompt, "utf16CodeUnits") ||
      !decisions || choice.browser.payload.decision !== "enum:" + decisions.join() ||
      choice.response.properties.nextRunId?.anyOf?.[0]?.type !== "string") throw Error("Unsupported run command declaration")
  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    'import type { AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"',
    'import type { AgentMessageResponses } from "./codevalancheAgentMessage.generated.ts"',
    'import { invalidRunId, recoveryPolicy } from "./codevalancheRunRecoveryRead.ts"',
    'import { isRecord } from "../isRecord.ts"',
    "",
    "const inputPolicy = " + JSON.stringify(request.policy, null, 2) + " as const",
    "export const executePolicy = " + JSON.stringify(run.policy, null, 2) + " as const",
    "export const choicePolicy = " + JSON.stringify(choice.policy, null, 2) + " as const",
    "const decisions = " + JSON.stringify(decisions) + ' as const satisfies readonly AgentMessageRequests["runs.recover"]["decision"][]',
    CLIENT,
  ].join("\n")
}

const CLIENT = String.raw`
function refused(error: string) {
  return { requestId: "unknown", ok: false as const, error }
}

const quotaFields = executePolicy.response.quotaCheckpoint.properties
const checkpointId = new RegExp(quotaFields.checkpointId.pattern, "u")

// The Rust RFC 3339 reader also accepts an offset, fractional seconds and leap seconds.
function resetTimestamp(value: unknown) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\d[Tt ](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(value)) return false
  const date = value.slice(0, 10)
  const day = new Date(date + "T00:00:00Z")
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date
}

function validCheckpoint(value: unknown): value is NonNullable<AgentMessageResponses["runs.execute"]["quotaCheckpoint"]> {
  return isRecord(value) && typeof value.checkpointId === "string" && checkpointId.test(value.checkpointId) &&
    quotaFields.status.enum.some(status => status === value.status) &&
    quotaFields.resumePolicy.enum.some(policy => policy === value.resumePolicy) &&
    typeof value.provider === "string" && value.provider.length >= quotaFields.provider.minLength &&
    typeof value.modelId === "string" && value.modelId.length >= quotaFields.modelId.minLength &&
    typeof value.authRoute === "string" && value.authRoute.length >= quotaFields.authRoute.minLength &&
    (value.resetAt === null || resetTimestamp(value.resetAt)) &&
    (value.rateLimitType === null || typeof value.rateLimitType === "string") &&
    typeof value.physicalAttemptCount === "number" && Number.isSafeInteger(value.physicalAttemptCount) && value.physicalAttemptCount >= quotaFields.physicalAttemptCount.minimum
}

export function commandAnswer(operation: "runs.input" | "runs.execute", runId: string, status: number | undefined,
  reply: AgentMessageResponses["runs.execute"]) {
  const policy = operation === "runs.input" ? inputPolicy : executePolicy
  if (!reply.ok && !reply.quotaCheckpoint) return reply
  if (reply.quotaCheckpoint && (reply.ok || operation !== "runs.execute" || !reply.error?.trim() ||
      !validCheckpoint(reply.quotaCheckpoint))) return refused(choicePolicy.errors[2])
  // An older in-process adapter omits HTTP metadata and may omit the state.
  if (reply.runId !== runId || (status !== undefined &&
      (status !== policy.values.successStatus || reply.state?.runId !== runId))) {
    return refused(choicePolicy.errors[2])
  }
  return reply
}

export function commandRefusal(runId: string) {
  return invalidRunId(runId) ? refused(recoveryPolicy.errors[0]) : null
}

function withinScalars(value: unknown, limit: number) {
  return typeof value === "string" && value.length <= limit * 2 && !/[\uD800-\uDFFF]/u.test(value) && Array.from(value).length <= limit
}

// Generic tool adapters keep the Studio string fields. The native provider pair
// is checked by the engine's own ToolInputBodySchema.
export function toolRefusal(input: { runId: string; capabilityId: string; providerId: string; toolCallId?: string; deadlineAt?: string | null }) {
  const invalid = commandRefusal(input.runId)
  if (invalid) return invalid
  return typeof input.capabilityId !== "string" || typeof input.providerId !== "string" ||
    (input.toolCallId !== undefined && !withinScalars(input.toolCallId, inputPolicy.limits.toolCallId.value)) ||
    (input.deadlineAt != null && typeof input.deadlineAt !== "string") ? refused(inputPolicy.errors[0]) : null
}

export function finishRefusal(input: { runId: string; reason?: string }) {
  return commandRefusal(input.runId) ?? (input.reason !== undefined && !withinScalars(input.reason, executePolicy.limits.reason.value)
    ? refused(executePolicy.errors[0]) : null)
}

export function choiceRefusal(runId: string, decision: unknown) {
  return commandRefusal(runId) ?? (decisions.some(item => item === decision) ? null : refused(choicePolicy.errors[0]))
}

// Out-of-range display text uses the same fallback as an absent prompt in the engine.
export function choicePrompt(value: string | null | undefined) {
  if (typeof value !== "string") return {}
  const text = value.trim()
  if (!text || text.length > choicePolicy.limits.displayPrompt.value || Array.from(text).some(point => {
    const n = point.codePointAt(0)!
    return n < 32 || n === 127 || (n >= 0xd800 && n <= 0xdfff)
  })) return {}
  return { displayPrompt: value }
}

export function choiceResult(runId: string, answer: AgentMessageResponses["runs.recover"]) {
  const next = answer.nextRunId
  if (next != null && (!answer.ok || invalidRunId(next) || next !== next.trim() || next === runId)) return refused(choicePolicy.errors[2])
  return answer
}
`
