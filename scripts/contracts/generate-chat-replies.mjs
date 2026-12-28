import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stripRustComments, readRustConstant } from "./wire-constant-readers.mjs"

export const chatOutput = "lib/generated/contracts/workspace-routes/chat-replies.ts"

function need(value, name) {
  if (!value) throw Error("Chat reply contract: " + name)
  return value
}
function number(raw, name) {
  const value = Number(raw)
  need(Number.isSafeInteger(value) && value > 0, name)
  return value
}

export function renderChatReplies(read) {
  const rust = file => stripRustComments(read("desktop/native/rust/codevalanche-conversations/src/" + file + ".rs").replaceAll("\r", ""))
  const compact = text => text.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
  const http = compact(rust("conversation_http"))
  const wire = compact(rust("conversation_http/wire"))
  need(wire.includes("conversation:Row<'a>=>\"conversation\"") && wire.includes('member(&mutmap,"ok",&Flag::<$ok>)?'), "conversation envelope")
  for (const [route, call, writer, receipt] of [["Conversations", "conversations::create_raw(", "created", "create"], ["Fork", "projection::fork_raw(", "forked", "fork"]]) {
    const branch = http.split('(RouteId::' + route + ',"POST")=>{')[1]?.split("(RouteId::")[0]
    need(branch?.includes(call) && branch.includes("wire::" + writer + "(&row)") &&
      wire.includes(receipt + ":" + route + '"POST"201=>Conversation<\'_>') &&
      wire.includes("fn" + writer + "(row:&str)->Result<Response>{" + receipt + "(Conversation{"), route)
  }
  const summary = compact(rust("conversations/mod"))
  const limits = need(/row\.id\.is_empty\(\)\|\|row\.id\.encode_utf16\(\)\.count\(\)>crate::imports::wire::(CHAT_UTF16)\|\|row\.workspace_id\.is_empty\(\)\|\|row\.title\.is_empty\(\)\|\|row\.title\.code_points\(\)>(\d+)/u.exec(summary), "conversation limits")
  const serde = compact(rust("conversations/summary_serde"))
  need(serde.includes('map.serialize_entry("id",&self.id)?;map.serialize_entry("workspaceId",&self.workspace_id)?;map.serialize_entry("title",&self.title)?;'), "summary address")
  need(http.includes('goals::list(ctx,wid,&cid,true)?;wire::goals::list(&result)') &&
    http.includes('goals::action(ctx,wid,&cid,&value,services.goal_evidence())?;wire::goals::write(&result,text(input,"action").as_deref()==Some("set_goal"))'), "goal envelope")
  const source = rust("goals/mod")
  const goals = compact(source)
  need(goals.includes('g["workspaceId"]==wid&&g["conversationId"]==cid&&(all||g["status"]=="active")') &&
    goals.includes('.find(|g|g["status"]=="active")') && goals.includes('json!({"goals":filtered,"activeGoal":active})') &&
    goals.includes('result["goal"]=g'), "goal projection")
  const ids = need(/for\(k,max\)in\[\("id",(\d+)\),\("actorId",(\d+)\)\]/u.exec(goals), "goal ids")
  const arrays = need(/for\(k,max,chars\)in\[\("relatedRunIds",(\d+),(\d+)\),\("evidenceRefs",(\d+),(\d+)\)\]/u.exec(goals), "goal lists")
  const statuses = need(/!\[("[a-z_]+"(?:,"[a-z_]+")*)\]\.contains\(&text\(goal,"status"\)\)/u.exec(goals), "goal states")
  const controls = need(/Some\(("[a-z_]+"(?:\|"[a-z_]+")*)\)/u.exec(goals.split('goal.get("controlState")')[1]?.split("returnErr")[0] ?? ""), "goal control states")
  const states = need(/"pause_goal"\|"resume_goal"\|"stop_goal"=>\{letstate=matchtext\(body,"action"\)\{"pause_goal"=>"([a-z_]+)","resume_goal"=>"([a-z_]+)",_=>"([a-z_]+)",/u.exec(goals), "control actions")
  need(goals.includes('r["intentId"]==body["intentId"]&&r["expectedControlRevision"]==body["expectedControlRevision"]') &&
    goals.includes('g["controlState"]=json!(state);g["controlRevision"]=json!(revision);'), "control identity")
  need(goals.includes('receipts.push(json!({"intentId":body["intentId"],"actorId":actor,"expectedControlRevision":body["expectedControlRevision"],"resultControlRevision":revision,"controlState":state,"reason":reason,"runId":run}))') &&
    goals.includes('r["actorId"]!=*actor||r["controlState"]!=state||r["reason"]!=reason||r["runId"]!=run') &&
    goals.includes('letrevision=next_revision(g)?;') &&
    goals.includes('goal["controlRevision"].as_u64().filter(|v|*v<MAX_SAFE).map(|v|v+1)'), "receipt correlation")
  need(goals.includes('fnvalid_date(v:&Value)->bool{v.as_str().is_some_and(|s|chrono::DateTime::parse_from_rfc3339(s).is_ok())}') &&
    goals.includes('||!valid_date(&goal["createdAt"])||!valid_date(&goal["updatedAt"])'), "goal dates")
  const rules = need(/goal\["completionRule"\]!=json!\((\{[^{}]+\})\)\|\|goal\["blockedRule"\]!=json!\((\{[^{}]+\})\)/u.exec(goals), "goal rules")
  const summaryLimit = need(/"complete_goal"ifbounded\("goalId",\d+,true\)&&bounded\("summary",(\d+),true\)&&valid_date\(&body\["expectedUpdatedAt"\]\)/u.exec(goals), "summary")
  need(goals.includes('letreason=text(body,"reason").trim();') &&
    goals.includes('letsummary=text(body,"summary").trim();ifsummary.is_empty()'), "goal whitespace")
  need(goals.includes('ifgoal["status"]!="complete"||a["kind"]!="authenticated_principal_attestation"' +
    '||a["reviewedAt"]!=goal["completedAt"]||a["objectiveSnapshot"]!=goal["objective"]' +
    '||a["objectiveAchieved"]!=true||a["noRequiredWorkRemaining"]!=true||a["evidenceReviewed"]!=true' +
    '||a["evidenceRefs"]!=goal["evidenceRefs"]') &&
    goals.includes('ifg["completionAttestation"]["sourceUpdatedAt"]!=body["expectedUpdatedAt"]') &&
    goals.includes('g["completionAttestation"]=json!({"kind":"authenticated_principal_attestation","actorId":actor,' +
      '"sourceUpdatedAt":body["expectedUpdatedAt"],"reviewedAt":now,"objectiveSnapshot":g["objective"],' +
      '"objectiveAchieved":true,"noRequiredWorkRemaining":true,"evidenceReviewed":true,"evidenceRefs":g["evidenceRefs"],"summary":summary})'),
    "completion evidence")
  const receipts = need(/goal\["controlReceipts"\]\.as_array\(\)\.is_none_or\(\|a\|a\.len\(\)>(\d+)\)/u.exec(goals), "receipts")
  const conflict = need(/fncompletion\(message:&str\)->Error\{Error::new\((\d+),/u.exec(goals), "conflict")
  need(goals.includes('goal["controlRevision"].as_u64().is_none_or(|v|v>MAX_SAFE)') &&
    goals.includes('control_error(GOAL_CAPACITY_REACHED)') &&
    http.includes('error.code==goals::GOAL_CAPACITY_REACHED') && http.includes('refused(500,goals::GOAL_LEDGER_INVALID)') && http.includes("status=" + conflict[1] + ";"), "refusals")
  return output(JSON.stringify({
    conversationId: number(readRustConstant(rust("imports/wire/operations"), limits[1]).value, "conversation id"), title: number(limits[2], "title"),
    goalId: number(ids[1], "goal id"), actorId: number(ids[2], "actor id"),
    relatedRunIds: [number(arrays[1], "run count"), number(arrays[2], "run id")],
    evidenceRefs: [number(arrays[3], "evidence count"), number(arrays[4], "evidence id")],
    receipts: number(receipts[1], "receipt count"), revision: number(readRustConstant(source, "MAX_SAFE").value, "revision"),
    statuses: JSON.parse("[" + statuses[1] + "]"), controls: JSON.parse("[" + controls[1].replaceAll("|", ",") + "]"),
    controlResults: { pause_goal: states[1], resume_goal: states[2], stop_goal: states[3] },
    completionRule: JSON.parse(rules[1]), blockedRule: JSON.parse(rules[2]), summary: number(summaryLimit[1], "summary"),
    capacityReached: readRustConstant(source, "GOAL_CAPACITY_REACHED").value,
    ledgerInvalid: readRustConstant(source, "GOAL_LEDGER_INVALID").value,
    conflict: number(conflict[1], "conflict"),
  }, null, 2))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  const rendered = renderChatReplies(read)
  if (process.argv.includes("--check")) need(read(chatOutput) === rendered, "stale " + chatOutput)
  else writeFileSync(new URL("../../" + chatOutput, import.meta.url), rendered)
}

function output(policy) { return String.raw`// Generated by scripts/contracts/generate-chat-replies.mjs. Do not edit.
import { conversationEnvelope, conversationHttpReplies, isConversationGoal } from "./conversation-http.ts"
import { isRecord } from "../../../isRecord.ts"
import { conversationCreated } from "../../../client-runtime/codevalancheConversationReceipts.ts"
import { isDraftWorkspaceConversationId } from "../../../codevalanche/workspace/workspaceConversationTypes.ts"
import type { CodevalancheGoalRecord } from "../../../agent/codevalancheGoalTypes.ts"

export const chatReplyPolicy = ${policy} as const

const text = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= limit * 2 && Array.from(value).length <= limit

function identity(value: unknown, limit: number): value is string {
  return text(value, limit) && value === value.trim() && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
}

type Created = {
  id: string
  workspaceId?: string
  title?: string
  permissionMode?: string | null
  modelId?: string | null
  modelPreference?: unknown
  reasoningEffort?: string | null
  sideChat?: boolean
  forkedFromConversationId?: string | null
  forkedFromRunId?: string | null
  forkedAt?: string | null
}

type Destination = { workspaceId: string; source?: string; exclude?: string | null; sideChat?: boolean }

function created(value: unknown, target: Destination): value is Created {
  if (!isRecord(value) || !identity(value.id, chatReplyPolicy.conversationId) || isDraftWorkspaceConversationId(value.id) ||
      value.id === target.source || value.id === target.exclude || (value.archived !== undefined && value.archived !== false) ||
      (value.workspaceId !== undefined && value.workspaceId !== target.workspaceId) ||
      (value.title !== undefined && !text(value.title, chatReplyPolicy.title)) ||
      (value.forkedFromConversationId != null && value.forkedFromConversationId !== target.source) ||
      (value.sideChat !== undefined && value.sideChat !== (target.sideChat ?? false))) return false
  return ["permissionMode", "reasoningEffort", "modelId", "forkedFromRunId", "forkedAt"]
    .every(key => value[key] == null || typeof value[key] === "string")
}

function refusal(body: Record<string, unknown>) {
  return body.error != null || body.reason != null || body.code != null || body.errorInfo != null
}

// Older receipts echo only the new conversation. An explicit refusal always wins.
export function readCreatedConversation(httpOk: boolean, value: unknown, target: Destination, status?: number) {
  const body: Record<string, unknown> = isRecord(value) ? value : {}
  if (!httpOk || !conversationCreated(target.source ? "fork" : "create", status, body) || refusal(body) ||
      (body.workspaceId !== undefined && body.workspaceId !== target.workspaceId) ||
      !created(body.conversation, target) ||
      (body.conversationId !== undefined && body.conversationId !== body.conversation.id)) {
    return { ...body, conversation: undefined, error: typeof body.error === "string" ? body.error : undefined }
  }
  return { conversation: body.conversation, error: undefined }
}

type Address = { workspaceId: string; conversationId: string }
const statuses: ReadonlySet<string> = new Set(chatReplyPolicy.statuses)
const controls: ReadonlySet<string> = new Set(chatReplyPolicy.controls)
const revision = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= chatReplyPolicy.revision
function list(value: unknown, [count, limit]: readonly [number, number]) {
  return Array.isArray(value) && value.length <= count && value.every(item => text(item, limit))
}

function nativeTrim(value: string) {
  // Rust str::trim uses Unicode White_Space, including U+0085 but excluding U+FEFF.
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
}

function goalDate(value: unknown) {
  if (typeof value !== "string") return false
  const parts = /^(\d{4})-(\d\d)-(\d\d)[Tt ](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value)
  if (!parts) return false
  const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day > 0 && day <= (days[month - 1] ?? 0)
}

function matchesRule(value: unknown, rule: Record<string, unknown>) {
  return value === undefined || (isRecord(value) && Object.keys(value).length === Object.keys(rule).length &&
    Object.entries(rule).every(([key, expected]) => value[key] === expected))
}

function sameRefs(a: unknown, b: unknown) {
  return a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((ref, i) => ref === b[i]))
}

function validCompletion(value: unknown) {
  if (!isRecord(value) || value.status !== "complete" || typeof value.objective !== "string" ||
      !goalDate(value.completedAt) ||
      !list(value.evidenceRefs, chatReplyPolicy.evidenceRefs)) return false
  const proof = value.completionAttestation
  return isRecord(proof) && proof.kind === "authenticated_principal_attestation" &&
    text(proof.actorId, chatReplyPolicy.actorId) && goalDate(proof.sourceUpdatedAt) &&
    proof.reviewedAt === value.completedAt && proof.objectiveSnapshot === value.objective &&
    proof.objectiveAchieved === true && proof.noRequiredWorkRemaining === true && proof.evidenceReviewed === true &&
    sameRefs(proof.evidenceRefs, value.evidenceRefs) && text(proof.summary, chatReplyPolicy.summary) &&
    nativeTrim(proof.summary).length > 0
}

// A retry is tied to the version reviewed by the caller, even if its summary changed.
export function confirmsGoalCompletion(goal: CodevalancheGoalRecord, request: { goalId: string; expectedUpdatedAt: string }) {
  return goal.id === request.goalId && validCompletion(goal) &&
    goal.completionAttestation?.sourceUpdatedAt === request.expectedUpdatedAt
}

function validReceipt(value: unknown, legacy: boolean) {
  return isRecord(value) && typeof value.intentId === "string" && value.intentId.length > 0 &&
    ((legacy && value.actorId === undefined) || text(value.actorId, chatReplyPolicy.actorId)) &&
    typeof value.expectedControlRevision === "number" && revision(value.expectedControlRevision) && revision(value.resultControlRevision) &&
    value.resultControlRevision === value.expectedControlRevision + 1 &&
    typeof value.controlState === "string" && controls.has(value.controlState) &&
    (value.reason === null || typeof value.reason === "string") && (value.runId === null || typeof value.runId === "string")
}

function goalRow(value: unknown, target: Address, legacyCreate: boolean): value is CodevalancheGoalRecord {
  if (!isConversationGoal(value) || value.workspaceId !== target.workspaceId || value.conversationId !== target.conversationId ||
      !identity(value.id, chatReplyPolicy.goalId) || typeof value.objective !== "string" || !value.objective ||
      typeof value.status !== "string" || !statuses.has(value.status) ||
      (value.controlState !== undefined && (typeof value.controlState !== "string" || !controls.has(value.controlState))) ||
      (value.controlRevision !== undefined && !revision(value.controlRevision)) ||
      (value.actorId !== undefined && !text(value.actorId, chatReplyPolicy.actorId)) ||
      (value.createdAt !== undefined && !goalDate(value.createdAt)) ||
      (!(legacyCreate && value.updatedAt === undefined) && !goalDate(value.updatedAt)) ||
      !matchesRule(value.completionRule, chatReplyPolicy.completionRule) || !matchesRule(value.blockedRule, chatReplyPolicy.blockedRule) ||
      (value.latestProgressSummary != null && typeof value.latestProgressSummary !== "string") ||
      (value.completedAt != null && !goalDate(value.completedAt)) ||
      (value.relatedRunIds !== undefined && !list(value.relatedRunIds, chatReplyPolicy.relatedRunIds)) ||
      (value.evidenceRefs !== undefined && !list(value.evidenceRefs, chatReplyPolicy.evidenceRefs)) ||
      (value.controlReceipts !== undefined && (!Array.isArray(value.controlReceipts) ||
        value.controlReceipts.length > chatReplyPolicy.receipts || !value.controlReceipts.every(row => validReceipt(row, value.actorId === undefined))))) return false
  return value.completionAttestation == null || validCompletion(value)
}

function sameReceipts(a: CodevalancheGoalRecord["controlReceipts"], b: CodevalancheGoalRecord["controlReceipts"]) {
  const keys = ["intentId", "actorId", "expectedControlRevision", "resultControlRevision", "controlState", "reason", "runId"] as const
  return a === b || (!!a && !!b && a.length === b.length && a.every((row, i) => keys.every(key => row[key] === b[i]?.[key])))
}

function sameGoal(row: CodevalancheGoalRecord, other: CodevalancheGoalRecord) {
  const a = row.completionAttestation, b = other.completionAttestation
  return row.id === other.id && row.objective === other.objective && row.status === other.status &&
    row.controlState === other.controlState && (row.controlRevision ?? 0) === (other.controlRevision ?? 0) &&
    row.updatedAt === other.updatedAt && row.completedAt === other.completedAt &&
    a?.sourceUpdatedAt === b?.sourceUpdatedAt && a?.actorId === b?.actorId && a?.summary === b?.summary &&
    sameRefs(row.evidenceRefs, other.evidenceRefs) && sameReceipts(row.controlReceipts, other.controlReceipts)
}

// A damaged read may contribute unambiguous neighbors. A damaged write never confirms an intent.
export function readGoalReply(httpOk: boolean, value: unknown, target: Address, action?: string, status?: number) {
  const body: Record<string, unknown> = isRecord(value) ? value : {}
  const error = (!httpOk || body.ok !== true) && typeof body.error === "string" ? body.error : undefined
  const empty: CodevalancheGoalRecord[] = []
  const invalid = { ok: false as const, failure: "invalid" as const, goals: empty, activeGoal: null, error, partial: false }
  if (!httpOk) {
    const refusalCase = action
      ? [body.issues === undefined ? "goal_rejected" : "goal_invalid", "goal_not_found", "goal_conflict", "goal_failed"] as const
      : ["goals_not_found", "goals_unavailable", "goals_failed"] as const
    if (refusalCase.some(name => conversationEnvelope(name, status, body))) {
      return { ...invalid, failure: "refused" as const }
    }
    // A real 404 for this conversation is a refusal. A missing route has no goal receipt.
    if (status === 405 || status === 501 || (status === 404 && error === undefined)) {
      return { ...invalid, failure: "unavailable" as const }
    }
    // The host can refuse before the operation is dispatched.
    if (body.ok === false && error && body.goals === undefined && body.activeGoal === undefined &&
        body.goal === undefined && body.issues === undefined) return { ...invalid, failure: "refused" as const }
    return invalid
  }
  if (body.ok !== true || refusal(body) || !Array.isArray(body.goals) ||
      (body.workspaceId !== undefined && body.workspaceId !== target.workspaceId) ||
      (body.conversationId !== undefined && body.conversationId !== target.conversationId)) return invalid
  // The earlier set_goal response used the ordinary write status.
  const receipt = action === "set_goal"
    ? conversationEnvelope("set_goal", status === conversationHttpReplies.write_goals.status ? undefined : status, body)
    : conversationEnvelope(action ? "write_goals" : "read_goals", status, body)
  // Older damaged reads may still contain independent completed goals.
  if (!receipt && (action || body.errorCode != null ||
      (status !== undefined && status !== conversationHttpReplies.read_goals.status))) return invalid
  const candidates = body.goals
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const row of candidates) {
    if (!isRecord(row) || typeof row.id !== "string") continue
    if (seen.has(row.id)) repeated.add(row.id)
    seen.add(row.id)
  }
  const valid = (row: unknown): row is CodevalancheGoalRecord =>
    goalRow(row, target, action === "set_goal" && candidates.length === 1) && !repeated.has(row.id)
  const rows = candidates.filter(valid)
  const active = rows.filter(row => row.status === "active")
  const consistent = !active.length ? body.activeGoal === null :
    active.length === 1 && valid(body.activeGoal) && sameGoal(active[0], body.activeGoal)
  const goal = body.goal === undefined ? undefined : valid(body.goal) ? body.goal : null
  if (action === "complete_goal" && !rows.some(validCompletion)) return invalid
  if (!receipt || rows.length !== candidates.length || !consistent || goal === null ||
      (goal && !rows.some(row => sameGoal(row, goal)))) {
    if (action) return invalid
    const goals = consistent ? rows : rows.filter(row => row.status !== "active")
    return { ...invalid, goals, partial: goals.length > 0 }
  }
  return { ok: true as const, goals: rows, activeGoal: active[0] ?? null, goal }
}

type GoalControl = {
  action: keyof typeof chatReplyPolicy.controlResults
  intentId: string
  expectedControlRevision: number
  reason?: string | null
  runId?: string | null
}

export function confirmsGoalControl(goal: CodevalancheGoalRecord, request: GoalControl) {
  const state = chatReplyPolicy.controlResults[request.action]
  const before = request.expectedControlRevision
  if (!revision(before) || goal.controlRevision === undefined || goal.controlRevision <= before) return false
  // A retry can return a later snapshot after another action. A retained receipt
  // still binds the earlier transition to this exact intent.
  if (goal.controlReceipts === undefined) return goal.status === "active" && goal.controlState === state
  const matching = goal.controlReceipts.filter(row =>
    row.expectedControlRevision === before || row.resultControlRevision === before + 1)
  if (matching.length !== 1) return false
  const receipt = matching[0]
  return receipt.intentId === request.intentId && receipt.expectedControlRevision === before &&
    receipt.resultControlRevision === before + 1 && receipt.controlState === state &&
    (goal.controlRevision > receipt.resultControlRevision || goal.controlState === state) &&
    receipt.reason === (nativeTrim(request.reason ?? "") || null) && receipt.runId === (request.runId ?? null)
}
` }
