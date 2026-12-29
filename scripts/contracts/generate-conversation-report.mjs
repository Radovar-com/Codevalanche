import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

export const reportOutput = "lib/generated/contracts/workspace-routes/conversation-report.ts"
const rowsOutput = "lib/generated/contracts/workspace-routes/conversation-rows.ts"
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
  for (const [file, rendered] of [[reportOutput, renderConversationReport(read)], [rowsOutput, renderConversationRows(read)]]) {
    if (process.argv.includes("--check")) requireWire(read(file) === rendered, "stale " + file)
    else writeFileSync(new URL("../../" + file, import.meta.url), rendered)
  }
}

// The rows themselves, from the structures that write them. The words of `kind` and `status` are
// the ones the engine can produce; what a stored JSON value holds stays unknown here.
function renderConversationRows(read) {
  const rust = file => stripRustComments(read("desktop/native/rust/codevalanche-conversations/src/" + file + ".rs").replaceAll("\r", ""))
    .replace(/^[ \t]*\n/gmu, "")
  const compact = text => text.replace(/"(?:\\.|[^"\\])*"|\s+/gu, part => part.startsWith('"') ? part : "")
  const text = "z.string()", count = "z.number().int().nonnegative()", unknown = "z.unknown()"
  const oneOf = words => "z.enum(" + JSON.stringify(words) + ")"
  const types = { String: text, JsString: text, bool: "z.boolean()", usize: count, Value: unknown, Json: unknown,
    Origin: "conversationOriginRow", Entry: "conversationEntryRow" }
  const type = (name, local) => {
    const [, wrapper, inner] = /^(Option|Omitted|Vec)<(.+)>$/u.exec(name) ?? []
    if (wrapper === "Omitted") return type(inner, local) + ".optional()"
    if (wrapper === "Option") return type(inner, local) + ".nullable()"
    if (wrapper === "Vec") return "z.array(" + type(inner, local) + ")"
    const known = local[name] ?? types[name]
    requireWire(known, "unread type " + name)
    return known
  }
  const fields = (source, name, words = {}, local = {}) => {
    const wire = source.replace(/ {4}#\[serde\(skip_serializing_if = "Option::is_none"\)\]\n(    pub \w+: )Option</gu, "$1Omitted<")
    const rows = new Map(readSerdeStructFields(wire, name, { context: "conversation", renderType: rust => type(rust, local) }))
    for (const [key, values] of Object.entries(words)) {
      requireWire(rows.get(key) === text, name + "." + key)
      rows.set(key, oneOf(values))
    }
    return rows
  }
  const shape = rows => "z.object({\n" + [...rows].map(([key, value]) => "  " + key + ": " + value + ",\n").join("") + "})"

  const projection = rust("projection/entries")
  const extra = "    #[serde(flatten)]\n    pub extra: Map<String, Value>,\n"
  requireWire(projection.includes(extra), "entry extras")
  const packed = compact(projection)
  const results = part => {
    const plain = /^"(\w+)"$/u.exec(part)
    if (plain) return [plain[1]]
    const call = /^&?(loop_status|message_status)\(/u.exec(part)
    const body = call ? packed.split("fn" + call[1] + "(")[1].split(/fn\w+[(<]/u)[0] : part
    const words = [...body.matchAll(/(?:\{|=>)"(\w+)"(?=[,}])/gu)].map(match => match[1])
    if (call?.[1] === "message_status") words.push(...results("loop_status("))
    requireWire(words.length, "words of " + part)
    return words
  }
  // The members between two brackets, from the first character after the opening one.
  const members = open => {
    const parts = [""]
    let depth = 0
    for (const token of open.match(/"(?:\\.|[^"\\])*"|[^"]/gu)) {
      if (!depth && /^[)}\]]$/u.test(token)) break
      if (!depth && token === ",") { parts.push(""); continue }
      depth += /^[([{]$/u.test(token) ? 1 : /^[)\]}]$/u.test(token) ? -1 : 0
      parts[parts.length - 1] += token
    }
    return parts
  }
  const calls = [...packed.matchAll(/(?<!fn|\.|\w)entry\(/gu)].map(({ index, 0: name }) => members(packed.slice(index + name.length)))
  requireWire(calls.length > 1 && packed.includes("fnentry(id:implInto<JsString>,kind:&str,title:JsString,body:JsString,status:&str,") &&
    packed.split("Entry{id:id.into(),kind:kind.into(),").length === 2 && !/\.(?:kind|status)=[^=]/u.test(packed + compact(rust("projection/reports"))), "entry writer")
  const words = at => [...new Set(calls.flatMap(parts => results(parts[at])))].sort()

  const extras = [...packed.matchAll(/e\.extra\.insert\((?:"(\w+)"|k)\.into\(\)/gu)].flatMap(([, key]) =>
    key ? [key] : [...packed.split("forkin[")[1].split("]")[0].matchAll(/"(\w+)"/gu)].map(match => match[1])).sort()
  requireWire(extras.length > 1, "extra members")

  // One stored file, as the message schema admits it and copies it.
  const files = compact(rust("messages/schema")).split('m.extra.get_mut("attachments"){')[1]
  const stored = files.split("letmutnormalized=Map::new();")
  const listed = [...stored[1].split("forkin[")[1].split("]")[0].matchAll(/"(\w+)"/gu)].map(match => match[1])
  const bounded = part => [...stored[0].split("for(" + part + ")in[")[1].split("]")[0].matchAll(/\("(\w+)",/gu)].map(match => match[1])
  const choice = key => {
    const match = new RegExp('"' + key + '"\\)?\\]?(?:\\.as_str\\(\\)|\\.is_some_and\\(\\|v\\|!matches!\\(v\\.as_str\\(\\)),Some\\(((?:"\\w+"\\|?)+)\\)', "u").exec(stored[0])
    requireWire(match, "file." + key)
    return oneOf([...match[1].matchAll(/\w+/gu)].map(([word]) => word))
  }
  const required = new Map(bounded("k,min,max").map(key => [key, text]))
  required.set("kind", choice("kind"))
  requireWire(stored[0].includes('integer(&attachment["sizeBytes"]).is_none_or('), "file.sizeBytes")
  required.set("sizeBytes", count)
  const optional = new Map(bounded("k,max").map(key => [key, text]))
  optional.set("origin", choice("origin"))
  requireWire(stored[0].includes('raw.get("generatedImageId").is_some_and(|v|!hex(v))'), "file.generatedImageId")
  optional.set("generatedImageId", text)
  requireWire(listed.length === required.size + optional.size, "file members")
  const file = new Map(listed.map(key => {
    requireWire(required.has(key) || optional.has(key), "file." + key)
    return [key, required.get(key) ?? optional.get(key) + ".optional()"]
  }))

  const attachments = rust("attachments/mod")
  const upload = /#\[derive\(serde::Serialize\)\]\n#\[serde\(rename_all = "camelCase"\)\]\npub\(crate\) struct UploadSummary \{\n[^}]+\}/u.exec(attachments)?.[0]
  const uploaded = /letkind=if[^{]+\{"(\w+)"\}else\{"(\w+)"\};/u.exec(compact(attachments))
  requireWire(upload && uploaded, "upload")
  const uploadRow = fields(upload.replace("serde::Serialize", "Serialize").replace(/^ {4}(\w+): /gmu, "    pub $1: ").replace("&'static str", "String"),
    "UploadSummary", { kind: uploaded.slice(1).sort() })

  const entry = fields(projection.replace(extra, ""), "Entry", { kind: words(1), status: words(4) })
  const reports = rust("projection/reports")
  const resumed = /resume_origin:[^]+?json!\(\{"(\w+)":cid,"(\w+)":from,"(\w+)":rows\.iter\(\)\.find\([^]+?\)\.map\(/u.exec(compact(reports))
  requireWire(resumed, "resume origin")
  const report = fields(reports, "Report")
  requireWire(report.get("resumeOrigin") === unknown + ".optional()", "resume origin member")
  report.set("resumeOrigin", "z.object({ " + resumed[1] + ": z.string(), " + resumed[2] + ": z.string(), " + resumed[3] + ": z.string().nullable() }).optional()")

  // The first page of the browser is written by hand: it must name the same members. What it leaves out may be missing.
  const boot = compact(stripRustComments(read("desktop/native/rust/browser-bootstrap/src/report.rs").replaceAll("\r", "")))
  const objects = start => boot.split("json!({").slice(1).filter(part => part.startsWith(start))
    .map(part => members(part).map(member => /^"(\w+)":/u.exec(member)[1]))
  const first = objects('"workspaceId":'), rows = objects('"id":').filter(keys => keys.includes("body"))
  const late = [...boot.split('entry["hasRuntimeGeneratedNormalSuccessReceipt"]=')[1].split("]{entry[key]=value}")[0].matchAll(/\("(\w+)",/gu)].map(match => match[1])
  const added = [...boot.matchAll(/entry\["(\w+)"\]=|forkeyin\[([^\]]+)\]\{if!s\(&message\[key\]\)/gu)]
    .flatMap(([, key, keys]) => key ? [key] : keys.match(/\w+/gu))
  requireWire(first.length === 2 && first.flat().every(key => report.has(key)), "browser report")
  requireWire(rows.length === 3 && [...rows.flat(), ...late, ...added].every(key => entry.has(key) || extras.includes(key)) &&
    [[...rows[0], ...late], rows[1], rows[2]].every(keys => [...entry].every(([key, value]) => value.endsWith(".optional()") || keys.includes(key))), "browser entry")
  const omitted = [...report].filter(([key, value]) => !value.endsWith(".optional()") && !first.every(keys => keys.includes(key))).map(([key]) => key)
  requireWire(omitted.length, "browser omissions")
  requireWire(compact(reports).split("start_provenance:").slice(1).every(part => /^(?:Option<Value>|None),/u.test(part)), "start provenance")
  const slice = readSerdeStructFields(reports, "Slice", { context: "conversation", renderType: rust => ({
    String: "string", bool: "boolean", Report: "Report", "Vec<Json>": "Run[]", "Option<Value>": "null" })[rust] })
  requireWire(slice.every(([, member]) => member), "slice types")
  return [
    "// Generated by scripts/contracts/generate-conversation-report.mjs. Do not edit.",
    'import { z } from "zod"',
    "",
    "/** Where a row was written: the task and the agent that answered. */",
    "export const conversationOriginRow = " + shape(fields(projection, "Origin")),
    "/** One file of a saved message. */",
    "export const conversationFileRow = " + shape(file),
    "/** One file as the upload answers it. */",
    "export const uploadedFileRow = " + shape(uploadRow),
    "/** One row of a conversation, without what the saved message adds to it. */",
    "export const conversationEntryRow = " + shape(entry),
    "/** What the saved message adds to its row, by name. */",
    "export type ConversationEntryExtra = " + extras.map(key => JSON.stringify(key)).join(" | "),
    "export const conversationReportRow = " + shape(report),
    "/** What the engine always sends and the first page of the browser leaves out. */",
    "export const conversationReportOmitted = { " + omitted.map(key => key + ": true").join(", ") + " } as const",
    "/** An open conversation: the engine sends the older runs as they were kept. */",
    "export type ConversationSliceRow<Report, Run> = {",
    ...slice.map(([key, member]) => "  " + key + ": " + member),
    "}",
    "",
  ].join("\n")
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

export function readConversationHistoryResponse(httpOk: boolean, value: unknown, target: Address, mode: "side" | "worker") {
  const result = httpOk && readReport(value, target, false)
  const failure = { ok: false as const, error: isRecord(value) && typeof value.error === "string" ? value.error : undefined }
  if (!result || (mode === "worker" && result.report.workspaceId !== target.workspaceId) || !historyRows(result.report)) return failure
  const { history = [] } = result
  // Another conversation's run refuses the answer. A damaged run is left out alone.
  if (!Array.isArray(history) || history.some(run => isRecord(run) && !matches(run, target))) return failure
  const runs = history.filter((run): run is CodevalancheWorkspaceAgentLoopRun => sliceRun(run, target))
  return { ok: true as const, report: result.report, agentLoopHistory: runs, damaged: result.damaged || runs.length < history.length }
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
