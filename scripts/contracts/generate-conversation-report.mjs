import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

export const reportOutput = "lib/generated/contracts/workspace-routes/conversation-report.ts"
const requireWire = (condition, name) => {
  if (!condition) throw Error("Conversation report contract: " + name)
}

export function renderConversationReport(read) {
  const rust = file => stripRustComments(read("desktop/native/rust/codevalanche-conversations/src/" + file + ".rs").replaceAll("\r", ""))
  const compact = text => text.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
  const reports = rust("projection/reports")
  // Only the independent slice still uses the legacy source guards here.
  const slice = new Map(readSerdeStructFields(reports, "Slice", { context: "conversation", renderType: type => type }))
  const expectedSlice = { selectedConversationId: "String", selectedConversationArchived: "bool",
    conversationReport: "Report", agentLoopHistory: "Vec<Json>", startProvenance: "Option<Value>" }
  requireWire(slice.size === Object.keys(expectedSlice).length, "slice members")
  for (const [key, type] of Object.entries(expectedSlice)) requireWire(slice.get(key) === type, "slice." + key)
  const answer = new Map(readSerdeStructFields(reports, "SliceAnswer", { context: "conversation", renderType: type => type }))
  for (const [key, type] of Object.entries({ slice: "Slice", revision: "JsString", page: "Json" })) {
    requireWire(answer.get(key) === type, "answer." + key)
  }
  const get = compact(rust("conversation_http")).split('(RouteId::Conversation,"GET")=>{')[1]?.split('(RouteId::Report,"GET")')[0]
  requireWire(get?.includes('request.query.get("slice").is_some_and(|s|s=="1")') &&
    get.includes('projection::slice_with_send_prompts(ctx,wid,cid,&page,owner,&send_prompts)') &&
    get.includes("letslice=serde_json::value::to_raw_value(&answer.slice)?;wire::slice(&slice,&answer.revision,&answer.page,revision)"), "slice envelope")
  const wire = compact(rust("conversation_http/wire"))
  requireWire(wire.includes('read_slice:Conversation"GET"200=>Window<\'_>') &&
    wire.includes('read_slice(Window{slice:Slice(raw),revision,page,})?.no_store()') &&
    wire.includes('slice:Slice<\'a>=>"slice",revision:&\'aJsString=>"revision",page:&\'aJson=>"page"') &&
    wire.includes('member(&mutmap,"ok",&Flag::<$ok>)?'), "slice receipt")
  const page = compact(reports)
  for (const fragment of ['workspace_id:wid.into()', 'selected_conversation_id:cid,', 'conversation_report:report,',
    'agent_loop_history:history,', 'start_provenance:None,', 'messages::normalize_id(&text)==cid',
    '("total".into(),Json::Number(report.entry_totalasf64))', '("returned".into(),Json::Number(report.entries.len()asf64))',
    '("olderRemaining".into(),Json::Number(window.startasf64))', '("limit".into(),Json::Number(window.limitasf64))',
    'letoldest=report.entries.first();',
    '"oldestEntryId".into(),oldest.map_or(Json::Null,|e|Json::String(e.id.clone()))',
    '"oldestEntryCreatedAt".into(),oldest.map_or(Json::Null,|e|Json::String(e.created_at.as_str().into()))',
    '"revisionChanged".into(),Json::Bool(']) requireWire(page.includes(fragment), "slice " + fragment)
  const message = compact(rust("messages/schema"))
  const files = message.split('ifletSome(attachments)=m.extra.get_mut("attachments"){')[1]?.split('letmutnormalized=Map::new();')[0]
  requireWire(files && message.includes("(min..=max).contains(&s.chars().count())") &&
    message.includes("s.len()==64&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))") &&
    files.includes('matches!(attachment["kind"].as_str(),Some("image"|"document"))') &&
    files.includes('integer(&attachment["sizeBytes"]).is_none_or(|n|n>9007199254740991)') &&
    files.includes('!text(&attachment[k],min,max)') && files.includes('!text(v,1,max)') &&
    files.includes('!matches!(v.as_str(),Some("user"|"agent"))') &&
    files.includes('raw.get("generatedImageId").is_some_and(|v|!hex(v))'), "attachment validation")
  const size = Number(/\.filter\(\|a\|a\.len\(\)<=(\d+)\)/u.exec(files)?.[1])
  const required = /for\(k,min,max\)in\[\("id",1,(\d+)\),\("fileName",1,(\d+)\),\("mimeType",1,(\d+)\)\]/u.exec(files)
  const optional = /for\(k,max\)in\[\("batchId",(\d+)\),\("sourcePath",(\d+)\)\]/u.exec(files)
  requireWire(required && optional, "attachment field bounds")
  const bounds = { items: size, id: Number(required[1]), fileName: Number(required[2]), mimeType: Number(required[3]),
    batchId: Number(optional[1]), sourcePath: Number(optional[2]) }
  requireWire(Object.values(bounds).every(n => Number.isSafeInteger(n) && n > 0), "attachment bounds")
  return output(bounds)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  const rendered = renderConversationReport(read)
  if (process.argv.includes("--check")) requireWire(read(reportOutput) === rendered, "stale " + reportOutput)
  else writeFileSync(new URL("../../" + reportOutput, import.meta.url), rendered)
}

function output(bounds) { return `// Generated by scripts/contracts/generate-conversation-report.mjs. Do not edit.
import type { CodevalancheWorkspaceAgentLoopRun, CodevalancheWorkspaceConversationReport } from "../../../codevalanche/workspace/workspaceSchemas.ts"
import { isRecord } from "../../../isRecord.ts"
import { conversationEnvelope } from "./conversation-http.ts"

import { archiveReport, archiveReportEntry } from "./studio-archive.ts"
export { conversationReportAllQuery, conversationReportEntryLimit } from "./studio-archive.ts"

type Address = { workspaceId: string; conversationId: string }
type Entry = Record<string, unknown> & { kind: string; body: string; createdAt: string }
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

// Native reports carry workspaceId. The route selects the thread. Some earlier
// replies also echo conversationId, and some exports have neither field.
function matches(value: unknown, target: Address): value is Record<string, unknown> {
  return isRecord(value) && (value.workspaceId === undefined || value.workspaceId === target.workspaceId) &&
    (value.conversationId === undefined ||
      (typeof value.conversationId === "string" && value.conversationId.trim() === target.conversationId.trim()))
}

function readableEntry(value: unknown): value is Entry {
  return isRecord(value) && typeof value.kind === "string" && value.kind.length > 0 &&
    typeof value.body === "string" && typeof value.createdAt === "string"
}

function readReport(value: unknown, target: Address, whole: boolean) {
  if (!archiveReport(value) || !matches(value, target) || !matches(value.report, target)) return null
  const report = value.report
  const { entries, entryTotal, entryLimit, entriesTruncated } = report
  if (!Array.isArray(entries) ||
      (entryTotal !== undefined && (!count(entryTotal) || entryTotal < entries.length)) ||
      (entryLimit != null && (!count(entryLimit) || !entryLimit || entries.length > entryLimit)) ||
      (entriesTruncated !== undefined && typeof entriesTruncated !== "boolean")) return null
  const incomplete = entryTotal !== undefined && entryTotal > entries.length
  if (entryTotal !== undefined && entriesTruncated !== undefined && incomplete !== entriesTruncated) return null
  if ((incomplete || entriesTruncated) && (whole || !entries.length)) return null
  const visible = entries.filter(archiveReportEntry).filter(row => whole || historyEntry(row))
  const damaged = visible.length < entries.length
  if (damaged && (whole || !visible.length)) return null
  return { entries: visible, damaged, history: value.agentLoopHistory,
    report: damaged ? { ...report, entries: visible, entriesTruncated: true } : report }

}

export function readConversationExportEntries(httpOk: boolean, value: unknown, target: Address) {
  return httpOk ? readReport(value, target, true)?.entries ?? null : null
}

// Validate the fields consumed by history merging, without replacing the
// original records or requiring fields that older display reports do not have.
function historyEntry(row: Entry) {
  return typeof row.id === "string" && row.id.length > 0 && (row.relatedId == null || typeof row.relatedId === "string") &&
    (row.changedPaths === undefined || (Array.isArray(row.changedPaths) && row.changedPaths.every(path => typeof path === "string"))) &&
    (row.title === undefined || typeof row.title === "string") &&
    ["attachments", "changedFiles", "changedFileDiffs", "coordinationFileDiffs"].every(key =>
      row[key] === undefined || (Array.isArray(row[key]) && row[key].every(isRecord)))
}

function historyRows(report: Record<string, unknown>): report is Record<string, unknown> & CodevalancheWorkspaceConversationReport {
  if (!Array.isArray(report.entries)) return false
  return report.entries.every(row => readableEntry(row) && historyEntry(row))
}

function loopRun(value: unknown, target: Address): value is CodevalancheWorkspaceAgentLoopRun {
  return isRecord(value) && typeof value.id === "string" && !!value.id && matches(value, target)
}

export function readConversationHistoryResponse(httpOk: boolean, value: unknown, target: Address, mode: "side" | "worker") {
  const result = httpOk && readReport(value, target, false)
  const failure = { ok: false as const, error: isRecord(value) && typeof value.error === "string" ? value.error : undefined }
  if (!result || (mode === "worker" && result.report.workspaceId !== target.workspaceId) || !historyRows(result.report)) return failure
  const { history = [] } = result
  if (!Array.isArray(history) || !history.every((run): run is CodevalancheWorkspaceAgentLoopRun => loopRun(run, target))) return failure
  return { ok: true as const, report: result.report, agentLoopHistory: history, damaged: result.damaged }
}

// A slice has its own pagination envelope. Native pages can have a smaller
// window than entryTotal even when the report says entriesTruncated=false.
function sliceWindow(report: unknown, value: unknown) {
  if (!isRecord(report)) return null
  const { entries, entryTotal, entryLimit, entriesTruncated } = report
  if (!Array.isArray(entries) || (entryTotal !== undefined && (!count(entryTotal) || entryTotal < entries.length)) ||
      (entryLimit != null && (!count(entryLimit) || !entryLimit || entries.length > entryLimit)) ||
      (entriesTruncated !== undefined && typeof entriesTruncated !== "boolean")) return null
  const { length } = entries
  if (value === undefined) return { entries, entryTotal, entriesTruncated, page: { total: undefined, revisionChanged: undefined } }
  if (!isRecord(value)) return null
  const { total, returned, olderRemaining, limit, revisionChanged, oldestEntryId, oldestEntryCreatedAt, anchor } = value
  if (total !== undefined && (!count(total) || total < length || (entryTotal !== undefined && entryTotal !== total))) return null
  if (returned !== undefined && (!count(returned) || returned !== length)) return null
  const knownTotal = total ?? entryTotal
  if (olderRemaining !== undefined && (!count(olderRemaining) ||
      (count(knownTotal) && olderRemaining > knownTotal - length))) return null
  if (limit !== undefined && (!count(limit) || !limit || limit < length)) return null
  if (revisionChanged !== undefined && typeof revisionChanged !== "boolean") return null
  if (oldestEntryId != null && typeof oldestEntryId !== "string") return null
  if (oldestEntryCreatedAt != null && typeof oldestEntryCreatedAt !== "string") return null
  if (anchor !== undefined && typeof anchor !== "string") return null
  // The native cursor names the first raw row, before any damaged rows are removed.
  const first = entries[0]
  if (!length && (oldestEntryId != null || oldestEntryCreatedAt != null)) return null
  if (isRecord(first) && ((typeof first.id === "string" && oldestEntryId != null && first.id !== oldestEntryId) ||
      (typeof first.createdAt === "string" && oldestEntryCreatedAt != null && first.createdAt !== oldestEntryCreatedAt))) return null
  return { entries, entryTotal, entriesTruncated, page: { total, revisionChanged } }
}

// Message attachment limits count Unicode scalar values. Legacy run records
// carry summaries from a different producer with no such length limits.
const messageFiles = ${JSON.stringify(bounds)}
function fileText(value: unknown, limit?: number) {
  return typeof value === "string" && value.length > 0 && !/[\\uD800-\\uDFFF]/u.test(value) &&
    (limit === undefined || (value.length <= 2 * limit && Array.from(value).length <= limit))
}
function sliceFile(value: unknown, stored: boolean) {
  const limits = stored ? messageFiles : undefined
  return isRecord(value) && fileText(value.id, limits?.id) && fileText(value.fileName, limits?.fileName) &&
    fileText(value.mimeType, limits?.mimeType) && count(value.sizeBytes) &&
    (value.kind === "image" || value.kind === "document") &&
    (value.origin === undefined || value.origin === "agent" || value.origin === "user") &&
    (value.batchId === undefined || fileText(value.batchId, limits?.batchId)) &&
    (value.sourcePath === undefined || fileText(value.sourcePath, limits?.sourcePath)) &&
    (value.generatedImageId === undefined || (typeof value.generatedImageId === "string" && /^[0-9a-f]{64}$/u.test(value.generatedImageId))) &&
    value.previewUrl == null
}

// The native slice forwards matching legacy runs as JSON. An absent optional
// field must not turn a readable historical message into a failed page.
function sliceRun(value: unknown, target: Address): value is CodevalancheWorkspaceAgentLoopRun {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim() || !matches(value, target)) return false
  return (value.attachments === undefined || (Array.isArray(value.attachments) && value.attachments.every(file => sliceFile(file, false)))) &&
    (value.changedPaths === undefined || (Array.isArray(value.changedPaths) && value.changedPaths.every(path => typeof path === "string"))) &&
    (value.durationMs === undefined || count(value.durationMs)) &&
    (value.status === undefined || typeof value.status === "string")
}

function sliceEntry(value: unknown, target: Address) {
  if (!readableEntry(value) || !historyEntry(value) || !matches(value, target) ||
      typeof value.id !== "string" || !value.id.trim()) return false
  if (!["user", "agent", "artifact", "system"].includes(value.kind)) return false
  // The first page shows a status it does not know; an older page must not lose the message over it.
  if (value.status !== undefined && typeof value.status !== "string") return false
  const { origin, attachments } = value
  // A fork can carry a different origin.taskId. It is not the selected thread.
  if (origin != null && (!isRecord(origin) || typeof origin.taskId !== "string" ||
      (origin.providerId != null && typeof origin.providerId !== "string") ||
      (origin.taskTitle !== undefined && typeof origin.taskTitle !== "string"))) return false
  if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > messageFiles.items ||
    !attachments.every(file => sliceFile(file, true)))) return false
  return true
}

export function readConversationSliceResponse(httpOk: boolean, value: unknown, target: Address, older = false, status?: number) {
  if (httpOk !== true || !conversationEnvelope("read_slice", status, value, ["page", "revision"]) || !matches(value, target) ||
      !target.workspaceId.trim() || !target.conversationId.trim() || !matches(value.slice, target)) return null
  const { selectedConversationId, selectedConversationArchived, conversationReport: report,
    agentLoopHistory, startProvenance } = value.slice
  if (selectedConversationId !== target.conversationId || typeof selectedConversationArchived !== "boolean" ||
      startProvenance != null || !Array.isArray(agentLoopHistory) ||
      !matches(report, target) || report.workspaceId !== target.workspaceId ||
      (value.revision !== undefined && typeof value.revision !== "string")) return null
  if (value.selectedConversationId !== undefined && value.selectedConversationId !== target.conversationId) return null
  if (report.selectedConversationId !== undefined && report.selectedConversationId !== target.conversationId) return null
  for (const key of ["workspaceName", "templateId", "readinessStatus", "generatedAt"]) {
    if (report[key] !== undefined && typeof report[key] !== "string") return null
  }
  if (report.promptPresets !== undefined && (!Array.isArray(report.promptPresets) ||
      !report.promptPresets.every(row => isRecord(row) && typeof row.id === "string" &&
        typeof row.label === "string" && typeof row.prompt === "string" && typeof row.intent === "string"))) return null
  const snapshot = sliceWindow(report, value.page)
  if (!snapshot) return null
  const { entries, entryTotal, entriesTruncated, page } = snapshot
  const ids = new Set<string>()
  const visible = entries.filter(row => {
    if (!sliceEntry(row, target) || ids.has(row.id)) return false
    ids.add(row.id)
    return true
  })
  if (entries.length && !visible.length) return null
  const runs = agentLoopHistory.filter((item): item is CodevalancheWorkspaceAgentLoopRun => sliceRun(item, target))
  const damaged = visible.length < entries.length || runs.length < agentLoopHistory.length
  const total = entryTotal ?? page.total
  if (!entries.length && (damaged || (!older && ((count(total) && total > 0) || entriesTruncated === true)))) return null
  const normalized = { ...report, entries: visible,
    ...(total === undefined ? {} : { entryTotal: total }),
    ...(damaged ? { entriesTruncated: true } : {}) }
  if (!historyRows(normalized)) return null
  const slice = { selectedConversationId, selectedConversationArchived, conversationReport: normalized,
    agentLoopHistory: runs, startProvenance: null }
  return { slice, damaged, revision: value.revision ?? "", page }
}
` }
