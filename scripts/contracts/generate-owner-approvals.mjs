import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { workspace } from "./operation-inventory-http.mjs"
import { readRustConstant, readTypeScriptConstant, stripRustComments } from "./wire-constant-readers.mjs"

const output = "lib/generated/contracts/workspace-routes/owner-approvals"
const shell = "desktop/src-tauri/src/"
const rust = "desktop/native/rust/"
const missions = rust + "codevalanche-missions/src/"
const project = rust + "codevalanche-projects/src/"
const compact = input => stripRustComments(input).replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : "")
function requireOwner(value, part) {
  if (!value) throw Error("Owner approvals mismatch: " + part)
  return value
}

export function ownerApprovalsOperation(read) {
  const declaration = stripRustComments(read(shell + "native_route_extensions/missions_owner_approvals.rs"))
  const match = [...declaration.matchAll(/owner_read!\((\{[^]*?\})\);/gu)]
  requireOwner(match.length === 1, "declaration")
  const questions = read(missions + "questions.rs")
  const op = JSON.parse(match[0][1].replace(/"(?:\\.|[^"\\])*"|\b[A-Z][A-Z_0-9]*\b/gu,
    key => key.startsWith('"') ? key : JSON.stringify(readRustConstant(questions, key).value)))
  const { response, limits, deadlines, errors } = op.policy
  const src = file => compact(read(file))
  const routes = src(shell + "native_route_extensions/missions.rs")
  const branch = routes.split('(Kind::Approvals,"GET")=>{')[1]?.split('(Kind::OwnerCards,')[0] ?? ""
  requireOwner(op.method === "GET" && op.action === "workspace.read" && op.policy.request.path === "workspaceId" &&
    op.policy.request.reject.join("") === "/\\" && routes.includes("!id.is_empty()&&!id.contains(['/','\\\\'])") &&
    routes.includes('path.strip_prefix("/api/codevalanche/workspaces/")') &&
    routes.includes('"' + op.path.split("/:param/")[1] + '"=>Kind::Approvals,') &&
    op.path.startsWith(workspace) &&
    branch.includes("admit(request.session,&workspace,owner_approvals::READ.action)") &&
    branch.includes("open_actions(&missions.store,&workspace)") &&
    branch.includes("ok((owner_approvals::READ.response)(actions,missions.approvals_extras(&workspace)))") &&
    branch.includes("Err(error)=>owner_approvals::failure(&error)") && branch.includes("returnOk(unavailable())") &&
    routes.includes('body["ok"]=json!(true);answer(' + response.status + ',body)'), "route")
  requireOwner(compact(declaration).includes('letmutview=json!({"openActions":actions});') &&
    compact(declaration).includes("view.extend(extras);") && compact(declaration).includes("json!(Page(&view))") &&
    compact(declaration).includes("OwnerRead{action:$action,response:view}") &&
    response.fields.join() === "ok,openActions,ownerQuestions,checkRequests,routineProposals,startPlan", "envelope")
  const action = src(shell + "native_composition/missions_approvals.rs")
  const kinds = response.actionKinds
  requireOwner(action.includes('json!({"actionId":row.action_id,"kind":row.kind,"target":row.target,"action":row.action,"state":row.state.as_str(),"from":from})') &&
    action.includes('ApprovalAction::GitPush{..}=>"' + kinds.push + '",') &&
    action.includes('ApprovalAction::GitRaw{..}=>"' + kinds.raw + '",') &&
    action.includes('ApprovalAction::HarnessCommand{..}=>"' + kinds.command + '",') &&
    action.includes('json!({"coordinator":false,"title":title})') &&
    stripRustComments(read(missions + "approvals.rs")).includes("WHERE workspace_id IN (?1, '') AND state IN ('pending', 'unknown') ORDER BY") &&
    response.actionStates.join() === "pending,unknown", "open actions")
  const q = compact(questions)
  requireOwner(q.includes("filter(|q|q.state==QuestionState::Open).map(OwnerQuestion::as_json)") &&
    q.includes('"ownerQuestions":open,"checkRequests":self.check_requests_json(workspace_id),"routineProposals":self.routine_proposals_json(workspace_id),"startPlan":self.plan_view(workspace_id).unwrap_or(Value::Null),') &&
    q.includes('json!({"label":o.label,"consequence":o.consequence})') &&
    q.includes('"requestId":self.request_id,"question":self.question,') &&
    q.includes('"recommended":self.recommended,"state":self.state.as_str(),"atMs":self.created_at_ms,') &&
    q.includes("!(OPTIONS_MIN..=OPTIONS_MAX).contains(&options.len())") && q.includes("ifrecommended>=options.len()") &&
    q.includes("text.chars().count()>max") && q.includes('filter(|p|p.state=="open")'), "questions")
  const verify = src(missions + "verify.rs")
  requireOwner(verify.includes('json!({"id":request_id,"command":command,"cwd":cwd,"timeoutSec":timeout,"proposedProtectedPaths":protected,"agentId":agent.agent_id,"atMs":now})') &&
    verify.includes('json!({"id":id,"kind":"' + response.setup + '","command":command,"cwd":null,'), "checks")
  const plan = src(missions + "plan.rs")
  requireOwner(plan.includes('json!({"planId":plan.id,"state":plan.state,"atMs":plan.at_ms,"parts":parts,"chosen":chosen})') &&
    plan.includes("matches!(p.state,PlanStage::Open|PlanStage::Starting)") &&
    plan.includes('"title":text(&part.item,"title"),"instructions":text(&part.item,"instructions"),"result":text(&part.item,"result"),"check":text(&part.item,"check"),') &&
    plan.includes('"model":text(&part.item,"model"),"modelName":part.model_name,"effort":text(&part.item,"effort"),"steps":part.item["steps"],"after":waits(&part.after),') &&
    plan.includes('"part":c.part,"model":c.model,"effort":c.effort,"agent":c.agent,"agentTitle":c.agent.as_deref().and_then(title),"after":waits(&c.after),'), "plan")
  const routines = src(missions + "routines.rs")
  requireOwner(routines.includes("pubstructRoutineProposal{pubrequest_id:String,pubtitle:String,pubprompt:String,pubschedule:RoutineSchedule,pubstate:String,pubat_ms:i64,}") &&
    routines.includes("if!" + JSON.stringify(response.presets) + ".contains(&schedule.preset.as_str())") &&
    routines.includes("title.chars().count()>" + limits.title.value + "||prompt.trim().is_empty()") &&
    routines.replaceAll("_", "").includes("prompt.chars().count()>" + limits.prompt.value + "{") &&
    routines.includes("!(" + limits.firstDay.value + "..=" + limits.lastDay.value + ").contains(&day)") &&
    routines.includes("|h|h<" + limits.hourExclusive.value + ")") &&
    routines.includes("|m|m<" + limits.minuteExclusive.value + ")"), "routine")
  requireOwner(routes.includes('json!({"ok":false,"error":error.code,"message":error.message})') &&
    routes.includes('ifmatches!(error.status,400|401){error.status}else{409}') &&
    response.failureStatuses.join() === "400,401,409" && response.units.atMs === "epochMilliseconds" &&
    response.units.timeoutSec === "seconds" &&
    src(project + "http.rs").includes('letmutbody=json!({"ok":false,"error":error.message});if!error.code.is_empty(){body["code"]=json!(error.code)') &&
    routes.includes('fnunavailable()->ExtensionResponse{failure(&MissionsError::new(503,"' + errors[0] + '",') &&
    src(missions + "error.rs").includes('MissionsError::new(500,"' + errors[1] + '",') &&
    errors.slice(2).every(code => src(project + "context.rs").includes('"' + code + '"')), "errors")
  requireOwner(deadlines.engine.unit === "ms" && deadlines.attempt.unit === "ms" &&
    deadlines.engine.value === null && deadlines.attempt.value ===
    readTypeScriptConstant(read("lib/client-runtime/studioRequest.ts"), "STUDIO_REQUEST_TIMEOUT_MS").value, "deadline")
  const units = {
    items: ["minOptions", "maxOptions"], unicodeScalars: ["question", "label", "consequence", "title", "prompt"],
    weekday: ["firstDay", "lastDay"], hours: ["hourExclusive"], minutes: ["minuteExclusive"],
  }
  for (const [unit, keys] of Object.entries(units)) {
    requireOwner(keys.every(key => limits[key]?.unit === unit && Number.isSafeInteger(limits[key].value) &&
      limits[key].value > 0), unit)
  }
  requireOwner(response.open === "open" && response.planStates.join() === "open,starting" &&
    response.openActions.join() === "actionId,kind,target,action,state,from" &&
    response.origin.join() === "coordinator,title" && response.option.join() === "label,consequence" &&
    response.question.join() === "requestId,question,options,recommended,state,atMs" &&
    response.check.join() === "id,command,cwd,timeoutSec,proposedProtectedPaths,agentId,atMs" &&
    response.routine.join() === "requestId,title,prompt,schedule,state,atMs" &&
    response.schedule.join() === "preset,time,weekday" && response.plan.join() === "planId,state,atMs,parts,chosen" &&
    response.part.join() === "title,instructions,result,check,model,modelName,effort,steps,after" &&
    response.choice.join() === "part,model,effort,agent,agentTitle,after" && response.after.join() === "part,agent,title" &&
    response.refusal.join() === "ok,error,message,reason,stillRunning,current" &&
    response.admissionRefusal.join() === "ok,error,code", "fields")
  return op
}

// Rust supplies both the members and their wire types. Only display refinements,
// historical omissions and relationships between fields belong to the client.
function renderOwnerRows(rows) {
  const scalar = { Id: "id", Text: "z.string()", Nullable: "nullable", Bool: "z.boolean()", Index: "index",
    Words: "z.array(z.string())", Opaque: "z.unknown()", Empty: "z.null()" }
  const optional = new Set([
    "Source.title", "Action.kind", "Action.target", "Question.atMs", "Question.chosen", "Question.freeAnswer",
    "Check.cwd", "Check.agentId", "Check.kind", "Check.atMs", "Check.timeoutSec", "Check.proposedProtectedPaths",
    "Routine.atMs", "Schedule.time", "Schedule.weekday", "Part.modelName", "Part.steps", "Failure.reason",
    "Failure.stillRunning", "Failure.current",
  ])
  const refinements = {
    "Action.state": "z.enum(response.actionStates)", "Question.state": "z.literal(response.open)",
    "Question.question": "scalarText(limits.question.value)", "Choice.label": "scalarText(limits.label.value)",
    "Choice.consequence": "scalarText(limits.consequence.value)", "Check.command": "text",
    "Check.kind": "z.literal(response.setup)", "Routine.state": "z.literal(response.open)",
    "Routine.title": "scalarText(limits.title.value)", "Routine.prompt": "scalarText(limits.prompt.value)",
    "Schedule.preset": "z.enum(response.presets)", "Plan.state": "z.enum(response.planStates)",
    "Schedule.time": String.raw`z.string().regex(/^\d\d:\d\d$/u).refine(t => Number(t.slice(0, 2)) < limits.hourExclusive.value && Number(t.slice(3)) < limits.minuteExclusive.value)`,
    "Schedule.weekday": "index.min(limits.firstDay.value).max(limits.lastDay.value)",
    "Failure.ok": "z.literal(false)",
  }
  const suffix = {
    "Question.options": ".min(limits.minOptions.value).max(limits.maxOptions.value)",
    "Plan.parts": ".min(1)", "Plan.chosen": ".nullish()", "Action.from": ".nullish()",
  }
  function field(name, key, kind) {
    const path = name + "." + key
    const base = scalar[kind] ?? (kind.startsWith("[") ? "z.array(" + kind.slice(1, -1) + "Row)" :
      kind.startsWith("(") ? kind.slice(1, -1) + "Row" : null)
    requireOwner(base, path)
    return key + ": " + (refinements[path] ?? base) + (suffix[path] ?? "") + (optional.has(path) ? ".optional()" : "")
  }
  function shape(name, keys = Object.keys(rows[name])) {
    return "{ " + keys.map(key => field(name, key, rows[name][key])).join(", ") + " }"
  }
  const lines = []
  for (const name of ["Source", "Command", "Choice", "Schedule", "Dependency", "Part", "Selection", "Action",
    "Question", "Check", "Routine", "Plan", "Failure"]) {
    if (name === "Dependency") {
      lines.push("const DependencyRow = z.union([z.strictObject(" + shape(name, ["part"]) +
        "), z.strictObject(" + shape(name, ["agent", "title"]) + ")])")
      continue
    }
    const scoped = ["Action", "Question", "Check", "Routine", "Plan"].includes(name)
    lines.push("const " + name + "Row = " + (scoped ? "scoped.extend(" : "z.object(") +
      shape(name) + ")" + (["Source", "Command", "Failure"].includes(name) ? ".loose()" : ""))
  }
  lines.push("const ownerRows = {")
  for (const [key, kind] of Object.entries(rows.Page)) {
    const name = kind.slice(1, -1).trim()
    lines.push("  " + key + ": " + name + "Row,")
  }
  lines.push("} as const",
    "/** The plan as it waits for the owner, and what the owner chose for each part. */",
    "export type OwnerStartPlan = Pick<z.infer<typeof PlanRow>, " + Object.keys(rows.Plan).map(key => JSON.stringify(key)).join(" | ") + ">")
  return lines.join("\n")
}

// The standalone drift guard can replay the last compiled export offline.
export function ownerApprovalsOutputs(op, rows = JSON.parse(readFileSync(new URL("../../" + output + ".rows.json", import.meta.url), "utf8"))) {
  const json = JSON.stringify(op, null, 2)
  return new Map([[output + ".json", json + "\n"], [output + ".ts", [
    "// Generated by scripts/contracts/generate-owner-approvals.mjs.",
    'import { z } from "zod"',
    'import { studioRequest } from "../../../client-runtime/studioRequest.ts"',
    'import { codevalancheRoutePath } from "./index.ts"',
    'import type { ProjectsCheckRequest, ProjectsOwnerQuestion, ProjectsRoutineProposal } from "../../../projects/codevalancheProjectsView.ts"',
    "",
    "export const ownerApprovalsPolicy = " + json + " as const",
    CLIENT.replace("/* compiled rows */", renderOwnerRows(rows)),
  ].join("\n")]])
}

const CLIENT = String.raw`
const { method, path, policy } = ownerApprovalsPolicy
const { response, limits } = policy
const id = z.string().refine(value => value.trim().length > 0 && value.trim() === value)
const text = z.string().refine(value => value.trim().length > 0)
const scalarText = (limit: number) => text.refine(value => {
  let n = 0
  for (const _char of value) if (++n > limit) return false
  return true
})
const index = z.number().int().nonnegative()
const nullable = z.string().nullable()
const scoped = z.object({ workspaceId: id.optional() }).loose()
/* compiled rows */
const action = ownerRows.openActions.refine(row => !row.kind || row.kind === row.action.kind)
const question = ownerRows.ownerQuestions.refine(row => row.recommended < row.options.length)
const check = ownerRows.checkRequests
const routine = ownerRows.routineProposals
const plan = ownerRows.startPlan.refine(row => row.parts.every((item, at) => item.after.every(edge =>
  !("part" in edge) || (edge.part < row.parts.length && edge.part !== at))) &&
  (!row.chosen || (new Set(row.chosen.map(c => c.part)).size === row.chosen.length &&
    row.chosen.every(c => c.part < row.parts.length &&
      c.after.every(edge => !("part" in edge) || (edge.part < row.parts.length && edge.part !== c.part))))))
const envelope = scoped.extend({ ok: z.literal(true) })
export type OwnerApprovalPage = {
  openActions: readonly Partial<Record<typeof response.openActions[number], unknown>>[]
  coordinator?: { ownerQuestions: ProjectsOwnerQuestion[]; checkRequests: ProjectsCheckRequest[]
    routineProposals: ProjectsRoutineProposal[]; startPlan?: OwnerStartPlan | null }
  incomplete?: true
}

function validPlan(value: unknown): value is OwnerStartPlan {
  return plan.safeParse(value).success
}

type Readable = (value: unknown) => boolean
export function readOwnerApprovalPage(value: unknown, readable: Readable, workspaceId?: string): OwnerApprovalPage | null {
  const page = envelope.safeParse(value).data
  if (!page || (workspaceId && page.workspaceId !== undefined && page.workspaceId !== workspaceId) ||
      ["error", "reason", "code", "errorInfo", "failure", "partial", "incomplete"].some(key => key in page)) return null
  const coordinator = ["ownerQuestions", "checkRequests", "routineProposals", "startPlan"].some(key => key in page)
  // Older payloads carried only the former requests and tool marks. They never authorize a card.
  if (!Array.isArray(page.openActions) && !(page.openActions == null && Array.isArray(page.requests)) &&
      !(workspaceId === undefined && page.openActions === undefined && coordinator)) return null
  let incomplete = false
  const rows = <T extends { workspaceId?: string }>(source: unknown, schema: z.ZodType<T>, key: keyof T & string) => {
    if (source === undefined) return []
    if (!Array.isArray(source)) { incomplete = true; return [] }
    const accepted = new Map<string, T>()
    const seen = new Set<string>()
    for (const raw of source) {
      const identity: unknown = raw && typeof raw === "object" ? raw[key] : undefined
      if (typeof identity !== "string") { incomplete = true; continue }
      if (seen.has(identity)) { incomplete = true; accepted.delete(identity); continue }
      seen.add(identity)
      if ("error" in raw || "code" in raw || "errorInfo" in raw || raw.ok === false) { incomplete = true; continue }
      const row = schema.safeParse(raw).data
      if (!row || (workspaceId && row.workspaceId !== undefined && row.workspaceId !== workspaceId)) {
        incomplete = true
        continue
      }
      accepted.set(identity, row)
    }
    return [...accepted.values()]
  }
  const openActions = rows(page.openActions ?? [], action, "actionId")
    .filter(row => {
      if (row.state === response.actionStates[0] || readable(row.action)) return true
      incomplete = true
      return false
    })
  const ownerQuestions = rows(page.ownerQuestions, question, "requestId")
  const checkRequests = rows(page.checkRequests, check, "id")
  const routineProposals = rows(page.routineProposals, routine, "requestId")
  const startPlan = validPlan(page.startPlan) &&
    (!workspaceId || !("workspaceId" in page.startPlan) || page.startPlan.workspaceId === workspaceId) ? page.startPlan : null
  if (page.startPlan != null && !startPlan) incomplete = true
  if (workspaceId && incomplete && !openActions.length && !ownerQuestions.length && !checkRequests.length && !routineProposals.length && !startPlan) return null
  return { openActions, ...(coordinator ? { coordinator: { ownerQuestions, checkRequests, routineProposals, startPlan } } : {}),
    ...(incomplete ? { incomplete: true } : {}) }
}

async function requestOwnerApprovalPage(workspaceId: string, readable: Readable, signal?: AbortSignal) {
  if (signal?.aborted || !workspaceId || workspaceId === "." || workspaceId === ".." ||
      policy.request.reject.some(c => workspaceId.includes(c))) return { kind: "unavailable" } as const
  const answer = await studioRequest<unknown>(codevalancheRoutePath(path, workspaceId), {
    method, cache: "no-store", credentials: "same-origin", signal, timeoutMs: policy.deadlines.attempt.value,
  })
  if (signal?.aborted) return { kind: "unavailable" } as const
  if (!answer.ok) {
    if (answer.failure === "invalid_json") return { kind: "invalid" } as const
    if (answer.failure !== "http") return { kind: "unavailable" } as const
    const refusal = FailureRow.safeParse(answer.body).data
    if (refusal && response.failureStatuses.some(status => status === answer.status) && !("openActions" in refusal)) {
      return refusal.error === policy.errors[0] ? { kind: "unavailable" } as const : { kind: "refused", refusal } as const
    }
    const admission = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() }).loose().safeParse(answer.body).data
    return admission && !("message" in admission) && !("openActions" in admission)
      ? { kind: "refused", refusal: admission } as const : { kind: "invalid" } as const
  }
  const page = answer.status === response.status ? readOwnerApprovalPage(answer.body, readable, workspaceId) : null
  return page ? { kind: "ok", page } as const : { kind: "invalid" } as const
}

export async function fetchOwnerApprovalPage(workspaceId: string, readable: Readable, signal?: AbortSignal) {
  const result = await requestOwnerApprovalPage(workspaceId, readable, signal)
  return result.kind === "ok" ? result.page : null
}
`

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const read = file => readFileSync(file, "utf8").replaceAll("\r", "")
  let op = ownerApprovalsOperation(read)
  let rows
  if (process.argv.includes("--from-stdin")) {
    const prefix = "CV_OWNER_APPROVALS "
    const lines = readFileSync(0, "utf8").split(/\r?\n/u).filter(line => line.startsWith(prefix))
    requireOwner(lines.length === 1, "compiled approvals export")
    const { rows: schema, operation: compiled } = JSON.parse(lines[0].slice(prefix.length))
    requireOwner(schema && JSON.stringify(compiled) === JSON.stringify(op), "compiled operation")
    op = compiled
    rows = schema
    const saved = JSON.stringify(rows, null, 2) + "\n"
    if (process.argv.includes("--check")) requireOwner(read(output + ".rows.json") === saved, "compiled rows")
    else writeFileSync(output + ".rows.json", saved)
  }
  const outputs = ownerApprovalsOutputs(op, rows)
  for (const [file, text] of outputs) {
    if (process.argv.includes("--check")) requireOwner(read(file) === text, file)
    else writeFileSync(file, text)
  }
}
