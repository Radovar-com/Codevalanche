import { readNativeReply } from "./native-replies.mjs"
import { compactOperation, readRunOperation } from "./read-run-operation.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const schema = "service/request_contract.rs"
const caller = "desktop/src-tauri/src/commands/authorities/backend_lifecycle_control.rs"

// The host is the only sender of this POST. Inspect its actual call and time limit, without adding a renderer path.
function nativeBudget(read, op) {
  const source = stripRustComments(read(caller))
  const calls = [...source.matchAll(/sidecar_http::request_private_json\(\s*&config\.sidecar_origin,\s*"([^"]+)",\s*&json!\(\{\s*"([^"]+)"\s*:\s*wake_id\s*\}\),([^;]+)\);/gu)]
  if (calls.length !== 1 || calls[0][1] !== op.path || calls[0][2] !== op.policy.request.field ||
      !/,\s*Some\(PROMPT_QUEUE_WAKE_BUDGET\)\s*$/u.test(calls[0][3])) throw Error("Native queue caller disagrees with tick")
  const budget = readRustConstant(source.replaceAll("std::time::Duration", "Duration"), "PROMPT_QUEUE_WAKE_BUDGET")
  if (budget.type !== "Duration (ms)") throw Error("Expected an explicit native queue wake budget")
  return { value: budget.value, unit: "ms" }
}

export function directOperations(read) {
  const request = readRunOperation(read, schema, {
    SCHEMA: schema, ID_MAX: schema, TIMESTAMP_MAX: schema, GET_STATE: schema, MISSING_ID: schema,
    MISSING_TIMESTAMP: schema, MISSING_ACTION: schema, READ_ID_MAX_SCALARS: "query.rs", INVALID_REQUEST_BODY: "edge.rs", RUN_PATH: "service.rs",
  })
  const tick = readNativeReply(read, "promptQueue.tick")
  const source = "desktop/native/rust/codevalanche-agent-runtime/src/"
  const code = path => compactOperation(read(source + path))
  const service = code("http/runs/service.rs")
  const send = request.policy.response, ack = tick.policy.response
  if (!send || !ack?.counters?.length ||
      !service.includes('ifbody["payload"]["action"]==request_contract::GET_STATE{returnself.read(') ||
      !service.includes('self.runtime.api_action(&context,id,&body["payload"]);') ||
      !service.includes('Ok(state)=>encoded(' + send.status + ',json!({"requestId":context.request_id,"ok":true,"runId":id}),Some(&state),') ||
      !service.includes('values.push(("state",state.json_stringify()))') ||
      !service.includes('json!({"requestId":ctx.request_id,"ok":false,"runId":id,"error":error.message})') ||
      ack.status !== 200 || ack.fields?.join() !== "ok,wakeId" || ack.counterType !== "u64") {
    throw Error("Unsupported direct response")
  }
  tick.policy.deadlines.clientAttempt = nativeBudget(read, tick)
  return { "runs.request": request, "promptQueue.tick": tick }
}

const limit = (item, unit) => item?.unit === unit && Number.isSafeInteger(item.value) && item.value > 0
const valid = op => op.method === "POST" && op.policy.deadlines.engine?.unit === "ms" &&
  op.policy.deadlines.engine.value === null && op.policy.errors.every(error => typeof error === "string" && error)

export function renderNativeOperations(ops) {
  const request = ops["runs.request"]
  const wakeup = ops["promptQueue.tick"]
  const send = request.policy
  const tick = wakeup.policy
  const fields = request.request.properties
  if (!valid(request) || !valid(wakeup) || send.errors.length !== 4 || tick.errors.length !== 2 ||
      send.response?.stateAction !== "runs.read" || send.response.status !== 200 ||
      send.response.success?.join() !== "requestId,ok,runId,state" || send.response.refusal?.join() !== "ok,runId,error" ||
      send.response.optional?.join() !== "requestId" || tick.response?.status !== 200 ||
      tick.response.fields?.join() !== "ok,wakeId" || tick.response.refusal?.join() !== "error,reason" ||
      tick.response.counterType !== "u64" ||
      send.stateAction !== "get_state" || !limit(send.limits.runId, "unicodeScalars") ||
      !["id", "timestamp"].every(key => limit(send.limits[key], "unicodeScalars") &&
        fields[key]?.anyOf?.[0]?.type === "string" && fields[key].anyOf[0].maxLength === send.limits[key].value &&
        fields[key].anyOf[1]?.type === "null") || fields.payload?.type !== "object" ||
      tick.request.field !== "wakeId" || tick.request.format !== "uuid" ||
      tick.limits.request?.unit !== "fields" || tick.limits.request.value !== 1 ||
      !limit(tick.deadlines.clientAttempt, "ms")) throw Error("Unsupported direct operation declaration")
  return JSON.stringify({ "runs.request": send, "promptQueue.tick": tick }, null, 2) + "\n"
}
