import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stripRustComments, readRustConstant } from "./wire-constant-readers.mjs"

export const projectViewsOutput = "lib/generated/contracts/workspace-routes/project-views.ts"
const compact = source => source.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
const json = JSON.stringify

function need(condition, label) {
  if (!condition) throw Error("Project views: " + label)
  return condition
}
function only(source, pattern, label) {
  const values = [...source.matchAll(new RegExp(pattern.source, "gu"))]
  need(values.length === 1, label)
  return values[0]
}
function positive(raw, label) {
  const value = Number(raw)
  need(Number.isSafeInteger(value) && value > 0, label)
  return value
}
function owns(source, ...parts) {
  for (const part of parts) need(source.includes(part), part.slice(0, 90))
}
function nativeStates(source, start, expected) {
  const match = source.split(start)
  need(match.length === 2, start)
  const arms = match[1].split("}")[0]
  const states = [...arms.matchAll(/=>"([a-z_]+)",/gu)].map(row => row[1])
  need(json(states) === json(expected), start + " alternatives")
  return states
}

function supplementalPolicy(source, missions, route) {
  const native = name => source(missions(name))
  const syntax = raw => compact(stripRustComments(raw))
  const rust = name => syntax(native(name))
  const number = (body, pattern, label) => positive(only(body, pattern, label)[1], label)
  const constant = (name, key) => readRustConstant(native(name), key).value
  const teamwork = syntax(source("desktop/src-tauri/src/native_route_extensions/missions_teamwork.rs"))
  owns(route, 'Some(name@("start"|"turns"))=>matchteamwork::read(&missions,workspace,name,q.get("assignmentId").map(String::as_str)){Ok(view)=>json!({"view":view}),',
    'matchusage_view(&missions,&project,&agents,&teamwork::usage_scope(q),&titles)',
    'json!({"view":links(ctx,session,&project,&agents,conversation)})',
    'codevalanche_missions::links::view(conversation,files,&mentions,&summaries,&redact)')
  owns(teamwork, '("turns",agent)=>missions.turns_view(workspace,agent.unwrap_or(codevalanche_missions::model::COORDINATOR)),',
    '(_,Some(agent))=>missions.agent_start_view(workspace,agent),(_,None)=>missions.next_start_view(workspace),',
    'letmutview=missions.usage_scoped(project,agents,titles,scope)?;',
    'view["budget"]=budget["budget"].clone();view["planPercent"]=budget["planPercent"].clone();view["planReadings"]=budget["planReadings"].clone();')

  const links = rust("links").split("#[cfg(test)]")[0]
  const conversationBytes = number(route, /Some\("links"\)=>\{letSome\(conversation\)=q\.get\("conversationId"\)\.filter\(\|c\|!c\.is_empty\(\)&&c\.len\(\)<=(\d+)\)/u, "link address bytes")
  const ownerChars = number(links, /owner\.is_empty\(\)\|\|owner\.len\(\)>(\d+)\|\|!owner\.starts_with/u, "PR owner")
  const repoChars = number(links, /repo\.is_empty\(\)\|\|repo\.len\(\)>(\d+)\{/u, "PR repository")
  const digits = number(links, /digits\.is_empty\(\)\|\|digits\.len\(\)>(\d+)\{/u, "PR digits")
  const imageDigits = number(links, /g\.len\(\)==(\d+)&&g\.bytes\(\)\.all/u, "generated attachment id")
  const pathBytes = number(links, /!value\.is_empty\(\)&&value\.len\(\)<=(\d+)&&/u, "produced path bytes")
  const prefix = constant("links", "PREFIX")
  need(prefix === "https://github.com/" && digits <= 15 && imageDigits === 64, "PR or file identity")
  owns(links, 'ifnumber==0{continue;}','letrepo=repo.strip_suffix(".git").unwrap_or(&repo).to_owned();', 'format!("{}#{}",self.repository.to_lowercase(),self.number)',
    'letbase=format!("/api/codevalanche/workspaces/{encoded}/chat-attachments");',
    'Some(p)=>format!("{base}/produced?path={}",url_component(p)),None=>format!("{base}/generated?id={key}"),',
    'json!({"kind":"file","id":format!("file:{key}"),"label":redact(attachment["fileName"].as_str().unwrap_or("")),"href":href,"updatedAt":created})',
    'file["path"]=json!(p);', 'mentions.truncate(MENTIONS);',
    '(Some("open"),true)=>json!("draft"),(state,_)=>json!(state),',
    'json!({"kind":"pull_request","id":format!("pr:{}",m.key()),"number":m.number,"repository":m.repository,' +
      '"url":summary.and_then(|s|s["url"].as_str()).unwrap_or(&m.url),"title":summary.and_then(|s|s["title"].as_str()).map(redact),' +
      '"branch":summary.and_then(|s|s["headRefName"].as_str()),"state":state.unwrap_or(Value::Null),"updatedAt":updated})',
    'items.extend(files);json!({"conversationId":conversation_id,"items":items})')
  owns(syntax(source("desktop/native/rust/codevalanche-github/src/model.rs")), '[("OPEN","open"),("CLOSED","closed"),("MERGED","merged")]')

  const start = rust("start_memory")
  const text = rust("text/memory")
  const standing = constant("start_memory", "STANDING")
  need(json(standing) === '["instructions","rules","index"]', "standing kinds")
  owns(start, 'json!({"kind":p.kind,"version":p.version,"bytes":p.bytes,"limit":p.limit,"included":p.included,"total":p.total,"cut":p.cut,"omitted":p.omitted,"withheld":p.withheld,"withheldShown":p.withheld_shown})',
    'vec![instructions,rules,index,log]', 'json!({"known":older.is_some(),"agentId":agent.agent_id,"conversationId":agent.conversation_id,"title":agent.title,"working":at_work(&agent).is_some()})',
    'json!({"text":memory.trim(),"bytes":memory.trim().len(),"parts":parts_json(&parts),"earlier":earlier,"documents":documents})',
    '"atMs":account["atMs"],"bytes":account["bytes"],"parts":account["parts"],"older":now.and_then(|(_,now)|older(&heard,&now)),',
    '"working":at_work(&agent).is_some(),"model":{"requested":launched.map(|l|&l["selectedModelId"]),"source":source,"effort":launched.map(|l|&l["reasoningEffort"]),"confirmed":confirmed_model(&events)},',
    '"folders":launched.map(folders_of),"permission":launched.map(|l|&l["nativePermission"]["value"]),"readOnly":verifier.is_some_and(|v|v["readOnly"]==true),')
  owns(text, "total:index.total+withheld.len(),withheld:withheld.len(),withheld_shown:excerpts(&withheld,0)", "pubstructMemoryPart{pubkind:&'staticstr,pubversion:String,pubbytes:usize,publimit:Option<usize>,pubincluded:usize,pubtotal:usize,pubcut:bool,pubomitted:Vec<String>,pubwithheld:usize,pubwithheld_shown:Vec<String>,}",
    '.skip(skipped).take(OMITTED_SHOWN).map(|entry|excerpt_line(entry))')
  for (const kind of [...standing, "log"]) owns(text, 'part("' + kind + '",')

  const scope = compact(need(stripRustComments(native("usage_scope")).split("impl Missions {")[1], "project usage owner"))
  const usage = rust("usage")
  const budget = compact(need(stripRustComments(native("budget")).split("fn readings(")[1], "project budget owner"))
  const ends = nativeStates(rust("turns").split("implTurnEnd{")[1], "fnas_str(self)->&'staticstr{matchself{", ["finished","failed","interrupted","stopped"])
  owns(scope, 'turns.iter().rev().take(TURNS_SHOWN)', 'turns.len().saturating_sub(TURNS_SHOWN)',
    'json!({"why":why,"updates":updates,"atMs":turn.at_ms,"newTokens":new_tokens(&turn.run)})',
    'row["end"]=json!(end.map(TurnEnd::as_str));',
    'json!({"why":why_of(turn),"atMs":turn.started_at_ms,"endedAtMs":turn.ended_at_ms,"end":turn.end.map(TurnEnd::as_str),' +
      '"files":files,"answered":turn.answer.as_deref().is_some_and(|a|!a.trim().is_empty()),"same":files==Some(0)&&before.is_some_and(|b|b.answer.is_some()&&b.answer==turn.answer),"newTokens":new_tokens(&turn.run_id)})',
    'view["context"]=json!({"used":context["usedTokens"],"window":context["windowTokens"],"percent":context["percentUsed"],"at":context["measuredAt"]});',
    'json!({"turns":rows,"total":total,"used":crate::usage::totals(&own),"share":crate::usage::share(&own,grand),"projectNewTokens":grand,' +
      '"runCount":ended.len(),"reportedRunCount":ended.iter().filter(|run|own.iter().any(|r|r.run_id==**run)).count()})',
    'view["shared"]=ifshared.is_empty(){Value::Null}else{crate::usage::totals(&shared)};view["requestKnown"]=json!(request.is_some());')
  const scale = only(rust("context_use").split("#[cfg(test)]")[0],
    /pubfnpercent\(used:u64,window:u64\)->f64\{ifwindow==0\{returnf64::NAN;\}letdivisor=u128::from\(window\);lettenths=\(u128::from\(used\)\*(\d+)\+divisor\/2\)\/divisor;tenths\.min\((\d+)\)asf64\/(\d+)\.0\}/u,
    "context percentage")
  need(scale[1] === "1000" && scale[1] === scale[2] && scale[3] === "10" && Number(scale[2]) / Number(scale[3]) === 100, "context units")
  owns(usage, '"coordinatorShare":ifgrand>0{share(&coordinator,grand).as_f64().map_or(json!(0.0),|s|json!(s))}else{Value::Null},',
    '"wholeCountedTurns":records.iter().filter(|r|r.cache_read.is_none()).count(),', 'json!(readasf64/inputasf64)',
    'json!({"totalTokens":null,"inputTokens":null,"outputTokens":null,"cacheReadTokens":null,"cacheWriteTokens":null,"cacheHitRate":null,"inputNewTokens":null,"newTokens":null,"turns":0})',
    'json!({"totalTokens":records.iter().map(|r|r.total).sum::<u64>(),"inputTokens":input,"outputTokens":all(|r|r.output),"cacheReadTokens":read,"cacheWriteTokens":all(|r|r.cache_write),"cacheHitRate":rate,"inputNewTokens":all(new_input),"newTokens":records.iter().map(|r|new_tokens(r)).sum::<u64>(),"turns":records.len()})',
    'json!({"threadId":thread,"conversationId":conversation,"title":title,"modelLabel":null,"coordinator":coordinator,"verifier":project.settings.verifiers.contains_key(thread),"modelId":latest.and_then(|r|r.model_id.clone()),"modelIds":model_ids,"lastActivityAt":latest.map(|r|iso(r.recorded_at_ms)),"share":share(&own,grand),"runningTurn":live,"runningTurnCounted":!live})',
    'json!({"modelId":model,"modelLabel":null,"totalTokens":sum["totalTokens"].as_u64().unwrap_or(0),"regularInputTokens":regular,"outputTokens":sum["outputTokens"],"cacheReadTokens":sum["cacheReadTokens"],"cacheWriteTokens":sum["cacheWriteTokens"],"inputNewTokens":sum["inputNewTokens"],"newTokens":sum["newTokens"],"turns":sum["turns"],"threadCount":threads.len()})',
    '"runCount":runs.len(),"unreportedRunCount":runs.len()-reported.len(),"reported":!records.is_empty(),"cost":null,"threads":threads,"models":models,',
    '"verificationShare":share(&verification,grand),"codeChanges":null,"unlisted":ifunlisted.is_empty(){Value::Null}else{totals(&unlisted)},',
    '"runningTurns":running.len(),"runningTurnCounted":running.is_empty(),', 'sum::<u64>()asf64/grandasf64')
  const windowPercent = number(budget, /"usedPercent":used\.min\((\d+)\.0\),"stale":stale/u, "plan reading percent")
  const planLimit = number(budget, /Some\("planPercent"\)=>\{iflimit>(\d+)\{/u, "budget threshold")
  owns(budget, 'letlimit=input["limit"].as_u64().filter(|n|*n>=1)', '("planPercent",Some(window))',
    '"observedAt":crate::views::iso(observed),"resetsAt":resets.map(crate::views::iso)', 'None=>json!({"available":true,"windows":windows}),Some(reason)=>json!({"available":false,"reason":reason}),', 'Some("tokens")=>("tokens",None)', 'json!({"id":format!("{connection}/{name}"),"connection":connection,"window":name,"windowMinutes":w["windowMinutes"].as_u64(),',
    'json!({"kind":budget.kind,"limit":budget.amount,"window":budget.plan_window,"since":budget.since_ms})',
    'line["percent"]=json!(percent.and(used.as_f64()).map(|used|used/b.amountasf64));line["used"]=used;line["estimatedRuns"]=json!(estimated_runs(&b,records));',
    'json!({"budget":budget,"planPercent":plan_percent,"planReadings":readings})')
  return {
    links: { prefix, ownerChars, repoChars, maxNumber: Number("9".repeat(digits)), imageDigits, pathBytes, conversationBytes,
      mentions: positive(constant("links", "MENTIONS"), "PR rows"), states: ["open","closed","merged","draft"] },
    start: { standing, kinds: [...standing,"log"], excerpts: positive(constant("text/memory","OMITTED_SHOWN"), "excerpt count") },
    turns: { rows: positive(constant("usage_scope","TURNS_SHOWN"), "turn count"), ends, contextPercent: Number(scale[2]) / Number(scale[3]) },
    usage: { windowPercent, planLimit, budgetKinds: ["tokens","planPercent"] },
  }
}


export function renderProjectViews(read) {
  const source = file => read(file).replaceAll("\r", "")
  const rust = file => compact(stripRustComments(source(file)))
  const missions = name => "desktop/native/rust/codevalanche-missions/src/" + name + ".rs"
  const host = name => "desktop/src-tauri/src/native_composition/missions_" + name + ".rs"
  const route = rust("desktop/src-tauri/src/native_route_extensions/missions.rs")
  owns(route, 'fnok(mutbody:Value)->ExtensionResponse{body["ok"]=json!(true);answer(200,body)}',
    'ifview==Some("project_commands"){returnOk(matchmissions.project_commands(workspace,&ctx.tenant_id,&ctx.owner_id,q.contains_key("statusOnly")){Ok(view)=>ok(json!({"view":view})),',
    'ifmatches!(view,Some("memory"|"memory_file")){letread=memory_read(ctx,workspace,project.as_ref(),q);returnOk(matchread{Ok(view)=>ok(json!({"view":view})),',
    'letmutview=views::overview_with_starts(&project,&agents,working,&started);',
    'Some(name@("start"|"turns"))=>matchteamwork::read(', 'Some("usage")=>{', 'Some("links")=>{',
    '"retained_worktrees"|"remove_retained_worktree"=>{', 'returnOk(matchresult{Ok(value)=>ok(value),Err(e)=>failure(&MissionsError::new(e.status,"missions_copy_unavailable",e.message))});')
  const idLength = positive(only(route, /body\["copyId"\]\.as_str\(\)\.filter\(\|id\|id\.len\(\)==(\d+)\)/u, "copy id")[1], "copy id")
  const worktrees = rust(host("worktrees"))
  owns(worktrees,
    'letkept=review.as_ref().err().copied();letremovable=review.is_ok();letid=review.unwrap_or_else(|_|row_id(path));let(bytes,partial)=directory_size(path);',
    'value:json!({"id":id,"title":agent.map(|a|a.title.clone()),"path":path,"createdAtMs":created,"bytes":bytes,"partial":partial,"orphan":agent.is_none(),"removable":removable,"kept":kept,"notices":receipt.map(|r|r.notices).unwrap_or_default()}),',
    'Ok(json!({"copies":inventory(project)?.into_iter().map(|r|r.value).collect::<Vec<_>>()}))',
    '.find(|r|r.value["id"]==id&&r.value["removable"]==true)', 'remove_retained_row(project,row,false)?;retained(project)')
  const review = rust(host("copy_review"))
  const kept = [...new Set([...review.matchAll(/(?:returnErr\("|letunknown=")([a-z_]+)"/gu)].map(row => row[1]))].sort()
  need(idLength === 64 && json(kept) === '["busy","local","unconfirmed","undelivered"]', "copy receipt")
  const command = rust(missions("project_commands")).split("#[cfg(test)]")[0]
  const permissions = only(command, /entry\["approvedBy"\]\.as_str\(\),Some\(("[a-z_]+"(?:\|"[a-z_]+")*)\)/u, "command approvals")
  const approvals = JSON.parse("[" + permissions[1].replaceAll("|", ",") + "]")
  need(json(approvals) === '["owner","mode"]', "approval vocabulary")
  const timeout = only(command, /if!\((\d+)\.\.=(\d+)\)\.contains\(&timeout\)/u, "command timeout seconds")
  const revision = only(command, /"revision":crate::engine::hex\(&format!\("[^"]+",project\.created_at_ms,project\.settings_revision\),(\d+)\)\}\)\)/u, "target revision")
  const minTimeoutSec = positive(timeout[1], "minimum seconds")
  const maxTimeoutSec = positive(timeout[2], "maximum seconds")
  need(minTimeoutSec <= maxTimeoutSec, "timeout order")
  owns(command, 'Some(json!({"workspace":project.workspace_id,"root":root,"cwd":cwd,"branch":branch,"commit":commit,"id":entry["id"],"command":entry["command"],"approvedBy":entry["approvedBy"],"timeoutSec":timeout,"revision":',
    'if!status_only&&last["status"]!="running"', 'Ok(json!({"commands":commands,"last":last}))',
    'letlast=json!({"id":id,"target":target,"status":"running","startedAtMs":now});',
    'receipt["status"]=json!(ifran.stopped{"stopped"}elseif!ran.timed_out&&ran.exit_code==Some(0)&&ran.error.is_none(){"done"}else{"failed"});',
    'receipt["stoppedBeforeStart"]=json!(ran.stopped&&ran.shell.is_empty());receipt["timedOut"]=json!(ran.timed_out);receipt["endedAtMs"]=json!(ran.ended_at_ms);receipt["exitCode"]=json!(ran.exit_code);',
    '.filter(|t|t==expected)).ok_or_else(refused)?', 'MissionsError::conflict("project_command_changed",')
  const memorySource = source(missions("memory"))
  const memory = compact(stripRustComments(memorySource))
  const constant = name => readRustConstant(memorySource, name).value
  const root = constant("ROOT"), index = constant("INDEX")
  need(typeof root === "string" && root && typeof index === "string" && index, "memory names")
  const stem = only(memory, /stem\.chars\(\)\.count\(\)<=(\d+)&&!\(name\.eq_ignore_ascii_case\(INDEX\)&&name!=INDEX\)/u, "memory name")
  const version = only(memory, /lethex=value\.len\(\)==(\d+)&&value\.bytes\(\)\.all/u, "version length")
  const query = only(route, /q\.get\("name"\)\.filter\(\|n\|!n\.is_empty\(\)&&n\.chars\(\)\.count\(\)<=(\d+)\)/u, "name query")
  need(Number(stem[1]) + 3 <= Number(query[1]) && Number(version[1]) === 64, "memory name and revision")
  owns(memory, 'name.strip_suffix(".md")', 'Ok(format!("{ROOT}/{name}"))',
    'json!({"fileBytes":FILE_BYTES,"entries":ENTRIES})', '.take(ENTRIES)',
    'json!({"name":name,"path":path,"sizeBytes":size,"updatedAt":updated})',
    'ifmeta.len()>FILE_BYTES{', 'Ok(Some(json!({"name":name,"path":path,"entries":entries(&content),"sizeBytes":meta.len(),"updatedAt":modified_iso(&meta),"version":version_of(content.as_bytes()),"content":content})))',
    'Ok(json!({"instructions":{"text":instructions_text,"revision":instructions_revision,"maxChars":INSTRUCTIONS_MAX_CHARS},"index":index.into_iter().next(),"topics":topics,"limits":limits(),}))')
  owns(route, 'returnOk(memory::read(&base,name)?.unwrap_or(Value::Null));', 'view["location"]=json!({"inRepo":in_repo,"folder":memory::label(&base,&root)});',
    'view["seen"]=memory::seen::look_again(', 'view["cliContext"]=json!(')
  const views = rust(missions("views"))
  const model = rust(missions("model"))
  const questions = rust(missions("questions"))
  owns(questions, '"requestId":self.request_id,"question":self.question,',
    '"options":self.options.iter().map(|o|json!({"label":o.label,"consequence":o.consequence})).collect::<Vec<_>>(),',
    '"recommended":self.recommended,"state":self.state.as_str(),"atMs":self.created_at_ms,',
    '!(OPTIONS_MIN..=OPTIONS_MAX).contains(&options.len())', 'ifrecommended>=options.len()')
  owns(stripRustComments(source(missions("questions"))), "state NOT IN ('deleted', 'open')")
  const questionStates = nativeStates(questions.split("implQuestionState{")[1],
    "fnas_str(self)->&'staticstr{matchself{", ["open","answered","dismissed","deleted"])
  const limit = name => positive(readRustConstant(source(missions("questions")), name).value, name)
  const statuses = nativeStates(model, 'fnthread_status(self)->&\'staticstr{matchself{', ["pending","working","needs_user","completed","resolved","failed","cancelled"])
  const groups = nativeStates(views, 'fngroup(state:AgentState)->&\'staticstr{matchstate{', ["needs_user","working","idle","resolved"])
  const lifecycle = nativeStates(model.split("implLifecycle{")[1].split("pubfnparse")[0], 'fnas_str(self)->&\'staticstr{matchself{', ["active","stopped","archived"])
  owns(views, 'json!({"threadId":a.agent_id,"conversationId":a.conversation_id,"title":a.title,"status":a.shown_state().thread_status(),"group":group(a.shown_state()),"modelLabel":null,"why":closed_by(a).map_or(a.waiting_reason.as_deref(),|_|None),"effort":null,"fastMode":false,"parentThreadId":COORDINATOR_THREAD,"attentionCount":usize::from(a.waits_for_owner()),"startedByRunId":started_by_run.get(&a.agent_id),"createdAt":iso(a.created_at_ms)})',
    '"coordinatorConversationId":project.coordinator_conversation_id,"lifecycle":project.lifecycle.as_str(),"finishedAt":project.settings.finished_at_ms.map(iso),"localAccess":project.settings.local_access,"threads":threads,"tasks":tasks,',
    '"assignmentId":a.agent_id,"assignmentRevision":a.revision,"taskRevision":a.revision,"threadId":a.agent_id,"conversationId":a.conversation_id,"title":a.title,',
    '"owner":{"threadId":COORDINATOR_THREAD,"conversationId":project.coordinator_conversation_id}')
  return output(json({
    ...supplementalPolicy(source, missions, route),
    copies: { idLength, kept },
    commands: { approvals, minTimeoutSec, maxTimeoutSec, revisionLength: positive(revision[1], "command revision"), states: ["running","done","failed","stopped"] },
    memory: { root, index, entries: positive(constant("ENTRIES"), "entries"), fileBytes: positive(constant("FILE_BYTES"), "file bytes"),
      instructionsCodePoints: positive(constant("INSTRUCTIONS_MAX_CHARS"), "instructions"), stemCodePoints: positive(stem[1], "stem code points"), versionLength: positive(version[1], "version length") },
    overview: { statuses, groups, lifecycle, questionStates: questionStates.filter(state => state !== "deleted"),
      minOptions: limit("OPTIONS_MIN"), maxOptions: limit("OPTIONS_MAX") },
  }, null, 2))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const path = file => new URL("../../" + file, import.meta.url)
  const read = file => readFileSync(path(file), "utf8").replaceAll("\r", "")
  const rendered = renderProjectViews(read)
  if (process.argv.includes("--check")) need(read(projectViewsOutput) === rendered, "stale " + projectViewsOutput)
  else writeFileSync(path(projectViewsOutput), rendered)
}

function output(policy) { return String.raw`// Generated by scripts/contracts/generate-project-views.mjs. Do not edit.
import { z } from "zod"
import type { ProjectsMemoryFile, ProjectsMemorySnapshot } from "../../../codevalanche/workspace/workspaceProjectsMemoryTypes.ts"
import type { ProjectsAgentLinksView, ProjectsOverviewView, ProjectsReceivedAtStart, ProjectsTurnsView, ProjectsUsageView } from "../../../projects/codevalancheProjectsView.ts"

const projectViewPolicy = ${policy} as const
const { copies, commands, memory, overview } = projectViewPolicy
const text = z.string()
const id = text.refine(value => value.trim().length > 0)
const count = z.number().int().nonnegative()
const hex = (length: number) => text.length(length).regex(/^[0-9a-f]+$/u)
const record = z.record(text, z.unknown())
const envelope = z.object({
  ok: z.literal(true), error: z.never().optional(), errorCode: z.never().optional(), code: z.never().optional(),
  workspaceId: text.optional(),
}).loose()

const copy = z.object({
  id: hex(copies.idLength), path: id, title: text.nullable().default(null), createdAtMs: count, bytes: count,
  partial: z.boolean(), removable: z.boolean(), kept: z.enum(copies.kept).nullish(), workspaceId: text.optional(),
}).refine(row => !row.removable || row.kept == null)
const inventory = envelope.extend({ copies: z.array(z.unknown()) })

export function readProjectCopies(value: unknown, workspaceId: string) {
  const page = inventory.safeParse(value).data
  if (!page || (page.workspaceId !== undefined && page.workspaceId !== workspaceId)) return null
  const ids = page.copies.flatMap(raw => {
    const key = record.safeParse(raw).data?.id
    return typeof key === "string" ? [key] : []
  })
  const repeated = new Set(ids.filter((key, index) => ids.indexOf(key) !== index))
  const rows = page.copies.flatMap(raw => {
    const row = copy.safeParse(raw).data
    // Two copies under one id cannot be told apart when one is removed.
    return row && !repeated.has(row.id) && (row.workspaceId === undefined || row.workspaceId === workspaceId) ? [row] : []
  })
  if (page.copies.length && !rows.length) return null
  return rows
}

// The native command compares the whole target against the object sent back by the owner.
// Validate the original values and keep every field, including the native revision.
const visible = text.refine(value => !!value.trim() && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value))
const target = z.object({
  workspace: id, id: visible, command: visible, cwd: visible, approvedBy: z.enum(commands.approvals),
  branch: visible.nullable(), commit: text.nullish(), root: text.min(1).optional(),
  revision: hex(commands.revisionLength).optional(), timeoutSec: count.min(commands.minTimeoutSec).max(commands.maxTimeoutSec).optional(),
}).loose()
export const projectCommandTarget = target
const receipt = z.object({
  id, target, status: z.enum(commands.states), startedAtMs: count, endedAtMs: count.optional(),
  stoppedBeforeStart: z.boolean().optional(), timedOut: z.boolean().optional(), exitCode: z.number().int().nullish().catch(null),
}).loose().refine(row => (!row.stoppedBeforeStart || row.status === "stopped") &&
  (row.status !== "done" || !row.timedOut))
const commandPage = z.object({ commands: z.array(target), last: receipt.nullable() })
function readCommands(raw: unknown, workspaceId: string, statusOnly: boolean) {
  const page = commandPage.safeParse(raw).data
  if (!page || (page.last && page.last.target.workspace !== workspaceId) ||
    (page.last?.status === "running" && page.commands.length) ||
    page.commands.some(row => row.workspace !== workspaceId) ||
    // Two saved commands can share an id. The revision, made from the whole command, tells them apart.
    new Set(page.commands.map(row => row.id + "\\0" + (row.revision ?? ""))).size !== page.commands.length) return undefined
  // An older poll returned the list again once a run ended. Never offer it on a status-only read.
  return statusOnly ? { commands: [], last: page.last } : page
}

const filename = text.refine(name => {
  const stem = name.slice(0, -3)
  return name.endsWith(".md") && Array.from(stem).length <= memory.stemCodePoints &&
    /^[\p{Alphabetic}\p{N}][\p{Alphabetic}\p{N}._-]*$/u.test(stem) &&
    (name.toLowerCase() !== memory.index.toLowerCase() || name === memory.index)
})
const fileInfo = z.object({ name: filename, path: text, sizeBytes: count.max(memory.fileBytes), updatedAt: text.min(1) })
const matchesPath = (row: { name: string; path: string }) => row.path === memory.root + "/" + row.name
const file = fileInfo.extend({
  content: text.max(memory.fileBytes).refine(body => !body.includes("\0") && new TextEncoder().encode(body).length <= memory.fileBytes),
  version: hex(memory.versionLength),
}).refine(matchesPath)
const seen = z.union([
  z.object({ folderUnreadable: z.literal(true) }),
  z.object({ folderUnreadable: z.never().optional(), moved: z.enum(["project", "memory"]).nullable(),
    found: z.array(text), changed: z.array(text), unreadable: z.array(text), missing: z.array(text), version: text }),
])
const memoryPage = z.object({
  instructions: z.object({ text: text.refine(s => s.length <= memory.instructionsCodePoints * 2 && Array.from(s).length <= memory.instructionsCodePoints),
    revision: count, maxChars: z.literal(memory.instructionsCodePoints) }),
  limits: z.object({ entries: z.literal(memory.entries), fileBytes: z.literal(memory.fileBytes) }),
  location: z.object({ inRepo: z.boolean(), folder: text }).optional(),
  seen: seen.nullish(),
  cliContext: z.array(z.object({ how: z.enum(["read", "loaded"]), path: text, name: text, updatedAt: text.nullable() })).optional(),
  index: fileInfo.refine(matchesPath).nullable(), topics: z.array(fileInfo.refine(matchesPath)).max(memory.entries),
}).refine(page => (!page.index || page.index.name === memory.index) &&
  page.topics.every(row => row.name !== memory.index) && new Set(page.topics.map(row => row.name)).size === page.topics.length &&
  page.topics.length + Number(!!page.index) <= memory.entries)

const thread = z.object({
  threadId: id, conversationId: id, title: text, status: z.enum(overview.statuses), group: z.enum(overview.groups),
  modelLabel: text.nullable(), why: text.nullable(), effort: text.nullable(), fastMode: z.boolean(), attentionCount: count,
  parentThreadId: id.optional(), startedByRunId: text.nullish(), workspaceId: id.optional(),
  stalled: z.object({ operationId: id, reason: text, since: text }).optional(),
}).loose()
const task = z.object({
  assignmentId: id, assignmentRevision: count, taskRevision: count.nullish(), threadId: id, conversationId: id,
  title: text, state: text.min(1), owner: z.object({ threadId: id, conversationId: id }).optional(), workspaceId: id.optional(),
  activeAssignment: z.boolean().optional(), stale: z.boolean().optional(), unread: z.boolean().nullish(),
  nativeWorking: z.boolean().nullish(), attentionItems: z.array(record).optional(), changedFiles: z.array(record).optional(),
  checks: z.array(record).optional(), options: z.array(record).optional(), nativeError: record.nullish(),
  merge: record.optional(), check: record.optional(),
}).loose()
const ownerQuestion = z.object({
  requestId: id, question: id, state: z.enum(overview.questionStates), recommended: count,
  options: z.array(z.object({ label: id, consequence: id }).loose()).min(overview.minOptions).max(overview.maxOptions),
  chosen: count.nullish(), freeAnswer: text.nullish(), atMs: count.max(8_640_000_000_000_000).optional(),
  projectMessage: z.object({ project: id, message: id }).loose().optional(),
}).loose().refine(row => row.recommended < row.options.length && (row.chosen == null || row.chosen < row.options.length) &&
  // Message cards have fixed positions for once, always and deny. No free answer is valid.
  (!row.projectMessage || (row.options.length === 3 && row.freeAnswer == null)))
const overviewFields = z.object({
  coordinatorConversationId: id, lifecycle: z.enum(overview.lifecycle).optional(), workspaceId: text.optional(),
  localAccess: z.boolean().optional(), threads: z.array(thread), tasks: z.array(task).optional(),
  visit: z.object({ changes: z.array(z.object({ identity: id, kind: id })) }).nullish(),
  ownerDecisions: z.object({ items: z.array(record) }).optional(), missionResult: z.object({ workers: z.array(record) }).nullish(),
  ownerInputs: z.array(record).optional(), ownerNotices: z.array(record).optional(), ownerQuestions: z.array(record).optional(),
  checkRequests: z.array(record).optional(), routineProposals: z.array(record).optional(), answerSources: z.array(record).nullish(),
  sources: z.array(record).optional(), corrections: z.array(record).optional(), rules: z.array(text).nullish(),
}).loose()

function validOverview(value: unknown): value is ProjectsOverviewView {
  return overviewFields.safeParse(value).success
}

// Extensions belong to the owning panels. Reject broken addresses and keep valid neighboring agents.
export function readProjectsOverview(value: unknown, workspaceId: string, conversationId?: string):
  { overview: ProjectsOverviewView; incomplete: boolean } | null {
  const body = envelope.safeParse(value).data
  if (!body || (body.workspaceId !== undefined && body.workspaceId !== workspaceId)) return null
  const page = record.safeParse(body.view).data
  if (!page || !Array.isArray(page.threads) || (page.tasks !== undefined && !Array.isArray(page.tasks)) || (conversationId !== undefined && page.coordinatorConversationId !== conversationId) ||
    (page.workspaceId !== undefined && page.workspaceId !== workspaceId)) return null
  const threads = page.threads.flatMap(raw => {
    const row = thread.safeParse(raw).data
    return row && (row.workspaceId === undefined || row.workspaceId === workspaceId) ? [row] : []
  })
  if ((page.threads.length && !threads.length) || new Set(threads.map(row => row.threadId)).size !== threads.length) return null
  const identities = new Map(threads.map(row => [row.threadId, row.conversationId]))
  const tasks = page.tasks?.flatMap(raw => {
    const row = task.safeParse(raw).data
    if (!row || row.assignmentId !== row.threadId || (row.workspaceId !== undefined && row.workspaceId !== workspaceId) ||
      (row.owner && row.owner.conversationId !== page.coordinatorConversationId) ||
      (identities.has(row.threadId) && identities.get(row.threadId) !== row.conversationId)) return []
    return [row]
  })
  if (page.ownerQuestions !== undefined && !Array.isArray(page.ownerQuestions)) return null
  // Keep the option indices intact. A bad option invalidates its card alone, also when it is the only one.
  const ownerQuestions = page.ownerQuestions?.flatMap(raw => {
    const row = ownerQuestion.safeParse(raw).data
    return row ? [row] : []
  })
  if (ownerQuestions && new Set(ownerQuestions.map(row => row.requestId)).size !== ownerQuestions.length) return null
  const incomplete = threads.length !== page.threads.length || tasks?.length !== page.tasks?.length ||
    ownerQuestions?.length !== page.ownerQuestions?.length
  const result = { ...page, threads, ...(tasks ? { tasks } : {}), ...(ownerQuestions ? { ownerQuestions } : {}) }
  return validOverview(result) ? { overview: result, incomplete } : null
}

const { links: linkPolicy, start: startPolicy, turns: turnPolicy, usage: usagePolicy } = projectViewPolicy
const fraction = z.number().min(0).max(1)
const nullableCount = count.nullable()
const displayTime = count.max(8_640_000_000_000_000).nullable()

// Attachment addresses are generated for exactly one workspace. A file row names its own target.
const attachment = z.object({
  kind: z.literal("file"), id, label: text, path: text.optional(), href: id, updatedAt: text,
})
const reviewLink = z.object({
  kind: z.literal("pull_request"), id, number: count.positive().max(linkPolicy.maxNumber), repository: id,
  url: id, title: text.nullable(), branch: text.nullable(), updatedAt: text, state: z.enum(linkPolicy.states).nullable(),
})
const link = z.discriminatedUnion("kind", [attachment, reviewLink])
function matchesLink(row: z.infer<typeof link>, workspaceId: string) {
  if (row.kind === "pull_request") {
    if (!/^[a-zA-Z0-9._/-]+$/u.test(row.repository) || !/^[a-zA-Z0-9.:_/-]+$/u.test(row.url)) return false
    const repo = row.repository.toLowerCase()
    const pair = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9._-]+)$/u.exec(repo)
    return !!pair && pair[1]!.length <= linkPolicy.ownerChars && pair[2]!.length <= linkPolicy.repoChars &&
      pair[2] !== "." && pair[2] !== ".." && row.id === "pr:" + repo + "#" + row.number &&
      row.url.toLowerCase() === linkPolicy.prefix + repo + "/pull/" + row.number
  }
  try {
    const base = "/api/codevalanche/workspaces/" + encodeURIComponent(workspaceId) + "/chat-attachments/"
    if (row.path === undefined) {
      const key = row.id.slice(5)
      return row.id.startsWith("file:") && hex(linkPolicy.imageDigits).safeParse(key).success &&
        row.href === base + "generated?id=" + key
    }
    const path = row.path.trim()
    if (!path || new TextEncoder().encode(path).length > linkPolicy.pathBytes ||
      /^[A-Za-z]:/u.test(path) || Array.from(path).some(char => char.charCodeAt(0) < 32) ||
      path.replaceAll("\\", "/").split("/").some(part => !part || part === "." || part === "..")) return false
    return row.id === "file:" + row.path && row.href === base + "produced?path=" + encodeURIComponent(row.path)
  } catch {
    return false
  }
}
function readLinks(raw: unknown, workspaceId: string, conversationId?: string): ProjectsAgentLinksView | undefined {
  const page = z.object({ conversationId: id, items: z.array(z.unknown()) }).safeParse(raw).data
  if (!page || page.conversationId !== conversationId ||
    new TextEncoder().encode(conversationId).length > linkPolicy.conversationBytes) return undefined
  const items = page.items.flatMap(value => {
    const row = link.safeParse(value).data
    return row && matchesLink(row, workspaceId) ? [row] : []
  })
  if ((page.items.length && !items.length) || new Set(items.map(item => item.id)).size !== items.length ||
    items.filter(item => item.kind === "pull_request").length > linkPolicy.mentions) return undefined
  return { conversationId, items }
}

const part = z.object({
  kind: z.enum(startPolicy.kinds), version: id, bytes: count, limit: nullableCount,
  included: count, total: count, cut: z.boolean(), omitted: z.array(text).max(startPolicy.excerpts),
  withheld: count.optional(), withheldShown: z.array(text).max(startPolicy.excerpts).optional(),
}).refine(row => row.included <= row.total && (row.withheld ?? 0) <= row.total - row.included &&
  row.omitted.length + (row.withheld ?? 0) <= row.total - row.included && (row.withheldShown?.length ?? 0) <= (row.withheld ?? 0))
const startPage = z.object({
  text: text.nullable(), atMs: displayTime.optional(), bytes: nullableCount.optional(),
  parts: z.array(part).max(startPolicy.kinds.length).nullable(), older: z.array(z.enum(startPolicy.standing)).nullish(),
  earlier: z.array(z.object({
    agentId: id, conversationId: id, title: text, working: z.boolean().default(false), known: z.boolean().optional(),
  })).optional(),
  documents: z.array(text).optional(), working: z.boolean().optional(), readOnly: z.boolean().optional(),
  folders: z.array(text).nullish(), permission: text.nullish(),
  model: z.object({ requested: text.nullable(), source: z.enum(["agent", "project", "coordinator"]).nullable(),
    effort: text.nullable(), confirmed: text.nullable() }).optional(),
}).refine(page => (!page.parts || new Set(page.parts.map(row => row.kind)).size === page.parts.length) &&
  (!page.earlier || new Set(page.earlier.map(row => row.agentId)).size === page.earlier.length))

// An unavailable token count remains null. A budget may exceed its threshold.
const totals = z.object({
  totalTokens: nullableCount, inputTokens: nullableCount, outputTokens: nullableCount, cacheReadTokens: nullableCount,
  cacheWriteTokens: nullableCount, cacheHitRate: z.number().nonnegative().nullable(),
  inputNewTokens: nullableCount.optional(), newTokens: nullableCount.optional(), turns: count.optional(),
})
const usageThread = totals.extend({
  threadId: id, conversationId: id, title: text, modelLabel: text.nullable(), modelId: text.nullable(),
  coordinator: z.boolean(), lastActivityAt: text.nullable(), verifier: z.boolean().optional(),
  modelIds: z.array(text).optional(), share: fraction.nullable(),
  runningTurn: z.boolean().optional(), runningTurnCounted: z.boolean().optional(),
})
const usageModel = z.object({
  modelId: text.nullable(), modelLabel: text.nullable(), totalTokens: count, regularInputTokens: nullableCount,
  outputTokens: nullableCount, cacheReadTokens: nullableCount, cacheWriteTokens: nullableCount, threadCount: count,
  inputNewTokens: nullableCount.optional(), newTokens: nullableCount.optional(), turns: count.optional(),
})
const windowFields = z.object({
  id, connection: id, window: id, usedPercent: z.number().min(0).max(usagePolicy.windowPercent),
  windowMinutes: nullableCount.optional(), observedAt: text.nullish(), resetsAt: text.nullish(), stale: z.boolean().optional(),
})
const windowIdentity = (row: z.infer<typeof windowFields>) => row.id === row.connection + "/" + row.window
const limitInfo = z.object({
  kind: z.enum(usagePolicy.budgetKinds), limit: count.positive(), window: text.nullish(), since: count,
  used: z.number().nonnegative().nullable(), percent: z.number().nonnegative().nullable(), estimatedRuns: count.optional(),
}).refine(row => row.kind === "planPercent" ? row.limit <= usagePolicy.planLimit && !!row.window :
  row.window == null && (row.used === null || Number.isSafeInteger(row.used)))
const usagePage = totals.extend({
  runCount: count, unreportedRunCount: count, reported: z.boolean(), cost: z.null(),
  threads: z.array(usageThread), models: z.array(usageModel), coordinatorShare: fraction.nullable(),
  verificationShare: fraction.nullish(), codeChanges: z.object({ additions: count, deletions: count }).nullable(),
  budget: limitInfo.nullish(), runningTurns: count.optional(), runningTurnCounted: z.boolean().optional(),
  shared: totals.nullish(), unlisted: totals.nullish(), wholeCountedTurns: count.optional(), requestKnown: z.boolean().optional(),
  planReadings: z.array(windowFields.extend({ stale: z.boolean() }).refine(windowIdentity)).optional(),
  planPercent: z.discriminatedUnion("available", [
    z.object({ available: z.literal(true), windows: z.array(windowFields.refine(windowIdentity)).min(1) }),
    z.object({ available: z.literal(false), reason: id }),
  ]).optional(),
}).refine(page => page.unreportedRunCount <= page.runCount &&
  page.threads.filter(row => row.coordinator).length <= 1 &&
  new Set(page.threads.map(row => row.threadId)).size === page.threads.length &&
  new Set(page.models.map(row => row.modelId)).size === page.models.length)

const turn = z.object({
  why: text.nullable(), atMs: displayTime, endedAtMs: nullableCount.optional(), end: z.enum(turnPolicy.ends).nullish(),
  updates: count.optional(), files: nullableCount.optional(), answered: z.boolean().optional(),
  same: z.boolean().optional(), newTokens: nullableCount,
}).refine(row => !row.same || row.files === 0)
const turnsPage = z.object({
  turns: z.array(turn).max(turnPolicy.rows), total: count, used: totals, share: fraction.nullable(),
  projectNewTokens: count, runCount: count, reportedRunCount: count,
  context: z.object({ used: count, window: count.positive().nullable(),
    percent: z.number().min(0).max(turnPolicy.contextPercent).nullable(), at: text.nullable() }).optional(),
}).refine(page => page.turns.length <= page.total && page.reportedRunCount <= page.runCount && page.runCount <= page.total)

const otherViews = { start: startPage, usage: usagePage, turns: turnsPage } satisfies {
  [K in "start" | "usage" | "turns"]: z.ZodType<ProjectViewMap[K]>
}

type PartialList = "parts" | "earlier" | "older" | "documents" | "folders" | "threads" | "models" | "planReadings" | "windows" | "turns"
type ProjectRows = { partialRows?: readonly PartialList[] }
const recoverable: Record<keyof typeof otherViews, readonly PartialList[]> = {
  start: ["parts", "earlier", "older", "documents", "folders"],
  usage: ["threads", "models", "planReadings", "windows"],
  turns: ["turns"],
}

// Check the original identities and sizes before removing any invalid rows.
function unambiguous(list: PartialList, rows: unknown[], page: Record<string, unknown>) {
  if (list === "turns") return rows.length <= turnPolicy.rows && typeof page.total === "number" && rows.length <= page.total
  if (list === "parts" && rows.length > startPolicy.kinds.length) return false
  const keys: Partial<Record<PartialList, string>> = { parts: "kind", earlier: "agentId", threads: "threadId", models: "modelId", windows: "id", planReadings: "id" }
  const key = keys[list]
  if (!key) return true
  const seen = new Set<unknown>()
  let coordinator = false
  for (const value of rows) {
    const row = record.safeParse(value).data
    if (!row) continue
    if (list === "threads" && row.coordinator === true) {
      if (coordinator) return false
      coordinator = true
    }
    if ((list === "windows" || list === "planReadings") && typeof row.connection === "string" &&
      typeof row.window === "string" && typeof row.id === "string" && row.id !== row.connection + "/" + row.window) return false
    const identity = row[key]
    if (typeof identity !== "string" && !(list === "models" && identity === null)) continue
    if (seen.has(identity)) return false
    seen.add(identity)
  }
  return true
}

// Only errors indexed to individual rows qualify. Validate the entire repaired page again,
// including refinements that may have been skipped after a child parse failed.
function readRows(view: keyof typeof otherViews, raw: Record<string, unknown> | undefined) {
  if (!raw) return undefined
  const schema = otherViews[view]
  const parsed = schema.safeParse(raw)
  if (parsed.success) return parsed.data
  const lost = new Map<PartialList, Set<number>>()
  for (const { path } of parsed.error.issues) {
    const nested = view === "usage" && path[0] === "planPercent" && path[1] === "windows"
    const list = recoverable[view].find(key => nested ? key === "windows" : key !== "windows" && key === path[0])
    const index = path[nested ? 2 : 1]
    if (!list || typeof index !== "number") return undefined
    const indices = lost.get(list) ?? new Set<number>()
    indices.add(index)
    lost.set(list, indices)
  }
  const page = { ...raw }
  for (const [list, indices] of lost) {
    const source = list === "windows" ? record.safeParse(raw.planPercent).data : raw
    const original = source?.[list]
    if (!Array.isArray(original) || !unambiguous(list, original, raw)) return undefined
    const retained = original.filter((_, index) => !indices.has(index))
    if (!retained.length) return undefined
    if (list === "windows") page.planPercent = { ...source, windows: retained }
    else page[list] = retained
  }
  const result = schema.safeParse(page)
  return result.success ? { ...result.data, partialRows: [...lost.keys()] } : undefined
}

export type ProjectViewMap = {
  project_commands: z.infer<typeof commandPage>
  memory: ProjectsMemorySnapshot
  memory_file: ProjectsMemoryFile | null
  overview: ProjectsOverviewView
  links: ProjectsAgentLinksView
  start: ProjectsReceivedAtStart & ProjectRows
  turns: ProjectsTurnsView & ProjectRows
  usage: ProjectsUsageView & ProjectRows
}

export function readProjectView<K extends keyof ProjectViewMap>(
  value: unknown, workspaceId: string, view: K, query: Record<string, string>,
): ProjectViewMap[K] | undefined
export function readProjectView(value: unknown, workspaceId: string, view: keyof ProjectViewMap, query: Record<string, string>): unknown {
  if (query.view !== undefined && query.view !== view) return undefined
  if (view === "overview") return readProjectsOverview(value, workspaceId, query.conversationId)?.overview
  const body = envelope.safeParse(value).data
  if (!body || (body.workspaceId !== undefined && body.workspaceId !== workspaceId)) return undefined
  const raw = body.view
  const scope = record.safeParse(raw).data
  if (scope?.workspaceId !== undefined && scope.workspaceId !== workspaceId) return undefined
  if (scope?.conversationId !== undefined && query.conversationId !== undefined && scope.conversationId !== query.conversationId) return undefined
  if (view === "project_commands") return readCommands(raw, workspaceId, "statusOnly" in query)
  if (view === "memory_file") {
    if (!filename.safeParse(query.name).success) return undefined
    if (raw === null) return null
    const saved = file.safeParse(raw).data
    return saved && saved.name === query.name ? raw : undefined
  }
  if (view === "memory") return memoryPage.safeParse(raw).success ? raw : undefined
  if (scope?.assignmentId !== undefined && query.assignmentId !== undefined && scope.assignmentId !== query.assignmentId) return undefined
  if (view === "links") return readLinks(raw, workspaceId, query.conversationId)
  if (view === "start" || view === "usage" || view === "turns") return readRows(view, scope)
  return undefined
}
` }
