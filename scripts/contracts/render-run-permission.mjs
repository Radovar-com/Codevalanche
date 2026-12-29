import { readRunOperation } from "./read-run-operation.mjs"
import { stripRustComments, readTypeScriptConstant } from "./wire-constant-readers.mjs"

const owner = "controls/permission_contract.rs"
export function permissionOperation(read) {
  const operation = readRunOperation(read, owner, {
    SCHEMA: owner, INVALID: owner, INPUT_SCALARS: owner, VALUE_UNITS: owner,
    READ_ID_MAX_SCALARS: "query.rs", RUN_ID_INVALID: "action_routes.rs",
  })
  const root = "desktop/native/rust/codevalanche-agent-runtime/src/http/runs/"
  const code = name => stripRustComments(read(root + name + ".rs")).replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : "")
  const controls = code("controls"), edge = code("edge"), service = code("service")
  const [live, next] = operation.response.properties.applied.enum
  const must = (source, fragment) => {
    if (!source.includes(fragment)) throw Error("Permission receipt changed: " + fragment)
  }
  must(service, '"permission-mode"=>(permission_contract::SCHEMA,permission_contract::INVALID,Some(id),vec![],)')
  must(service, '"effort"|"permission-mode"=>self.live_control(&context,id,tail,&body).map(Some)')
  must(service, 'if!query::read_id(id)')
  must(service, 'json!({"ok":false,"runId":id,"error":"' + operation.policy.errors[1] + '"})')
  must(controls, "pub(super)modpermission_contract;")
  must(controls, 'ControlReply::Accepted=>json!({"ok":true,"applied":"' + live + '"})')
  must(controls, 'ControlReply::NextTurn=>json!({"ok":true,"applied":"' + next + '","reason":"run_not_live"})')
  must(controls, 'ControlReply::Indeterminate=>{json!({"ok":true,"applied":"' + next + '","reason":"no_answer"})')
  must(controls, 'ControlReply::Refused(reason)=>json!({"ok":true,"applied":"' + next + '","reason":reason})')
  must(controls, "};Ok(control_reply::live_setting(id,result))}")
  const written = code("controls/control_reply")
  const [ok, refused] = [/constSUCCESS:u16=(\d+);/u, /constINVALID:u16=(\d+);/u].map(pattern => pattern.exec(written)?.[1])
  if (ok !== "200" || refused !== "400") throw Error("Permission receipt changed: status")
  must(written, 'constLIVE:&str="' + live + '";constNEXT:&str="' + next + '";')
  const row = '#[derive(Serialize)]#[serde(rename_all="camelCase")]pubstruct'
  must(written, "typeYes=Flag<true>;typeNo=Flag<false>;")
  must(written, row + "AppliedNow{pubok:Yes,pubapplied:String,pubrun_id:String,}")
  must(written, row + "Deferred{pubok:Yes,pubapplied:String,pubreason:String,pubrun_id:String,}")
  must(written, row + "Rejected{pubok:No,puberror:String,pubrun_id:String,}")
  must(written, "returnreply(SUCCESS,json!(AppliedNow{ok:Flag,applied:LIVE.into(),run_id:id.into(),}),false)")
  must(written, "returnreply(SUCCESS,json!(Deferred{ok:Flag,applied:NEXT.into(),reason:reason.into(),run_id:id.into(),}),false)")
  must(written, "returnreply(INVALID,json!(Rejected{ok:Flag,error:error.into(),run_id:id.into()}),false)")
  must(written, 'letstatus=ifresult["ok"]==true{SUCCESS}else{INVALID};result["runId"]=json!(id);reply(status,result,false)')
  must(edge, 'ifid.is_empty()||id.encode_utf16().count()>' + operation.policy.limits.value.value + '||id!=js_trim(id)')
  must(edge, 'json!({"ok":false,"error":"' + operation.policy.errors[2] + '"})')
  must(edge, 'json!({"ok":true,"applied":"' + next + '","reason":ifharness!=')
  must(edge, 'codevalanche_projects::studio::history::parse_schema(&edge_schema(schema,value),value)')
  const history = stripRustComments(read("desktop/native/rust/codevalanche-projects/src/studio_history.rs"))
  must(history, "let length = text.chars().count();")
  const timeout = readTypeScriptConstant(read("lib/client-runtime/codevalancheRouteRequest.ts"), "CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS")
  if (operation.policy.deadlines.clientAttempt.value !== timeout.value) throw Error("Permission receipt changed: client deadline")
  return operation
}

const positive = (entry, unit) => entry?.unit === unit && Number.isSafeInteger(entry.value) && entry.value > 0
export function renderPermissionClient(op) {
  const { limits, deadlines } = op.policy
  const string = op.request.properties.permission?.anyOf?.[0]?.anyOf?.[0]
  const applied = op.response.properties.applied?.enum
  if (op.method !== "POST" || op.action !== "agent.run" || !positive(limits.runId, "unicodeScalars") ||
      !positive(limits.value, "utf16") || !positive(limits.permission, "unicodeScalars") ||
      string?.type !== "string" || string.maxLength !== limits.permission.value ||
      op.studio.required.join() !== "permission" || op.response.required.join() !== "ok,runId" ||
      op.response.properties.ok?.type !== "boolean" || op.response.properties.runId?.type !== "string" ||
      op.response.properties.reason?.type !== "string" || applied?.join() !== "live,next_turn" ||
      !positive(deadlines.clientAttempt, "ms") || deadlines.engine?.unit !== "ms" || deadlines.engine.value !== null) {
    throw Error("Unsupported permission declaration")
  }
  return [
    "// Generated by scripts/contracts/generate-message-contract.mjs.",
    'import type { AgentMessageRequests } from "../generated/contracts/agent-message/index.ts"',
    'import { invalidRunId } from "./codevalancheRunRecoveryRead.ts"',
    "",
    "export const permissionPolicy = " + JSON.stringify(op.policy, null, 2) + " as const",
    "const [live, next] = " + JSON.stringify(applied) + " as const",
    CLIENT,
  ].join("\n")
}

const CLIENT = String.raw`
type PermissionChange = AgentMessageRequests["runs.permissionMode"]

// Validate structure only. The runtime alone decides which modes a harness can apply.
export function validPermissionInput(runId: string, body: PermissionChange) {
  if (invalidRunId(runId)) return false
  const value = body.permission
  if (value === null) return true
  if (typeof value === "string") {
    const limit = permissionPolicy.limits.permission.value
    if (value.length > limit * 2) return false
    const points = Array.from(value)
    return points.length <= limit && points.every(point => {
      const code = point.codePointAt(0)!
      return code < 0xd800 || code > 0xdfff
    })
  }
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    typeof value.value === "string" && value.value.length > 0 &&
    value.value.length <= permissionPolicy.limits.value.value && !/\p{Cs}/u.test(value.value) && value.value.trim() === value.value
}

// JSON.parse keeps the last value of a repeated key. In a valid JSON object,
// each top-level colon outside a string must correspond to one surviving key.
function receiptFields(text: string) {
  let quoted = false, depth = 0, fields = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted && char === "\\") i++
    else if (char === '"') quoted = !quoted
    else if (!quoted) {
      if (char === "{" || char === "[") depth++
      else if (char === "}" || char === "]") depth--
      else if (char === ":" && depth === 1) fields++
    }
  }
  return fields
}

export async function readPermissionReceipt(response: Response, runId: string) {
  if (!response.ok || response.status !== 200 || invalidRunId(runId)) return null
  let text: string, body: unknown
  try {
    text = await response.text()
    body = JSON.parse(text)
  } catch { return null }
  if (!body || typeof body !== "object" || Array.isArray(body) || receiptFields(text) !== Object.keys(body).length ||
    !("ok" in body) || body.ok !== true || !("runId" in body) || body.runId !== runId ||
    !("applied" in body) || "error" in body || "errorCode" in body || "code" in body ||
    "errorInfo" in body || "status" in body || "statusCode" in body) return null
  if (body.applied === live && !("reason" in body)) return { ok: true, runId, applied: live } as const
  if (body.applied !== next) return null
  if (!("reason" in body)) return { ok: true, runId, applied: next } as const
  return typeof body.reason === "string" ? { ok: true, runId, applied: next, reason: body.reason } as const : null
}
`
