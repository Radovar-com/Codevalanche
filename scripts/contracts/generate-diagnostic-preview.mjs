import { readFileSync, writeFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { stripRustComments } from "./wire-constant-readers.mjs"

export const diagnosticPreviewOutput = "lib/generated/contracts/workspace-routes/diagnostic-preview.ts"

function need(value, context) {
  if (!value) throw Error("Diagnostic preview: " + context)
  return value
}

const diagnosticPath = "contracts/diagnostic-replies.json"
function diagnosticTransport(samples) {
  const { prepared, discarded, download, failed, invalid, invalidJson, busy } = samples
  need(Object.keys(samples).length === 7 && [prepared, discarded, download, failed, invalid, invalidJson, busy]
    .every(row => Number.isSafeInteger(row?.status) && row.status >= 100 && row.status < 600), "native cases")
  need(prepared.body?.ok === true && typeof prepared.body.token === "string" && Array.isArray(prepared.body.preview?.files)
    && discarded.body?.ok === true && typeof download.type === "string" && download.type.length > 0
    && [prepared, discarded, download].every(row => row.status >= 200 && row.status < 300), "successful replies")
  need([failed, invalid, invalidJson, busy].every(row => row.body?.ok === false && row.status >= 400)
    && [failed, invalid].every(row => typeof row.body.error === "string" && /^[a-z][a-z0-9_]+$/u.test(row.body.error))
    && invalid.body.error !== failed.body.error && invalidJson.body.error === invalid.body.error
    && invalidJson.status === invalid.status && invalidJson.body.issues?.length === 1, "refusal replies")
  return {
    prepare: prepared.status, discard: discarded.status, download: download.status, mime: download.type,
    busy: busy.status, invalidJson: { code: invalidJson.body.error, issue: invalidJson.body.issues[0].code },
    errors: [failed, invalid].map(row => ({ status: row.status, code: row.body.error })),
  }
}

export function verifyDiagnosticExport(log, expected) {
  const records = log.split(/\r?\n/u).filter(line => line.startsWith("CV_DIAGNOSTIC_REPLIES "))
  need(records.length === 1, "one compiled diagnostic reply export")
  const actual = JSON.parse(records[0].slice("CV_DIAGNOSTIC_REPLIES ".length))
  need(isDeepStrictEqual(actual, expected), "compiled diagnostic replies changed")
}

export function renderDiagnosticPreview(read) {
  const compact = file => stripRustComments(read(file)).replace(/"(?:\\.|[^"\\])*"|\s+/gu,
    part => part.startsWith('"') ? part : "")
  const route = compact("desktop/src-tauri/src/native_route_diagnostic_export.rs")
  need(route.includes('lettoken=self.sessions.prepare(owner,preview.clone());') &&
    route.includes("structPrepared<'a>{ok:bool,token:&'astr,preview:&'aserde_json::value::RawValue,}") &&
    route.includes("Prepared{ok:true,token,preview}") &&
    route.includes('Some("discard")ifvalidation["token"].is_string()=>Ok(DiagnosticReply::Discarded.send())') &&
    route.includes('("content-type","application/zip")'), "route")
  const host = "desktop/native/rust/codevalanche-native-host/src/desktop_diagnostic_"
  const pack = compact(host + "pack.rs")
  const token = need(/token\.len\(\)==(\d+)&&token\.iter\(\)\.all\(\|n\|matches!\(n,48\.\.=57\|97\.\.=102\)\)/u.exec(pack), "handle")
  const limits = need(/selected,J::Array\(items\)ifitems\.len\(\)<=(\d+)&&items\.iter\(\)\.all\(\|v\|text\(v\)\.is_some_and\(\|s\|s\.len\(\)<=(\d+)\)\)/u.exec(pack), "selection")
  need(pack.includes('body.get("token").and_then(text).filter(|t|valid_token(t))') &&
    pack.includes('preview.get("files").and_then(|files|crate::desktop_diagnostic_zip::build(files,&selected).ok())'), "request")
  const collector = compact(host + "collector.rs")
  need(collector.includes('("path",string(path)),("kind",string(kind)),("contents",J::String(contents)),("truncated",J::Bool(truncated))') &&
    collector.includes('("files",J::Array(files)),("unavailable",J::Array(unavailable))'), "file shape")
  const first = need(/letmutfiles=vec!\[file\("([^"]+)","(\w+)",sanitized_json\(versions\),false,?\)\]/u.exec(collector), "versions")
  const local = need(/files\.push\(file\("([^"]+)","(\w+)",sanitized_json\(local\),truncated,?\)\)/u.exec(collector), "local inventory")
  const settings = need(/files\.push\(file\("([^"]+)","(\w+)",sanitized_json\(safe_settings\(&v\)\),false,?\)\);\}else\{unavailable\.push\(string\("(\w+)"\)\)/u.exec(collector), "settings")
  const logs = need(/for\(kind,name,relative\)in\[([^\]]+)\]/u.exec(collector), "log catalog")[1]
  const entry = /\("(\w+)","([^"]+)","[^"]+",?\),?/gu
  need(settings[2] === settings[3] && !logs.replace(entry, "") &&
    collector.includes("ifpresent.is_empty(){unavailable.push(string(kind));continue;") &&
    collector.includes("files.push(file(name,kind,contents,") && collector.split("files.push(").length === 4, "availability")
  const rows = [[first[1], first[2]], ...Array.from(logs.matchAll(entry), row => [row[2], row[1]]),
    [local[1], local[2]], [settings[1], settings[2]]]
  const transport = diagnosticTransport(JSON.parse(read(diagnosticPath)))
  const policy = { transport, handle: Number(token[1]), count: Number(limits[1]), length: Number(limits[2]),
    files: Object.fromEntries(rows), required: [first[2], local[2]] }
  need([policy.handle, policy.count, policy.length].every(n => Number.isSafeInteger(n) && n > 0) &&
    rows.length <= policy.count && Object.keys(policy.files).length === rows.length &&
    new Set(Object.values(policy.files)).size === rows.length &&
    rows.every(([path]) => path.length <= policy.length && /^[a-z0-9][a-z0-9_-]*\.[a-z0-9]+$/u.test(path)), "catalog")
  return output(JSON.stringify(policy, null, 2))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  if (process.argv.includes("--from-stdin")) verifyDiagnosticExport(readFileSync(0, "utf8"), JSON.parse(read(diagnosticPath)))
  const rendered = renderDiagnosticPreview(read)
  if (process.argv.includes("--check")) need(read(diagnosticPreviewOutput) === rendered, "stale " + diagnosticPreviewOutput)
  else writeFileSync(new URL("../../" + diagnosticPreviewOutput, import.meta.url), rendered)
}

function output(policy) { return String.raw`// Generated by scripts/contracts/generate-diagnostic-preview.mjs. Do not edit.
import { isRecord } from "../../../isRecord.ts"

const policy = ${policy} as const
const kinds = new Map<string, string>(Object.entries(policy.files))
const optional = new Set<string>(kinds.values())
for (const kind of policy.required) optional.delete(kind)

type PreviewPath = keyof typeof policy.files
export type PreparedDiagnostic = { token: string; selected: PreviewPath[] }

function isPath(value: unknown): value is PreviewPath {
  return typeof value === "string" && value.length <= policy.length && kinds.has(value)
}

function selection(value: unknown): PreviewPath[] | null {
  if (!isRecord(value) || !Array.isArray(value.files) || !value.files.length || value.files.length > policy.count) return null
  const paths: PreviewPath[] = []
  const seen = new Set<string>()
  // Historical clients consumed paths alone. Never combine that projection with a damaged full inventory.
  const compact = !Object.hasOwn(value, "unavailable")
  for (const file of value.files) {
    if (!isRecord(file) || !isPath(file.path)) return null
    const kind = policy.files[file.path]
    if (!kind || seen.has(kind)) return null
    if (compact ? Object.keys(file).length !== 1 :
        file.kind !== kind || typeof file.contents !== "string" || typeof file.truncated !== "boolean") return null
    seen.add(kind)
    paths.push(file.path)
  }
  if (compact) return paths
  if (!Array.isArray(value.unavailable) || value.unavailable.length + paths.length !== kinds.size) return null
  for (const kind of value.unavailable) {
    if (typeof kind !== "string" || !optional.has(kind) || seen.has(kind)) return null
    seen.add(kind)
  }
  return paths
}

type DiagnosticIssue = { code: typeof policy.transport.invalidJson.issue; path: []; message: string }

function validIssue(value: unknown): value is DiagnosticIssue {
  return isRecord(value) && value.code === policy.transport.invalidJson.issue
    && Array.isArray(value.path) && value.path.length === 0 && typeof value.message === "string"
}

function rejection(status: number, value: unknown) {
  const invalid = { state: "invalid" as const, error: null }
  if ([0, 404, 405, 501].includes(status)) return { state: "unavailable" as const, error: null }
  if (!isRecord(value) || value.ok !== false || value.errorCode != null || value.code != null ||
      value.errorInfo != null || value.reason != null) return invalid
  if (status === policy.transport.busy && value.error === undefined && value.issues === undefined) {
    return { state: "refused" as const, error: null }
  }
  const error = policy.transport.errors.find(row => row.status === status && value.error === row.code)?.code
  if (!error) return invalid
  if (value.issues !== undefined && (error !== policy.transport.invalidJson.code ||
      !Array.isArray(value.issues) || value.issues.length !== 1 || !validIssue(value.issues[0]))) return invalid
  return { state: "refused" as const, error }
}

export function readDiagnosticRefusal(status: number, value: unknown): string | null {
  if (!isRecord(value) || value.token != null || value.preview != null) return null
  return rejection(status, value).error
}

export function readDiagnosticDiscard(status: number, value: unknown) {
  if (status !== policy.transport.discard) return rejection(status, value)
  return isRecord(value) && value.ok === true && value.error == null && value.issues == null
    && value.errorCode == null && value.code == null && value.token == null && value.preview == null
    ? { state: "discarded" as const } : { state: "invalid" as const, error: null }
}

export function acceptsDiagnosticDownload(response: Response) {
  return response.ok && response.status === policy.transport.download &&
    response.headers.get("content-type") === policy.transport.mime
}

export function readDiagnosticPreparation(httpOk: boolean, value: unknown, status: number) {
  if (!httpOk) return rejection(status, value)
  if (status !== policy.transport.prepare || !isRecord(value) || value.ok !== true ||
      typeof value.token !== "string" || value.token.length !== policy.handle || /[^0-9a-f]/u.test(value.token)) {
    return { state: "invalid" as const, error: null }
  }
  const error = policy.transport.errors.find(row => value.error === row.code)?.code ?? null
  const paths = value.error == null && value.reason == null && value.code == null && value.errorCode == null &&
    value.errorInfo == null && value.issues === undefined ? selection(value.preview) : null
  return paths ? { state: "ready" as const, token: value.token, selected: paths }
    : { state: "discard" as const, token: value.token, error }
}
` }
