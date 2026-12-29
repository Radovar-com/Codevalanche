// Reads the two native Settings views. Disk compatibility stays with their Rust owners.
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { androidOutput, renderAndroidStatus } from "./render-android-status.mjs"
import { renderRefused, renderRefusedObject } from "./rust-zod-rows.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

export const settingsOutput = "lib/generated/contracts/workspace-routes/settings-reads.ts"
const need = (condition, name) => {
  if (!condition) throw Error("Settings read contract: " + name)
}
const compact = source => source.replace(/\s+/g, "")
function one(source, expression, name) {
  const values = [...source.matchAll(expression)]
  need(values.length === 1, name)
  return values[0][1]
}
function members(source, expression) {
  return [...new Set([...source.matchAll(expression)].map(match => match[1]))].sort()
}
function renderType(type) {
  switch (type) {
    case "String": return "z.string()"
    case "Option<String>": return "z.string().nullable()"
    case "bool": return "z.boolean()"
    case "u64": return "z.number().int().nonnegative()"
    default: throw Error("Unsupported settings field type " + type)
  }
}

function voiceView(read) {
  const native = file => stripRustComments(read("desktop/native/rust/codevalanche-conversations/src/voice/" + file))
  const catalog = native("catalog.rs")
  const store = native("model_store.rs")
  const engine = compact(native("engine.rs"))
  const routes = compact(native("engine_routes.rs"))
  const jobs = compact(native("engine_jobs.rs"))
  need(routes.includes('request.method=="GET"') && routes.includes('request.method!="POST"') &&
    routes.split("host.effective_status_with_start(").length === 3 &&
    routes.includes('EnginePost::Failed(ActionFailure{ok:Flag,error:error.message,reason:ifknown{error.code}else{"action-failed".into()},}).send(ifknown{error.status}else{500})'),
  "voice GET and POST")
  need(engine.includes('json!({"ok":true,"variants":self.inner.config.variants,"installed":installed,"jobs":jobs,"providerRouteAvailable":provider_available,"localEngineResidency":"not-installed","selectedModelId":selected})') &&
    engine.includes('letmutvalue=self.local_status(keys.openai)?;') &&
    engine.includes('value["localEngine"]=local;') && engine.includes('letlocal=json!({"available":') &&
    engine.includes(',"label":ifvalue["engineKind"]') && engine.includes(',"reason":ifvalue["engineKind"]') &&
    engine.includes('value["cloudKeys"]=json!({"groq":keys.groq,"openai":keys.openai})') &&
    engine.includes('provider_id.filter(|p|p=="groq"||p=="openai")'), "voice status")
  for (const [field, variable] of Object.entries({
    available: "available", engineLabel: "label", engineKind: "kind", unavailableReason: "reason",
    activeModelId: "active", localEngineResidency: "state",
  })) need(engine.includes('value["' + field + '"]=json!(' + variable + ')'), field)
  const effective = engine.split("fneffective_status_with_start(")[1]?.split("Ok(value)")[0]
  for (const field of ["available", "engineKind", "engineLabel", "unavailableReason", "unavailableCode", "destination"]) {
    need(effective?.replaceAll("==", "").split('value["' + field + '"]=').length === 3, "effective voice " + field)
  }
  const residency = members(engine, /(?:None,|Some\(r\.model_id\),|ifcode=="no-binary"\{|else\{)"([a-z-]+)"[})]/g)
  need(residency.length === 5 && residency.includes("not-installed"), "voice residency")
  const phases = members(jobs + compact(store), /(?:j\.phase=|phase:|"phase":|state\(host,&v\.id,)"([a-z-]+)"/g)
  need(phases.length === 6 && phases.includes("absent"), "voice phases")
  const active = one(jobs, /json!\(\{("modelId":j\.id,[^}]+)\}\)/g, "active job")
  const staged = one(compact(store), /jobs\.push\(json!\(\{("modelId":v\.id,[^}]+)\}\)\)/g, "staged job")
  const wire = { modelId: "id", phase: "phase", receivedBytes: "received", totalBytes: "total", error: "error", resumable: "resumable" }
  const fields = {}
  for (const [key, name] of Object.entries(wire)) {
    need(active.includes('"' + key + '":j.' + name), "job " + key)
    const type = one(jobs, new RegExp("pub" + name + ":([A-Za-z0-9<>]+),", "g"), "job type " + name)
    fields[key] = renderType(type)
  }
  need(fields.phase === "z.string()", "phase type")
  fields.phase = "z.enum(" + JSON.stringify(phases) + ")"
  const maxPercent = one(compact(store), /fnpercent\(bytes:u64,total:u64\)->f64\{[^;]*?\.min\((\d+)\.0\)/g, "job percent")
  fields.percent = "z.number().min(0).max(" + maxPercent + ")"
  fields.bytesPerSecond = fields.etaSeconds = "z.number().nonnegative().nullable()"
  for (const projection of [active, staged]) {
    const keys = [...projection.matchAll(/"(\w+)":/g)].map(match => match[1]).sort()
    need(keys.join() === Object.keys(fields).sort().join(), "job fields")
  }
  const receipt = compact(store)
  const maxBytes = one(receipt, /receipt\.size_bytes==0\|\|receipt\.size_bytes>(\d+)/g, "voice installation bytes")
  need(Number.isSafeInteger(Number(maxBytes)) && Number(maxBytes) > 0 &&
    receipt.includes("chrono::DateTime::parse_from_rfc3339(&receipt.installed_at).is_err()") &&
    receipt.includes("receipt.model_id!=id") && receipt.includes("forvin&self.variants{ifletOk(Some(r))=self.receipt(&v.id)"),
    "voice installation receipt")
  const structure = (name, source) => {
    const entries = readSerdeStructFields(source, name, { context: "voice", renderType })
    return ["const " + name + " = z.object({", ...entries.map(([key, type]) => {
      if (key === "digestStatus") {
        need(type === "z.string()" && engine.includes('digest_status=="captured"'), "digest status")
        type = 'z.enum(["captured", "uncaptured"])'
      }
      if (name === "Installed" && key === "sizeBytes") {
        need(type === "z.number().int().nonnegative()", "voice installation size")
        type = "z.number().int().positive().max(" + maxBytes + ")"
      }
      if (name === "Installed" && key === "installedAt") {
        need(type === "z.string()", "voice installation time")
        type = "z.string().refine(voiceReceiptTime)"
      }
      if (name === "Installed" && key === "modelId") {
        need(type === "z.string()", "voice installation id")
        type = "z.string().refine(voiceInstalledId)"
      }
      return "  " + key + ": " + type + ","
    }), "})"]
  }
  return [
    'type NativeStatus = Extract<VoiceReplies["EngineGet"] | VoiceReplies["EnginePost"], { ok: true }>',
    "",
    "function voiceInstalledId(id: string) {",
    "  return !!id.trim() && id !== \".\" && id !== \"..\" && !/[\\\\/\\u0000-\\u001f]/u.test(id)",
    "}",
    "const voiceReceiptDate = z.iso.date()",
    "function voiceReceiptTime(value: string) {",
    "  // Native RFC 3339 permits fractional seconds, numeric offsets and leap seconds.",
    "  return voiceReceiptDate.safeParse(value.slice(0, 10)).success &&",
    "    /^[Tt ](?:[01]\\d|2[0-3]):[0-5]\\d:(?:[0-5]\\d|60)(?:\\.\\d+)?(?:[Zz]|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$/u.test(value.slice(10))",
    "}",
    ...structure("Variant", catalog), ...structure("Installed", store),
    "const Job = z.object({", ...Object.entries(fields).map(([key, type]) => "  " + key + ": " + type + ","), "})",
    "const VoiceSuccess = z.object({",
    "  ok: z.literal(true), error: z.null().optional(),",
    "  reason: z.never().optional(), code: z.never().optional(), errorInfo: z.never().optional(),",
    "})",
    "const VoiceStatus = VoiceSuccess.extend({",
    "  available: z.boolean(), engineLabel: z.string().nullable(),",
    '  engineKind: z.enum(["local", "provider"]).nullable(), unavailableReason: z.string().nullable(),',
    "  variants: z.array(Variant).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),",
    "  installed: z.array(Installed).refine(rows => new Set(rows.map(row => row.modelId)).size === rows.length),",
    "  jobs: z.array(Job),",
    "  activeModelId: z.string().nullable(), providerRouteAvailable: z.boolean(),",
    "  localEngineResidency: z.enum(" + JSON.stringify(residency) + ").optional(),",
    "  selectedModelId: z.string().nullable().optional(),",
    "  localEngine: z.object({ available: z.boolean(), label: z.string().nullable(), reason: z.string().nullable() }).optional(),",
    '  destination: z.enum(["local", "groq", "openai"]).nullable().optional(),',
    "  cloudKeys: z.object({ groq: z.boolean(), openai: z.boolean() }).optional(),",
    '  unavailableCode: z.enum(["no-local-engine", "local-engine-failed", "no-groq-key", "no-openai-key", "openai-needs-openai-model"]).nullable().optional(),',
    '} satisfies { [K in Exclude<keyof NativeStatus, "ok">]: z.ZodType<NativeStatus[K] | undefined> })',
    "type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T",
    "export type VoiceSettingsStatus = Immutable<z.infer<typeof VoiceStatus>>",
    "const Failure = z.object({ ok: z.boolean().optional(), error: z.string().nullish(), reason: z.string().optional() })",
    "",
    "// An incomplete inventory can confirm installations, never actions or total disk use.",
    "export type VoiceInstalledPreview = Pick<VoiceSettingsStatus, \"installed\" | \"variants\">",
    "const VoiceInstallationKey = Installed.pick({ modelId: true })",
    "const VoiceVariantKey = Variant.pick({ id: true })",
    "const PreviewEnvelope = VoiceStatus.extend({",
    "  installed: z.array(z.unknown()), variants: z.array(z.unknown()), jobs: z.array(z.unknown()),",
    "})",
    "",
    "function installedPreview(body: unknown): VoiceInstalledPreview | undefined {",
    "  const envelope = PreviewEnvelope.safeParse(body)",
    "  if (!envelope.success) return",
    "  // A second claim for the same id is ambiguous even if one row is malformed.",
    "  const entries = new Map<string, z.infer<typeof Installed> | null>()",
    "  for (const raw of envelope.data.installed) {",
    "    const id = VoiceInstallationKey.safeParse(raw).data?.modelId",
    "    if (!id) continue",
    "    const row = Installed.safeParse(raw)",
    "    entries.set(id, entries.has(id) || !row.success ? null : row.data)",
    "  }",
    "  const installed = [...entries.values()].flatMap(row => row ? [row] : [])",
    "  if (!installed.length) return",
    "  const labels = new Map<string, z.infer<typeof Variant> | null>()",
    "  for (const raw of envelope.data.variants) {",
    "    const id = VoiceVariantKey.safeParse(raw).data?.id",
    "    if (!id || !entries.get(id)) continue",
    "    const row = Variant.safeParse(raw)",
    "    labels.set(id, labels.has(id) || !row.success || !row.data.label.trim() ? null : row.data)",
    "  }",
    "  return { installed, variants: [...labels.values()].flatMap(row => row ? [row] : []) }",
    "}",
    "",
    "export async function readVoiceSettings(response: Response) {",
    "  let body: unknown",
    "  // A body that is not JSON fails both shapes below.",
    "  try { body = await response.json() } catch { body = undefined }",
    "  const result = VoiceStatus.safeParse(body)",
    "  const failure = Failure.safeParse(body)",
    "  const status = response.ok && result.success ? result.data : null",
    "  const partial = response.ok && !status ? installedPreview(body) : undefined",
    "  return { status, ...(partial ? { partial } : {}),",
    "    ok: response.ok && VoiceSuccess.safeParse(body).success, error: failure.data?.error ?? null, reason: failure.data?.reason }",
    "}",
  ]
}

function storageView(read) {
  const native = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs").replaceAll("\r", ""))
  const host = compact(native("native_route_storage")), endpoint = compact(native("native_route_disk_cleanup"))
  const usage = native("storage_usage")
  const cleanup = stripRustComments(read("desktop/native/rust/codevalanche-native-host/src/desktop_disk_cleanup.rs"))
  const owns = (source, ...keys) => { for (const key of keys) need(source.includes(key), key) }
  const bytes = expression => {
    const value = expression.split("*").map(Number).reduce((total, factor) => total * factor, 1)
    need(Number.isSafeInteger(value) && value > 0, "storage size")
    return value
  }
  const order = one(usage, /pub const ALL: \[Category; \d+\] = \[([^\]]+)\]/gu, "storage category order")
  const ids = [...order.matchAll(/Category::([A-Za-z]+),/gu)].map(([,name]) =>
    one(usage, new RegExp('Category::' + name + ' => "([a-z]+)",', "gu"), name))
  need(ids.length && ids.length === new Set(ids).size && usage.includes("pub const ALL: [Category; " + ids.length + "]"), "storage categories")
  const low = bytes(one(usage, /pub const LOW_DISK_BYTES: u64 = ([0-9 *]+);/gu, "storage warning"))
  const top = Number(one(usage, /pub const TOP_ITEMS: usize = ([1-9]\d*);/gu, "storage item limit"))
  need(Number.isSafeInteger(top), "storage items")
  owns(compact(usage), "free_bytes:free,total_bytes:total,low:free<LOW_DISK_BYTES", "items.truncate(TOP_ITEMS)",
    "id:category.id().to_owned(),bytes:walk.bytes[at],item_count:count,", "items:items.into_iter()", "StorageItem{name,bytes}",
    "worktrees:(*category==Category::Sessions).then_some(walk.worktrees)", "ok:true,checked_at_ms:now_ms,profile_path:profile.to_string_lossy()",
    "total_bytes:walk.bytes.iter().fold(0u64,|sum,b|sum.saturating_add(*b))",
    "partial:walk.partial,categories,disk:disk_value(disk_space(profile))")
  const success = one(host, /fnanswer\(body:&implSerialize\)->ExtensionResponse\{ExtensionResponse\{status:(200),/gu, "complete storage answer")
  owns(host, '&[("GET","desktop.settings_read")]', 'if*request.method!=http::Method::GET{', 'Ok(self.get(request.uri.query(),now_ms))')
  owns(host, 'query_flag(query,"scope","disk")', 'storage_usage::DiskAnswer{ok:true,disk}', 'query_flag(query,"refresh","1")', 'storage_usage::measure(')
  const query = [...host.matchAll(/query_flag\(query,"(\w+)","(\w+)"\)/gu)].map(([,key,value]) => "?" + key + "=" + value)
  const ingress = compact(native("proxy/http_ingress/native"))
  const methodMissing = Number(/"extension_method"=>\((\d+),Vec::new\(\)\)/u.exec(ingress)[1])
  const [, unavailable, reason] = /reason=>\((\d+),serde_json::to_vec\(&serde_json::json!\(\{"ok":false,"error":"(\w+)","reason":reason/u.exec(ingress)
  const space = native("native_route_disk_space")
  const measurement = stripRustComments(read("desktop/native/rust/codevalanche-agent-runtime/src/disk_space.rs").replaceAll("\r", ""))
  const rowIds = readRustConstant(measurement, "ROWS").value
  const path = readRustConstant(space, "PATH").value
  const method = /\("([A-Z]+)","desktop.settings_read"\)/u.exec(compact(space))[1]
  const status = Number(/fnget\(&self\)->ExtensionResponse\{answer\((\d+),&self.report\(\)\)/u.exec(compact(space))[1])
  const revisionLength = Number(/letmutdigest=Sha(\d+)::new\(\)/u.exec(compact(space))[1]) / 4
  const diskFields = {
    "Option<usize>": "count.optional()", "Option<String>": "diskRevision.optional()",
    "Vec<DiskRow>": "z.array(diskRow).length(diskRowId.options.length)",
  }
  const postMethod = /\("([A-Z]+)","desktop.settings_write"\)/u.exec(compact(space))[1]
  const cleared = Number(/answer\((\d+),&DiskCleared\{/u.exec(compact(space))[1])
  const refusal = name => ({
    status: Number(new RegExp("answer\\((\\d+),&Refused::new\\(" + name + "\\)").exec(compact(space))[1]),
    error: readRustConstant(space, name).value,
  })
  const post = { method: postMethod, status: cleared, unknown: refusal("UNKNOWN_ROW"), kept: refusal("COPIES_KEPT") }
  const hostError = JSON.parse(/body:br#"([^#]+)"#\.to_vec\(\)/u.exec(compact(native("proxy/http_ingress/extensions")))[1])
  const shape = (source, name, declared = {}) => readSerdeStructFields(
    source.replaceAll('    #[serde(skip_serializing_if = "Option::is_none")]\n', ""), name, {
      context: "storage",
      renderType: type => declared[type] ?? ({ u64: "count", i64: "count", usize: "count",
        "Option<u64>": "count.optional()", "Option<StorageDisk>": "storageDisk.nullable()",
        "Vec<StorageItem>": "z.array(storageItem)", "Vec<StorageCategory>": "z.array(storageCategory)",
      })[type] ?? renderType(type),
    }).map(([key, schema]) => key + ": " + schema).join(", ")
  const wire = native("native_route_disk_cleanup")
  const constant = name => readRustConstant(wire, name).value
  const get = { status: constant("READ_OK"), failed: constant("READ_FAILED"), error: constant("TRANSPORT_FAILED") }
  owns(endpoint, 'http::Method::GET=>Ok(self.get(now_ms))', 'http::Method::POST=>Ok(self.post(request.body,now_ms))',
    'json_answer(READ_OK,CleanupDisabled{ok:true,enabled:false}', 'READ_OK,CleanupEnabled{ok:true,enabled:true,usage,last:self.service.last_report()',
    'READ_FAILED,CleanupUnread{ok:false,error:TRANSPORT_FAILED.into()',
    'serde_json::from_value::<CleanupRequest>(value)', 'request.action.as_str())!=Some(RUN_ACTION)',
    'json_answer(RUN_OK,CleanupResult{ok:true,report}', 'RUN_BAD_REQUEST,Refused::new(UNSUPPORTED_ACTION)',
    'RUN_UNAVAILABLE,Refused::new(UNAVAILABLE')
  const run = {
    status: constant("RUN_OK"), bad: constant("RUN_BAD_REQUEST"), unsupported: constant("UNSUPPORTED_ACTION"),
    conflict: constant("RUN_UNAVAILABLE"), unavailable: constant("UNAVAILABLE"),
  }
  const rows = one(cleanup, /const CATEGORIES: &\[Category\] = &\[([^\]]+)\];/gu, "cleanup categories")
  const limits = [...compact(rows).matchAll(/Category\{id:"([a-zA-Z]+)",cap:([0-9*]+),days:([1-9]\d*),\},/gu)]
  need(limits.length > 0 && limits.length === rows.split("Category").length - 1 &&
    new Set(limits.map(match => match[1])).size === limits.length, "cleanup limits")
  const policy = Object.fromEntries(limits.map(([,id,cap,days]) => [id, { maxBytes: bytes(cap), maxAgeDays: Number(days) }]))
  owns(compact(cleanup), 'forcatinCATEGORIES{', '"id":cat.id,"maxBytes":cat.cap,"maxAgeDays":cat.days',
    '"bytesBefore":before,"bytesAfter":remaining,"files":files.len()', '"removedFiles":removed,"removedBytes":removed_bytes',
    '"keptRecent":recent,"keptInUse":in_use,"failed":failed', '"ranAtMs":started,"durationMs":clock.elapsed().as_millis()asu64',
    '"dryRun":dry,"truncated":truncated,"categories":reports')
  return `export const storageOrder = z.enum(${JSON.stringify(ids)})
export const storageItemLimit = ${top}
export const storagePath = ${JSON.stringify(readRustConstant(stripRustComments(read("desktop/src-tauri/src/native_route_storage.rs")), "PATH").value)}
export const storageRefresh = ${JSON.stringify(query[1])}
export const storageScope = ${JSON.stringify(query[0])}
export const cleanupRun = ${JSON.stringify(run)} as const
const cleanupRequest = z.object({ ${shape(wire, "CleanupRequest")} }).extend({ action: z.literal(${JSON.stringify(constant("RUN_ACTION"))}) })
export const cleanupAction = { action: cleanupRequest.shape.action.value } as const satisfies z.infer<typeof cleanupRequest>
const count = z.number().int().nonnegative()
export const storageStatus = ${success}
const storageOk = z.object({ ok: z.literal(true), error: z.never().optional(), code: z.never().optional(), errorCode: z.never().optional() })
export const storageDisk = z.object({
  ${shape(usage, "StorageDisk")},
}).refine(row => row.freeBytes <= row.totalBytes && row.low === (row.freeBytes < ${low}))
export type StorageDisk = Immutable<z.infer<typeof storageDisk>>
export const storageDiskAnswer = z.object({ ${shape(usage, "DiskAnswer")} }).extend(storageOk.shape)
export const storageItem = z.object({ ${shape(usage, "StorageItem")} })
const category = z.object({ ${shape(usage, "StorageCategory")} })
export const storageCategory = category.extend({
  id: storageOrder, itemCount: category.shape.itemCount.optional(), items: z.array(z.unknown()).optional(),
})
const report = z.object({ ${shape(usage, "StorageReport")} })
// Preserve historical partial reads. The client decodes each category and each item independently.
export const storageSummary = report.partial({ checkedAtMs: true, profilePath: true, partial: true }).extend({
  ...storageOk.shape, categories: z.array(z.unknown()), disk: z.unknown().optional(),
})

export type StorageCategory = Immutable<Omit<z.infer<typeof category>, "id"> & { id: z.infer<typeof storageOrder> }>
export type StorageReport = Immutable<Omit<z.infer<typeof report>, "ok" | "categories"> & { categories: StorageCategory[] }>

export const diskRead = ${JSON.stringify({ path, method, status })} as const
const diskRevision = z.string().regex(/^[a-f0-9]{${revisionLength}}$/u)
export const diskRowId = z.enum(${JSON.stringify(rowIds)})
const diskRow = z.object({ ${shape(measurement, "DiskRow", diskFields)} }).extend({ id: diskRowId })
export const diskReport = z.object({ ${shape(measurement, "DiskReport", diskFields)} }).extend(storageOk.shape)
export type DiskRow = Immutable<z.infer<typeof diskRow>>
export type DiskReport = Immutable<Pick<z.infer<typeof diskReport>, "rows">>

export const diskPost = ${JSON.stringify(post)} as const
export const diskRequest = z.object({ ${shape(space, "DiskRequest", diskFields)} }).extend({ row: diskRowId })
export const diskCleared = z.object({ ${shape(space + "\n" + measurement, "DiskCleared", diskFields)} })
  .extend({ ...storageOk.shape, row: diskRowId })
export type DiskCleared = Immutable<Pick<z.infer<typeof diskCleared>, "row" | "freedBytes">>
export const diskRefusal = ${renderRefused(read)}

export type StorageFailure = { readonly kind: "unavailable" | "invalid" | "refused"; readonly error?: string }
const refused = z.object({ ok: z.literal(false), error: z.string().min(1) })
export function storageFailure(status: number | null, body: unknown): StorageFailure {
  if (status === null || status === ${methodMissing}) return { kind: "unavailable" }
  const reply = refused.safeParse(body).data
  if (!reply || status < 400 || reply.error === ${JSON.stringify(hostError.error)}) return { kind: "invalid" }
  if (status === ${unavailable} && reply.error === ${JSON.stringify(reason)}) return { kind: "unavailable", error: reply.error }
  return { kind: "refused", error: reply.error }
}

const cleanupLimits = ${JSON.stringify(policy)} as const
const cleanupRow = z.object({
  ${shape(wire, "CleanupRow", { u32: "count" })},
}).extend({ id: z.enum(${JSON.stringify(Object.keys(policy))}) }).refine(row => row.bytesAfter <= row.bytesBefore && row.removedBytes <= row.bytesBefore - row.bytesAfter
  && row.removedFiles <= row.files && (row.removedFiles > 0 || !row.removedBytes))
const cleanupReport = z.object({
  ${shape(wire, "CleanupReport", { f64: "count", "Vec<CleanupRow>": "z.array(cleanupRow)" })},
}).refine(report => report.categories.length === Object.keys(cleanupLimits).length &&
  new Set(report.categories.map(row => row.id)).size === report.categories.length)
const currentCleanup = cleanupReport.refine(value => value.categories.every(row =>
  row.maxBytes === cleanupLimits[row.id].maxBytes && row.maxAgeDays === cleanupLimits[row.id].maxAgeDays))
export const cleanupRead = ${JSON.stringify(get)} as const
const cleanupErrorInfo = z.object({ ${shape(wire, "CleanupErrorCard")} })
export const cleanupReadFailure = z.object({ ${shape(wire, "CleanupUnread", { CleanupErrorCard: "cleanupErrorInfo" })} })
  .extend({ ok: z.literal(false), error: z.literal(cleanupRead.error) })
  .refine(value => value.errorInfo.code === value.error)
export const cleanupState = z.union([
  z.object({ ${shape(wire, "CleanupDisabled")} }).extend({
    ...storageOk.shape, errorInfo: z.never().optional(), enabled: z.literal(false), usage: z.never().optional(), last: z.never().nullish(),
  }),
  z.object({ ${shape(wire, "CleanupEnabled", {
    CleanupReport: "currentCleanup.refine(value => value.dryRun)",
    "Option<CleanupReport>": "cleanupReport.refine(value => !value.dryRun).nullish().catch(null).transform(value => value ?? null)",
  })} }).extend({ ...storageOk.shape, errorInfo: z.never().optional(), enabled: z.literal(true) }),
])
export const cleanupResult = z.object({ ${shape(wire, "CleanupResult", { CleanupReport: "currentCleanup.refine(value => !value.dryRun)" })} })
  .extend({ ...storageOk.shape, errorInfo: z.never().optional() })
export const cleanupRefused = ${renderRefusedObject(read)}
  .extend({ report: z.never().optional() })
export type CleanupState = Immutable<z.infer<typeof cleanupState>> | { readonly ok: false }
export type CleanupReport = Immutable<z.infer<typeof cleanupReport>>
`
}

// Blocks of the saved settings that Rust reads itself. Each reader names its keys by hand, so
// a member counts only when the reader takes it from the key spelled like it.
function settingsBlocks(read) {
  const rust = file => stripRustComments(read("desktop/" + file + ".rs").replaceAll("\r", ""))
  const camel = name => name.replace(/_([a-z])/gu, (_, letter) => letter.toUpperCase())
  const union = names => names.map(name => JSON.stringify(name)).join(" | ")
  const fields = (source, name) => {
    const body = one(source, new RegExp("struct " + name + " \\{\\n([^}]+)\\n\\}", "gu"), name)
    return body.split("\n").filter(line => line.trim()).map(line => {
      const field = /^    pub (\w+): ([\w<>]+),$/u.exec(line)
      need(field, name + " member " + line)
      return field.slice(1)
    })
  }
  const words = (source, name, expression) => {
    const variants = one(source, new RegExp("enum " + name + " \\{([^}]+)\\}", "gu"), name).match(/\w+/gu)
    const read = [...source.matchAll(expression)]
    need(variants.length === read.length && read.every(([, word, variant]) => word === variant.toLowerCase() && variants.includes(variant)), name + " words")
    return union(read.map(match => match[1]))
  }
  const block = (name, members) => "export type " + name + " = { " + members.map(([key, type]) => "readonly " + key + ": " + type).join("; ") + " }"

  const downloads = rust("src-tauri/src/window/user_browser_downloads")
  need(downloads.includes('browser.get("downloads").and_then(Value::as_str)'), "downloads key")
  const consent = words(downloads, "DownloadMode", /Some\("(\w+)"\) => DownloadMode::(\w+),/gu)

  const shell = rust("src-tauri/src/commands/authorities/app_shell")
  const frequency = words(shell, "Frequency", /Some\("(\w+)"\) => Frequency::(\w+),/gu)
  const notifications = fields(shell, "NotificationSettings").map(([name, type]) => {
    const kind = { bool: "boolean", Frequency: "frequency" }[type]
    need(kind && shell.includes("        " + name + ": " + kind + '("' + camel(name) + '", '), "notification " + name)
    return [camel(name), type === "bool" ? "boolean" : "NotificationFrequency"]
  })

  const shortcut = rust("src-tauri/src/desktop_integration/shortcut")
  const quickAsk = fields(shortcut, "QuickAskSettings").map(([name, type]) => {
    const reader = { bool: "as_bool", String: "as_str" }[type]
    need(reader && compact(shortcut).includes('block.get("' + camel(name) + '").and_then(Value::' + reader + ")"), "Quick Ask " + name)
    return [camel(name), type === "bool" ? "boolean" : "string"]
  })

  const models = rust("native/rust/codevalanche-ai-connections/src/feed/model_settings")
  const reader = one(models, /(fn declared_model\([^]*?\n\})/gu, "declared model reader")
  const declared = fields(models, "Declared").map(([name, type]) => {
    const optional = type === "Option<String>"
    need((optional || type === "String") && reader.includes('map.get("' + camel(name) + '")' + (optional ? " {\n        None => None," : "?")), "declared model " + name)
    return [camel(name) + (optional ? "?" : ""), "string"]
  })
  need(reader.includes("only(m, &" + JSON.stringify(declared.map(([key]) => key.replace("?", ""))).replaceAll(",", ", ") + ")"), "declared model keys")

  const serde = (source, name, types) => readSerdeStructFields(source.replaceAll("    #[serde(default)]\n", ""), name, {
    context: "settings", renderType: type => { need(types[type], name + " type " + type); return types[type] },
  })
  const archive = serde(rust("native/rust/codevalanche-conversations/src/archive/mod"), "ArchiveSettings", { bool: "boolean", u32: "number" })
  // Three writers report a provider's status. The settings owner reads the same row back.
  const evidence = rust("native/rust/codevalanche-ai-connections/src/models/evidence")
  const reports = [...evidence.matchAll(/^fn (?:runnable_runtime|needs_auth)\(|^pub fn unavailable_runtime\(/gmu)].map(match => {
    const writer = evidence.slice(match.index, evidence.indexOf("\n}", match.index))
    const row = one(writer, /json!\(\{(.+)\}\)$/gmu, "provider report")
    const parts = [...row.matchAll(/"(\w+)":(\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}|"[^"]*"|\w+)(?:,|$)/gu)]
    need(parts.map(part => part[0]).join("") === row, "provider report members")
    return new Map(parts.map(([, key, value]) => {
      if (key === "connection") return [key, "unknown"]
      if (value.startsWith("{")) {
        const flags = [...value.matchAll(/"(\w+)":(\w+)/gu)]
        need(flags.every(([, , flag]) => ["true", "false"].includes(flag) || writer.includes("    " + flag + ": bool,")), key)
        return [key, "{ " + flags.map(([, flag]) => "readonly " + flag + ": boolean").join("; ") + " }"]
      }
      if (value.startsWith('"')) return [key, value]
      if (value === "null" || new RegExp("\\b" + value + ": Option<&str>", "u").test(writer)) return [key, "string | null"]
      need(new RegExp("\\b" + value + ": &str", "u").test(writer), "provider report " + key)
      return [key, "string"]
    }))
  })
  need(reports.length === 3, "provider reports")
  const provider = [...new Set(reports.flatMap(row => [...row.keys()]))].map(key => {
    const types = [...new Set(reports.flatMap(row => row.get(key) ?? []))].sort()
    need(types.length === 1 || key === "status", "provider report " + key)
    return [key + (reports.every(row => row.has(key)) ? "" : "?"), types.join(" | ")]
  })
  const known = serde(rust("domains/settings/src/readiness"), "RuntimeProviderStatus", {
    String: "string", "Option<String>": "string | null", "Option<SerdeValue>": "object",
  })
  for (const [key] of known) need(provider.some(([name]) => name === key), "provider report " + key)
  return [
    "// The saved settings that Rust reads, and the provider status it reports beside them.",
    "export type BrowserDownloadConsent = " + consent,
    "export type NotificationFrequency = " + frequency,
    block("NotificationBlock", notifications), block("QuickAskBlock", quickAsk),
    block("DeclaredModel", declared), block("ArchiveBlock", archive), block("RuntimeProviderReport", provider),
  ].join("\n")
}

export function renderSettingsReads(read) {
  return ["// Generated by scripts/contracts/generate-settings-reads.mjs. Do not edit.",
    'import { z } from "zod"', 'import type { VoiceReplies } from "../native-voice.ts"', "", ...voiceView(read), "", settingsBlocks(read), "", storageView(read)].join("\n")
}

export const pluginOutput = "lib/generated/contracts/workspace-routes/plugin-reads.ts"

// Project only the public registry view. Never project the underlying launch configuration.
// The snapshot writer owns the member names, shape, cardinality and optionality.
// Keep the two lists independent: the screen rejects duplicates before parsing each row.
const pluginWire = "lib/generated/contracts/workspace-routes/plugin-reads.json"

function renderCatalogRows(wire, entry, catalog) {
  const aliases = { Entry: "PluginRow", Catalog: "PluginCatalogRow", Launch: "PluginLaunch",
    Page: "PluginRegistry", Failure: "PluginRefusal", ToolList: "ConnectorToolList" }
  const scalar = { Text: "z.string()", Flag: "z.boolean()", Count: "z.number().int().nonnegative()" }
  const constraints = {
    "Http.type": 'z.literal("http")', "Stdio.type": 'z.literal("stdio")',
    "Entry.id": "id", "Entry.name": "id", "Entry.kind": "PluginKind", "Entry.origin": "PluginOrigin",
    "Entry.catalogId": "id", "Entry.harnesses": "z.array(PluginHarness)", "Entry.startupProblem": "issue",
    "Signal.issue": "issue", "Entry.launchProblems": "z.record(z.string(), issue)",
    "Entry.launchSignals": "z.record(z.string(), Signal.nullable())",
    "Catalog.id": "id", "Catalog.kind": "PluginKind", "Catalog.availability": "PluginAvailability",
    "Catalog.matchedEntryIds": "z.array(id)",
    "Catalog.installKind": 'z.enum(["mcp-http", "claude-plugin", "codex-plugin", "builtin", "coming-soon"])',
    "Offer.state": 'z.enum(["available", "hidden", "token"])',
    "Launch.harness": "PluginHarness", "Launch.enabledEntryIds": "z.array(id)", "Launch.harnessManagedEntryIds": "z.array(id)",
    "Plans.codex": 'PluginLaunch.refine(p => !p.harness || p.harness === "codex")',
    "Plans.claudeCode": 'PluginLaunch.refine(p => !p.harness || p.harness === "claude-code")',
    "Status.connectorId": "id", "Status.entryId": "id", "Status.state": 'z.enum(["connected", "needs_sign_in"])',
    "Statuses.pendingConnectorIds": "z.array(id)",
    "Page.entryId": "id", "Page.codexAvailable": "z.array(id)", "Page.ok": "z.literal(true)", "Page.workspaceId": "id", "ToolList.ok": "z.literal(true)", "Failure.ok": "z.literal(false)",
  }
  const lines = ["export const pluginStatus = " + wire.status, ""]
  for (const name of ["Http","Stdio","Signal","Entry","Offer","Catalog","Launch","Plans","Imports","Registry",
    "Status","Statuses","Skipped","Stats","Undo","Page","Failure","ToolList"]) {
    const fields = wire.rows[name]
    if (!fields) continue
    if (name === "Entry") lines.push("const Transport = z.union([Http, Stdio])")
    lines.push((aliases[name] ? "export " : "") + "const " + (aliases[name] ?? name) + " = z.object({")
    for (const [key, [raw, mode]] of Object.entries(fields)) {
      const tag = raw.replaceAll(" ", "")
      const kind = tag.replace(/[\[\]{}]/gu, "")
      const path = name + "." + key
      if (name === "Catalog" && key !== "connect" || name === "Entry" &&
          !["effectiveEnabled","workspaceOverride","localScope","localCheck","projectInScope","startupProblem","launchProblems","launchSignals"].includes(key)) {
        need((name === "Catalog" ? catalog : entry).includes('"' + key + '":'), "missing plugin field " + key)
      }
      let type = scalar[kind] ?? aliases[kind] ?? kind
      if (tag.startsWith("[")) type = ["Entry", "Catalog"].includes(kind) ? "z.array(z.unknown())" : "z.array(" + type + ")"
      if (tag.startsWith("{")) type = "z.record(z.string(), " + type + ")"
      lines.push("  " + key + ": " + (constraints[path] ?? type) + (mode ? "." + mode + "()" : "") + ",")
    }
    if (name === "Page") {
      lines.push("  error: z.never().optional(), code: z.never().optional(), errorCode: z.never().optional(),")
    }
    if (name === "ToolList") lines.push("  error: z.never().optional(), code: z.never().optional(),")
    if (name === "Failure") lines.push("  registry: z.never().optional(), catalog: z.never().optional(),")
    lines.push(name === "Entry"
      ? '}).refine(row => (row.kind === "mcp") === (row.mcp !== null) && row.effectiveEnabled === (row.workspaceOverride ?? row.enabled))'
      : "})")
  }
  return lines
}

export function renderPluginReads(read, wire = JSON.parse(read(pluginWire))) {
  const native = file => compact(stripRustComments(read("desktop/native/rust/codevalanche-ai-connections/src/services/" + file + ".rs")))
  const registry = native("registry"), catalog = native("catalog"), launch = native("launch")
  const kinds = one(registry, /!(\["[\w-]+"(?:,"[\w-]+")+\])\.contains\(&kind\)/g, "plugin kinds")
  const origins = one(registry, /!(\["[\w-]+"(?:,"[\w-]+")+\])\.contains\(&origin\)/g, "plugin origins")
  const harnesses = one(registry, /(\["[\w-]+"(?:,"[\w-]+")+\])\.contains\(&text\(v\)\)/g, "plugin harnesses")
  const availability = [...one(catalog, /letavailability=([^;]+);/g, "catalog availability").matchAll(/\{"([a-z_]+)"\}/g)].map(m => m[1])
  const publicView = registry.split("fnsnapshot(")[1]
  const row = one(registry, /letmutrow=json!\(\{([^{}]+)\}\);/g, "plugin entry")
  const nameLimit = one(registry, /letname=short\(name\.trim\(\),(\d+)\);/g, "plugin name limit")
  need(row.includes('"name":short(text(&raw["name"]).trim(),' + nameLimit + ')') &&
    native("mod").includes("used+=ch.len_utf16();used<=max"), "plugin name units")
  const listing = one(catalog, /json!\(\{("id":cat\["id"\].+?)\}\)\}\)\.collect/g, "catalog row")
  need(publicView?.includes('"workspaceId":ws,"registry":{"claudeMcpAuthority":doc["claudeMcpAuthority"],"imports":doc["imports"],"entries":entries}') &&
    publicView.includes('"catalog":catalog::snapshot(doc)') && publicView.includes('"launch":{"claudeCode":claude,"codex":codex}') &&
    publicView.includes('e["effectiveEnabled"]=json!(enabled(doc,e,ws))') && publicView.includes('e["workspaceOverride"]=ws') &&
    publicView.includes('"items":statuses["connectors"]') && launch.includes('"harness":h,"enabledEntryIds":plan["enabledEntryIds"]') &&
    registry.includes('public_catalog::page(self.snapshot(c,&doc,ws))') && availability.length === 5, "plugin snapshot")
  const acts = ["set_enabled","remove","add_mcp","install_catalog","import","undo_import","check_codex_plugins"]
  for (const action of acts) need(registry.includes('"' + action + '"=>') || registry.includes('action=="' + action + '"'), "plugin operation " + action)
  need(registry.includes('detail["entryId"]=row["id"].clone()') && registry.includes('detail["imported"]=v') &&
    registry.includes('detail["undoneImport"]=json!({"removed":ids.len()})') && registry.includes('result["codexAvailable"]=ids.into()') &&
    native("import").includes('json!({"added":added,"updated":updated,"sources":imported.sources})'), "plugin receipts")
  return [
    "// Generated by scripts/contracts/generate-settings-reads.mjs. Do not edit.",
    'import { z } from "zod"', "",
    "export const pluginNameUnits = " + nameLimit,
    "export const PluginOperation = z.enum(" + JSON.stringify(acts) + ")",
    "export const PluginKind = z.enum(" + kinds + ")",
    "export const PluginHarness = z.enum(" + harnesses + ")",
    "const PluginOrigin = z.enum(" + origins + ")",
    "const PluginAvailability = z.enum(" + JSON.stringify(availability) + ")",
    "// An id carries the server name exactly as the person wrote it in the other program's file.",
    'const id = z.string().refine(value => !!value.trim())',
    'const issue = z.enum(["failed", "needs_sign_in"])',
    ...renderCatalogRows(wire, row, listing), "",
  ].join("\n")
}

const errorReportsOutput = "lib/generated/contracts/workspace-routes/error-report-replies.ts"
function renderErrorReportReplies(read) {
  const wire = stripRustComments(read("desktop/src-tauri/src/native_route_error_reports.rs"))
  const value = name => readRustConstant(wire, name).value
  const fields = name => readSerdeStructFields(wire, name, {
    context: "error report reply",
    renderType: type => type === "usize" ? "z.number().int().positive()" : renderType(type),
  }).map(([key, schema]) => key + ": " + schema).join(", ")
  const results = {
    accepted: value("ACCEPTED"), rejected: value("REJECTED"), throttled: value("THROTTLED"), offline: value("OFFLINE"),
    invalid: value("INVALID_REPORTS"), refused: value("REFUSED"), limited: value("RATE_LIMITED"), unavailable: value("UNAVAILABLE"),
  }
  return `// Generated by scripts/contracts/generate-settings-reads.mjs. Do not edit.
import { z } from "zod"

const codes = ${JSON.stringify(results)} as const
const accepted = z.object({ ${fields("ReportAccepted")} }).extend({
  ok: z.literal(true), error: z.never().optional(), errorInfo: z.never().optional(), code: z.never().optional(),
})
const rejected = ${renderRefusedObject(read)}.extend({ accepted: z.never().optional() })

export function readErrorReportReply(status: number, ok: boolean, body: unknown, sent: number) {
  if (ok && status === codes.accepted && accepted.safeParse(body).data?.accepted === sent) return "accepted"
  const failure = rejected.safeParse(body).data
  if (ok || !failure) return "invalid"
  if (status === codes.rejected && (failure.error === codes.invalid || failure.error === codes.refused)) return "refused"
  if (status === codes.throttled && failure.error === codes.limited) return "rate_limited"
  if (status === codes.offline && failure.error === codes.unavailable) return "unavailable"
  return "invalid"
}
`
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  if (process.argv.includes("--plugins-from-stdin")) {
    const prefix = "CV_PLUGIN_DISPLAY "
    const lines = readFileSync(0, "utf8").split(/\r?\n/u).filter(line => line.startsWith(prefix))
    need(lines.length === 1, "plugin export")
    const wire = JSON.parse(lines[0].slice(prefix.length))
    for (const [file, output] of [[pluginWire, JSON.stringify(wire, null, 2) + "\n"], [pluginOutput, renderPluginReads(read, wire)]]) {
      if (process.argv.includes("--check")) need(read(file) === output, "stale " + file)
      else writeFileSync(new URL("../../" + file, import.meta.url), output)
    }
  } else for (const [file, output] of [[settingsOutput, renderSettingsReads(read)], [pluginOutput, renderPluginReads(read)], [androidOutput, renderAndroidStatus()], [errorReportsOutput, renderErrorReportReplies(read)]]) {
    if (process.argv.includes("--check")) need(read(file) === output, "stale " + file)
    else writeFileSync(new URL("../../" + file, import.meta.url), output)
  }
}
