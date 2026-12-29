import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { readRustConstant } from "./wire-constant-readers.mjs"
import { jsonMembers, oneOf, rustRows } from "./rust-ts-rows.mjs"

export const output = "lib/generated/contracts/workspace-routes/local-ai-status-display.ts"
const jobActions = ["pull", "update"]
const jobStatuses = ["queued", "running", "paused", "succeeded", "failed", "canceled"]
const olderJobOmits = ["resumable", "speedBytesPerSec", "etaSeconds"]

/** The same rows as types. An older engine leaves some members out, so those stay optional. */
function renderLocalAiRows(read) {
  const owner = "desktop/native/rust/codevalanche-ai-connections/src/local_ai/"
  const display = rustRows(read(owner + "status_display.rs"), "local status rows")
  // The job's words are String in Rust. Each one has to stand in the code that writes it.
  const writers = read(owner + "jobs.rs") + read(owner + "engine.rs")
  for (const word of [...jobActions, ...jobStatuses]) display.need(writers.includes(JSON.stringify(word)), "no job writes " + word)

  const control = "desktop/native/rust/engine-host/codevalanche-engine-control/src/"
  const orphans = rustRows(read(control + "orphans.rs"), "orphaned model folders")
  const orphan = orphans.fields("OrphanedDirectory")
  const [, folder] = orphans.need(/fn to_json\(&self\) -> Value \{\n\s*json!\(\{\n([\s\S]*?)\n\s*\}\)\n/u.exec(orphans.rust), "writer")
  const orphanRows = jsonMembers(folder, orphans.need).map(({ key, value }) => {
    const field = orphan.find(item => "self." + item.field === value)
    return { key, type: orphans.need(field, "folder member " + key).type, optional: false }
  })

  const runtime = rustRows(read(control + "runtime_types.rs"), "engine telemetry")
  const measured = runtime.fields("LiveTelemetry"), load = runtime.fields("LoadObservation")
  const lifecycle = rustRows(read(control + "runtime/lifecycle.rs"), "engine telemetry")
  const [, shown] = lifecycle.need(/"telemetry": if ready \{[\s\S]*?json!\(\{\n([\s\S]*?)\n\s*\}\)\n\s*\} else \{\n\s*Value::Null/u.exec(lifecycle.rust), "writer")
  const settings = rustRows(read(control + "runtime_settings.rs"), "speed profile")
  const [, profile] = settings.need(/fn speed_profile_from_document\(document: &Value\) -> &'static str \{\n([\s\S]*?)^\}/mu.exec(settings.rust), "reader")
  const profiles = [...profile.matchAll(/=> "(\w+)",/gu)].map(match => match[1])
  const field = (rows, name) => runtime.need(rows.find(item => item.field === name), "no measurement " + name).type
  const telemetryRows = jsonMembers(shown, lifecycle.need).map(({ key, value }) => {
    const live = /^t\.(\w+)$/u.exec(value)?.[1]
    const label = /^observation\.map\(\|o\| o\.(\w+)\)$/u.exec(value)?.[1]
    const flag = /^observation\.is_some_and\(\|o\| o\.(\w+)\)$/u.exec(value)?.[1]
    if (live) return { key, type: field(measured, live) }
    if (label) return { key, type: "Option<" + field(load, label) + ">" }
    if (flag) return { key, type: field(load, flag) }
    runtime.need(value === "crate::runtime_settings::saved_speed_profile()" && profiles.length, "telemetry member " + key)
    return { key, type: "String", profile: true }
  })
  const named = telemetryRows.filter(item => item.profile).map(item => [item.key, oneOf(profiles)])
  return [
    display.row("DisplayJob", { as: "LocalAiJob", narrow: { action: oneOf(jobActions), status: oneOf(jobStatuses) }, optional: olderJobOmits }),
    display.row("DisplayAvailability", { as: "LocalAiAvailability" }),
    display.row("DisplaySpace", { as: "LocalAiSpace" }),
    orphans.row("OrphanedDirectory", { as: "LocalAiOrphanedFolder", rows: orphanRows }),
    runtime.row("LiveTelemetry", { as: "LocalAiTelemetry", rows: telemetryRows, narrow: Object.fromEntries(named), optional: telemetryRows.map(item => item.key) }),
  ].join("\n")
}

function renderLocalAiStatusDisplay(read) {
  const local = file => read("desktop/native/rust/codevalanche-ai-connections/src/local_ai/" + file + ".rs")
    .replaceAll("\r", "")
    .replaceAll('    #[serde(skip_serializing_if = "Option::is_none")]\n', "")
    .replaceAll("    #[serde(flatten)]\n    pub other: Extra,\n", "")
  const status = local("status_display")
  const common = local("browse_views")
  const fields = (source, name, extra = {}) => readSerdeStructFields(source, name, {
    context: "local status display",
    renderType(type) {
      const field = extra[type] ?? ({
        String: "z.string()", bool: "z.boolean()", u64: "bytes",
        "Option<String>": "z.string().nullable()", "Option<u64>": "bytes.nullable()",
        "Option<Number>": "z.number().nonnegative().nullable()",
        DisplaySpace: "space", "Vec<DisplayJob>": "validRows(job)", "Option<Vec<DisplayAvailability>>": "validRows(availability).optional()",
        BrowseIssue: "issue",
      })[type]
      if (!field) throw Error("Unsupported Local AI display field " + type)
      return field
    },
  }).map(([key, schema]) => key + ": " + schema).join(", ")
  return `// Generated by scripts/contracts/generate-local-ai-status-display.mjs. Do not edit.
import { z } from "zod"

${renderLocalAiRows(read)}

const bytes = z.number().int().nonnegative()
const job = z.looseObject({ ${fields(status, "DisplayJob")} })
  .partial({ ${olderJobOmits.map(key => key + ": true").join(", ")} })
  .extend({
    action: z.enum([${jobActions.map(word => JSON.stringify(word)).join(", ")}]),
    status: z.enum([${jobStatuses.map(word => JSON.stringify(word)).join(", ")}]),
  })
const space = z.looseObject({ ${fields(status, "DisplaySpace")} })
const availability = z.looseObject({ ${fields(status, "DisplayAvailability")} })
const issue = z.object({ ${fields(common, "BrowseIssue")} })
function validRows<Row>(schema: z.ZodType<Row>) {
  return z.array(z.unknown()).transform((values, ctx) => {
    const rows: Row[] = []
    for (const raw of values) {
      const row = schema.safeParse(raw)
      if (row.success) rows.push(row.data)
    }
    if (values.length && !rows.length) ctx.addIssue({ code: "custom", message: "Invalid status rows" })
    return rows
  })
}
const parts = z.looseObject({ ${fields(status, "DisplayStatus")} })
  .partial({ storeUsage: true, availabilityPending: true, jobs: true })
  .extend({ runtime: z.looseObject({ status: z.string().optional() }).nullish() })
const refused = parts.extend({ ${fields(common, "BrowseFailure", { "Option<String>": "z.string().optional()" })} })
  .extend({ ok: z.literal(false) }).refine(view => view.error === view.errorInfo.code)
const display = parts.extend({
    ok: z.literal(true), error: z.null().optional(), errorInfo: z.never().optional(),
    code: z.never().optional(), errorCode: z.never().optional(),
  })
  .refine(view => view.jobs !== undefined || !!view.runtime || !!view.status || !!view.storeUsage)

export function readLocalStatusDisplay(httpOk: boolean, status: number | null, value: unknown) {
  if (!httpOk) {
    if (status === null || status === 405) return { ok: false, kind: "unavailable" } as const
    const failure = refused.safeParse(value).data
    if (failure && status >= 400) return { ...failure, kind: "refused" } as const
  }
  if (httpOk && status === ${readRustConstant(status, "READ_OK").value}) {
    const payload = display.safeParse(value).data
    if (payload) return payload
  }
  return { ok: false, kind: "invalid" } as const
}
`
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8")
  const result = renderLocalAiStatusDisplay(read)
  if (process.argv.includes("--check")) {
    if (read(output).replaceAll("\r", "") !== result) throw Error("Stale " + output)
  } else writeFileSync(new URL("../../" + output, import.meta.url), result)
}
