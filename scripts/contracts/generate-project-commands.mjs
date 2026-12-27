import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stripRustComments, readRustConstant } from "./wire-constant-readers.mjs"

export const projectCommandsOutput = "lib/generated/contracts/workspace-routes/project-commands.ts"
const need = (condition, name) => {
  if (!condition) throw Error("Project task commands: " + name)
  return condition
}
const compact = input => input.replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : "")
const has = (source, part) => need(source.includes(compact(part)), part)
const one = (source, pattern) => {
  const values = [...source.matchAll(pattern)]
  need(values.length === 1, pattern)
  return values[0]
}

const words = text => [...text.matchAll(/"([a-z_]+)"/gu)].map(match => match[1])
const enumeration = (source, name, kind) => {
  const arms = one(source, new RegExp("fn" + name + "\\(self\\)->&'staticstr\\{matchself\\{([^{}]+)\\}\\}", "gu"))[1]
  const entries = arms.split(",").filter(Boolean)
  const arm = new RegExp("^(?:" + kind + "::[A-Za-z]+\\|)*" + kind + '::[A-Za-z]+=>"([a-z_]+)"$', "u")
  return [...new Set(entries.map(entry => need(arm.exec(entry), name + " " + entry)[1]))]
}

export function renderProjectCommands(read) {
  const missions = "desktop/native/rust/codevalanche-missions/src/"
  const src = file => read(missions + file + ".rs")
  const rust = file => compact(stripRustComments(src(file)))
  const api = compact(stripRustComments(read("desktop/src-tauri/src/native_route_extensions/missions.rs")))
  const base = one(api, /letrest=path\.strip_prefix\("([^"]+)"\)\.or_else/gu)[1]
  const path = base + ":param/" + one(api, /"([^"]+)"=>Kind::Projects,/gu)[1]
  const method = one(api, /\(Kind::Projects,"(POST)"\)=>\{[^]*?self\.post_projects\(&ctx,request\.session,&workspace,&body\)/gu)[1]
  need(method === "POST", "projects POST")
  has(api, 'let action = body["action"].as_str().unwrap_or("");')
  has(api, 'let number = |key: &str| body[key].as_u64();')
  const task = one(api, /"task"=>\{(let\(Some\(agent\),Some\(task\),Some\(revision\)\)=[^]*?)\}"check_approve"/gu)[1]
  has(task, 'let (Some(agent),Some(task),Some(revision)) = (body["assignmentId"].as_str(),body["taskAction"].as_str(),number("expectedTaskRevision")) else {return Ok(invalid());};')
  const repeat = one(task, /iftask=="([a-z_]+)"\{returnOk\(matchmissions\.repeat_check\(workspace,agent\)\{Ok\(_\)=>ok\(json!\(\{"started":true\}\)\),Err\(error\)=>failure\(&error\),\}\);\}/gu)[1]
  const bytes = Number(one(task, /letapplied=missions\.task_action_intent\(workspace,agent,Some\(revision\),task,body\["note"\]\.as_str\(\),body\["requestId"\]\.as_str\(\)\.filter\(\|id\|!id\.is_empty\(\)&&id\.len\(\)<=(\d+)\)\);/gu)[1])
  need(bytes > 0 && Number.isSafeInteger(bytes), "requestId bytes")
  has(task, 'applied.and_then(|_| missions.store.project(workspace)?.ok_or_else(|| MissionsError::not_found("projects_mode_unavailable", "")))')
  has(api, 'Ok(match outcome.and_then(|p| state_body(&p)) {Ok(state)=>ok(json!({"state":state})),Err(error)=>failure(&error),})')
  has(api, 'fn ok(mut body: Value) -> ExtensionResponse { body["ok"] = json!(true); answer(200,body) }')
  has(api, 'fn invalid() -> ExtensionResponse { answer(400,json!({"ok":false,"error":"projects_command_invalid"})) }')
  has(api, 'let status = if matches!(error.status,400|401) {error.status} else {409};let mut body=json!({"ok":false,"error":error.code,"message":error.message});')
  has(api, 'if !error.running.is_empty() {body["stillRunning"]=json!(error.running);}')
  has(api, 'if let Some(current)=&error.current { body["current"]=current.clone(); } (status, body)')
  has(api, 'let (status, body) = failure_body(error); answer(status, body)')
  has(api, 'let agents = missions.store.agents(&project.workspace_id)?;')
  has(api, 'Ok(views::public_state(project,&agents,working))')
  const engine = rust("engine/owner_task")
  const accept = one(engine, /ifmatches!\(action,("[a-z_]+"(?:\|"[a-z_]+")*)\)\{(?:#\[cfg\(test\)\][^;]+;)?returnself\.accepted/gu)[1]
  const other = one(engine, /matchaction\{([^]*?)other=>self\.owner_task_action\(workspace_id,&agent,other,note\),\}/gu)[1]
  const direct = [...other.matchAll(/("[a-z_]+"(?:\|"[a-z_]+")*)=>/gu)].flatMap(match => words(match[1]))
  one(engine, /MissionsError::conflict\("projects_task_revision_stale","(?:\\.|[^"\\])*",\)\.with_current\(stale_task\(&agent,expected\)\)/gu)
  has(engine, 'json!({"assignmentId": agent.agent_id, "assignmentRevision": agent.revision, "readRevision":read,"state":crate::views::task_state(agent,false),"changed":["revision","state"]})')
  const owner = rust("owner_actions")
  const prefix = one(owner, /action\.strip_prefix\("([a-z_]+)"\)\.and_then\(OwnerAction::parse\)\.filter\(\|w\|\*w!=OwnerAction::Wrote\)/gu)[1]
  const arms = one(owner, /fnparse\(word:&str\)->Option<Self>\{Some\(matchword\{([^{}]*)_=>returnNone,\}\)\}/gu)[1]
  const parsing = arms.split(",").filter(Boolean).map(arm =>
    need(/^"([a-z_]+)"=>OwnerAction::([A-Za-z]+)$/u.exec(arm), arm))
  const owners = parsing.filter(([, , arm]) => arm !== "Wrote").map(([, word]) => word)
  const rename = prefix + one(arms, /"([a-z_]+)"=>OwnerAction::Renamed/gu)[1]
  has(owner, 'OwnerAction::Renamed=>self.rename_agent(workspace_id,&agent.agent_id,note.unwrap_or_default())?')
  const title = readRustConstant(src("engine"), "TITLE_MAX")
  need(title.type === "usize" && Number.isSafeInteger(title.value) && title.value > 0, "title characters")
  has(rust("engine/agents"), 'let title=title.split_whitespace().collect::<Vec<_>>().join(" "); if title.is_empty() || title.chars().count()>TITLE_MAX {')
  const actions = [repeat, ...words(accept), ...direct, ...owners.map(word => prefix + word)]
  need(actions.length === new Set(actions).size && !actions.some(action => action.startsWith("merge_")), "task verbs")
  const views = rust("views")
  const coordinator = readRustConstant(src("views"), "COORDINATOR_THREAD")
  need(coordinator.kind === "string" && coordinator.value, "thread id")
  has(views, 'threads.insert(COORDINATOR_THREAD.into(),json!({"threadId":COORDINATOR_THREAD,"conversationId":project.coordinator_conversation_id,"role":"coordinator","status":if coordinator_working{"working"}else{"idle"},"title":"Coordinator"}),);')
  has(views, 'for agent in agents { threads.insert(agent.agent_id.clone(),json!({"threadId":agent.agent_id,"conversationId":agent.conversation_id,"role":"worker","status":agent.state.thread_status(),"title":agent.title,"parentThreadId":COORDINATOR_THREAD}),); }')
  has(views, 'let mut body=json!({"mode":"coordinator","lifecycle":project.lifecycle.as_str(),"coordinatorThreadId":COORDINATOR_THREAD,')
  has(views, '"workspaceIds":[project.workspace_id],')
  has(views, 'json!({"revision":revision(project,agents),"controllerTerm":0,"project":body,"threads":threads,"operations":{},"assignments":{},"attentionItems":{},"targetSnapshots":{},})')
  has(views, 'fn revision(project:&Project,agents:&[Agent])->u64')
  has(views, 'if agent.stopping(){"working"}else if passed{"verified"}else if agent.state==AgentState::Idle&&agent.waiting_reason.as_deref()==Some(crate::model::STOPPED_IN_TURN){"stopped"}else{agent.shown_state().ui_task_state()}')
  const model = rust("model")
  const statuses = enumeration(model, "thread_status", "AgentState")
  const lifecycle = enumeration(model.slice(model.indexOf("implLifecycle{")).split("fnparse(")[0], "as_str", "Lifecycle")
  const staleStates = [...new Set([...enumeration(model, "ui_task_state", "AgentState"), "working", "stopped"])]
  const manual = rust("project_commands")
  const [, run, stop] = one(api, /ifmatches!\(action,"([a-z_]+)"\|"([a-z_]+)"\)\{returnOk\(matchmissions\.manual_check\(workspace,&ctx\.tenant_id,&ctx\.owner_id,body\)\{Ok\(last\)=>ok\(json!\(\{"last":last\}\)\),Err\(error\)=>failure\(&error\),\}\);\}/gu)
  has(manual, 'body["confirmed"]!=true{return Err(refused());}')
  has(manual, 'if body["action"]=="' + stop + '"{')
  has(manual, 'if receipt["id"]!=body["runId"]||receipt["status"]!="running"{return Err(refused());}run.stop.store(true,Ordering::Release);return Ok(receipt);')
  has(manual, 'if body["action"]!="' + run + '"||self.store.restore_pending()?{return Err(refused());}')
  has(manual, 'let expected=&body["expected"];')
  has(manual, 'self.command_target(&p,entry,&mut GitHeads::new()).filter(|t|t==expected).ok_or_else(refused)?')
  has(manual, 'if previous["status"]=="running"||previous["id"]!=body["previousId"]{return Err(refused());}')
  has(manual, 'let last=json!({"id":id,"target":target,"status":"running","startedAtMs":now});')
  has(manual, 'runs.insert(scope,ManualCheck{last:state,stop});Ok(last)')
  const length = Number(one(manual, /letid=crate::engine::hex\(&spec\.output_path\.to_string_lossy\(\),(\d+)\);/gu)[1])
  has(rust("engine"), 'digest.iter().map(|b|format!("{b:02x}")).collect::<String>()[..n].to_owned()')
  need(length > 0 && length <= 64, "run id length")
  const literal = JSON.stringify
  return `// Generated by scripts/contracts/generate-project-commands.mjs. Do not edit.
import { z } from "zod"
import { projectCommandTarget, type ProjectViewMap } from "./project-views.ts"

export const projectCommandPath = ${literal(path)}
export const projectCommandMethod = ${literal(method)}
const coordinator = ${literal(coordinator.value)}
const actions = ${literal(actions)} as const
const owners = ${literal(owners)} as const
export type ProjectTaskAction = (typeof actions)[number]
export type ProjectOwnerAction = (typeof owners)[number]
export function projectOwnerAction(what: ProjectOwnerAction) {
  return ${literal(prefix)} + what
}

const uint = z.number().int().nonnegative().safe()
const text = z.string().refine(value => !/\\p{Surrogate}/u.test(value))
const id = text.refine(value => value.length > 0)
const taskRequest = z.strictObject({
  action: z.literal("task"), taskAction: z.enum(actions), assignmentId: id,
  expectedTaskRevision: uint, note: text.optional(),
  requestId: id.refine(value => new TextEncoder().encode(value).length <= ${bytes}).optional(),
})
type Task = z.infer<typeof taskRequest>

export function readProjectTaskRequest(value: unknown): Task | null {
  const request = taskRequest.safeParse(value).data
  if (!request || request.assignmentId === coordinator) return null
  if (request.taskAction === ${literal(rename)}) {
    const title = request.note?.split(/\\p{White_Space}+/u).filter(Boolean).join(" ")
    if (!title || [...title].length > ${title.value}) return null
  }
  return request
}

const control = z.object({
  threadId: z.literal(coordinator), role: z.literal("coordinator"), title: z.literal("Coordinator"),
  conversationId: id, status: z.enum(["working", "idle"]),
})
const worker = z.object({
  threadId: id, role: z.literal("worker"), parentThreadId: z.literal(coordinator), conversationId: id,
  title: text, status: z.enum(${literal(statuses)}),
})
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const projectEnvelope = z.looseObject({ ok: z.boolean() })
// JSON.parse keeps the last duplicate. A valid JSON document has one colon outside
// strings for every surviving object member, including in the echoed command target.
export async function readProjectCommandBody(response: Response): Promise<unknown> {
  const text = await response.text()
  let members = 0
  let value: unknown
  try {
    value = JSON.parse(text, (_key: string, item: unknown) => {
      if (record(item)) members += Object.keys(item).length
      return item
    })
  } catch { return null }
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\\\") i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ":" && --members < 0) return null
  }
  return members === 0 ? projectEnvelope.safeParse(value).data ?? null : null
}

// Read-only views retain old targets. A command requires the full native target.
const target = projectCommandTarget.strict().required()
const runId = z.string().regex(/^[0-9a-f]{${length}}$/u)
const run = ${literal(run)}
const stop = ${literal(stop)}
const manual = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal(run), confirmed: z.literal(true), expected: target, previousId: runId.optional() }),
  z.strictObject({ action: z.literal(stop), confirmed: z.literal(true), runId }),
])
const active = z.strictObject({
  ok: z.literal(true), last: z.strictObject({ id: runId, status: z.literal("running"), target, startedAtMs: uint }),
})
export type ProjectCommand =
  | { action: typeof run; expected: ProjectViewMap["project_commands"]["commands"][number]; previousId?: string }
  | { action: typeof stop; runId: string }

export function readManualCommand(body: unknown, workspaceId: string) {
  if (!record(body) || (body.action !== run && body.action !== stop)) return undefined
  const command = manual.safeParse(body).data
  if (!command || (command.action === run && command.expected.workspace !== workspaceId)) return null
  return command
}

export function projectCommandAcknowledgement(
  body: unknown, status: number, workspaceId: string, command: z.infer<typeof manual>,
): string | null {
  const receipt = status === 200 ? active.safeParse(body).data?.last : undefined
  if (!receipt || receipt.target.workspace !== workspaceId) return null
  // A stop confirms the request against the running receipt. The next view shows its actual outcome.
  if (command.action === stop) return receipt.id === command.runId ? receipt.id : null
  if (receipt.id === command.previousId) return null
  const expected: Record<string, unknown> = command.expected
  return Object.entries(receipt.target).every(([key, value]) => value === expected[key]) ? receipt.id : null
}

const map = z.custom<Record<string, unknown>>(record)
const stateReply = z.strictObject({
  ok: z.literal(true),
  state: z.object({
    revision: uint, controllerTerm: z.literal(0),
    project: z.object({
      mode: z.literal("coordinator"), lifecycle: z.enum(${literal(lifecycle)}),
      coordinatorThreadId: z.literal(coordinator), workspaceIds: z.tuple([id]),
    }),
    threads: map, operations: map, assignments: map, attentionItems: map, targetSnapshots: map,
  }),
})
export { stateReply as projectStateReceipt, control as projectControlThread }
const started = z.strictObject({ ok: z.literal(true), started: z.literal(true) })
const current = z.object({
  assignmentId: id, assignmentRevision: uint, readRevision: uint, state: z.enum(${literal(staleStates)}),
  changed: z.tuple([z.literal("revision"), z.literal("state")]),
})
const refusal = z.object({
  ok: z.literal(false), error: id, message: text.optional(), stillRunning: z.array(text).optional(),
  current: z.unknown().optional(),
})

// The caller needs an acknowledgement, not a second view of unrelated tasks or project settings.
export function readProjectTaskReply(
  value: unknown, status: number, workspaceId: string, request: Task,
): { ok: true } | { ok: false; error?: string; stillRunning?: string[]; current?: z.infer<typeof current> } {
  if (status === 400 || status === 409) {
    const failure = refusal.safeParse(value).data
    if (!failure) return { ok: false }
    const { error, stillRunning } = failure
    if (error === "projects_task_revision_stale" && status === 409) {
      const row = current.safeParse(failure.current).data
      if (row && row.assignmentId === request.assignmentId && row.readRevision === request.expectedTaskRevision
        && row.assignmentRevision !== row.readRevision) return { ok: false, error, current: row }
    }
    return { ok: false, error, stillRunning }
  }
  if (status !== 200) return { ok: false }
  if (request.taskAction === ${literal(repeat)}) return { ok: started.safeParse(value).success }
  const state = stateReply.safeParse(value).data?.state
  if (!state || state.project.workspaceIds[0] !== workspaceId || !Object.hasOwn(state.threads, coordinator)
    || !Object.hasOwn(state.threads, request.assignmentId)) return { ok: false }
  const lead = control.safeParse(state.threads[coordinator]).data
  const agent = worker.safeParse(state.threads[request.assignmentId]).data
  return { ok: !!lead && agent?.threadId === request.assignmentId && agent.conversationId !== lead.conversationId }
}
`
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const path = file => new URL("../../" + file, import.meta.url)
  const read = file => readFileSync(path(file), "utf8").replaceAll("\r", "")
  const output = renderProjectCommands(read)
  if (process.argv.includes("--check")) need(read(projectCommandsOutput) === output, "stale " + projectCommandsOutput)
  else writeFileSync(path(projectCommandsOutput), output)
}
