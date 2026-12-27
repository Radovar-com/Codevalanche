import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"

function need(value, detail) {
  if (!value) throw new Error("Desktop safe reset: " + detail)
  return value
}
const compact = input => input.replace(/\s+/gu, " ")
const constant = (source, name) => readRustConstant(source, name).value

// Keep the Serde subset local. Private fields must be skipped, and Option
// means omitted (never null) only where the producer explicitly says so.
function resetFields(source) {
  const shape = source.replace(/^[ \t]*\n/gm, "")
    .replace(/^    #\[serde\(skip\)\]\n    (?:at_next_start: bool|protection: ResetProtection),\n/gm, "")
    .replace(/^    #\[serde\((?:default, )?skip_serializing_if = "Option::is_none"\)\]\n    pub (\w+): Option<(\w+)>,/gm, "    pub $1: Omitted<$2>,")
  const fields = {}, declarations = []
  const names = { ResetTarget: "ResetTarget", ResetPathReport: "ResetEntry", ResetPlan: "DesktopResetPlan",
    ResetReport: "DesktopResetReport", TargetFileCount: "DesktopResetFileCount" }
  const wire = { PathBuf: "string", String: "string", TargetCategory: "DesktopResetCategory", u8: "1",
    u64: "number", bool: "boolean", "Vec<ResetTarget>": "readonly ResetTarget[]", "Vec<ResetPathReport>": "readonly ResetEntry[]",
    "Omitted<String>": "string", "Omitted<TargetFileCount>": names.TargetFileCount, "Omitted<TargetCategory>": "DesktopResetCategory" }
  for (const [name, types] of Object.entries({
    TargetFileCount: { files: "u64", moreThanCap: "bool" },
    ResetTarget: { path: "PathBuf", category: "TargetCategory", kind: "String", fingerprint: "String",
      workspaceId: "Omitted<String>", fileCount: "Omitted<TargetFileCount>" },
    ResetPathReport: { path: "PathBuf", category: "Omitted<TargetCategory>", reason: "String" },
    ResetPlan: { schemaVersion: "u8", planId: "String", targets: "Vec<ResetTarget>",
      preserved: "Vec<ResetPathReport>", refused: "Vec<ResetPathReport>" },
    ResetReport: { schemaVersion: "u8", planId: "String", completed: "bool", removed: "Vec<ResetPathReport>",
      preserved: "Vec<ResetPathReport>", refused: "Vec<ResetPathReport>" },
  })) {
    const rows = readSerdeStructFields(shape, name, { context: "safe reset", renderType: type => type })
    need(rows.length === Object.keys(types).length && rows.every(([key, type]) => types[key] === type), name)
    fields[name] = rows.map(([key]) => key)
    declarations.push((names[name].startsWith("Desktop") ? "export " : "") + "type " + names[name] + " = {")
    for (const [key, type] of rows) {
      const field = key + (type.startsWith("Omitted<") ? "?" : "")
      const value = key === "kind" ? '"file" | "directory"' : need(wire[type], type)
      declarations.push("  readonly " + field + ": " + value)
    }
    declarations.push("}")
  }
  return { fields, declarations }
}

function envelopeKeys(source, name, field) {
  const keys = readSerdeStructFields(source.replace(/pub struct (\w+)<\w+>/g, "pub struct $1"), name, { context: "safe reset", renderType: type => type })
  need(keys.map(([key]) => key).join() === "ok," + field, name)
}

export function desktopSafeResetContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs").split("#[cfg(test)]")[0])
  const native = file => stripRustComments(read("desktop/native/rust/codevalanche-safe-reset/src/" + file + ".rs"))
  const host = rust("host_bridge"), command = compact(rust("commands/security_state"))
  const adapter = rust("commands/authorities/safe_reset"), authority = compact(adapter)
  const answer = native("answer")
  const source = native("lib"), producer = compact(source), removal = compact(native("confirmed_removal"))
  need(compact(rust("commands/authorities/security_state")).includes(
    '"safeReset.preview" | "safeReset.apply" => self.config.safe_reset.invoke(path, request)'), "dispatch")
  const signatures = new Map()
  for (const [action, field, envelope] of [["preview", "plan", "PreviewEnvelope<Value>"], ["apply", "report", "AppliedEnvelope<Value>"]]) {
    const id = "safe_reset_" + action
    const keys = action === "preview" ? ["selectedProjectPaths"] : ["selectedProjectPaths", "confirmedPlanId"]
    const args = keys.join(", ")
    const method = '"safeReset.' + action + '"'
    const body = command.split(method + " => { ")[1]
    need(host.includes(id + " => (" + method + ", HostGroup::SecurityState)") &&
      compact(bridge).includes(action + ": (" + args + ") => call('" + id + "', { " + args + " })") &&
      body?.replaceAll("( ", "(").replaceAll(", )", ")").startsWith("let object = exact_object(request, &[" +
        keys.map(key => JSON.stringify(key)).join(", ") + "], &[], REQUEST_INVALID)?; validate_selected_paths(object)") &&
      authority.includes(method + ' => "' + action + '"') &&
      authority.includes('"' + action + '" => match serde_json::from_value::<' + envelope + ">(envelope) { Ok(answer) if answer.ok && is_reset_" +
        field + "(&answer." + field + ") => json!(answer),"), id)
    envelopeKeys(answer, envelope.replace("<Value>", ""), field)
    signatures.set(id, {
      request: "{ " + keys.map(key => key + ": " + (key === "selectedProjectPaths" ? "readonly string[]" : "string")).join("; ") + " }",
      result: action === "preview" ? "DesktopResetPreviewAnswer" : "DesktopResetApplyAnswer",
    })
  }
  need(command.includes('array_field( object, "selectedProjectPaths", MAX_SELECTED_PATHS, REQUEST_INVALID, )?;') &&
    command.includes("let Some(text) = entry.as_str() else") && command.includes("if !is_canonical_absolute_path(text)") &&
    authority.includes('let selected_project_paths = request .get("selectedProjectPaths") .and_then(Value::as_array) .and_then(|entries| normalize_path_list(entries))') &&
    authority.includes('let plan_id = request .get("confirmedPlanId") .and_then(Value::as_str) .filter(|candidate| is_plan_id(candidate))') &&
    authority.includes('envelope.insert("confirmedPlanId".into(), json!(plan_id))') &&
    authority.includes("if values.len() > MAX_PATH_LIST") &&
    constant(adapter, "MAX_PATH_LIST") === constant(rust("commands/security_state"), "MAX_SELECTED_PATHS"), "request")
  const planId = /fn is_plan_id\(value: &str\) -> bool \{ value\.len\(\) == (\d+) && value \.bytes\(\) \.all\(\|byte\| byte\.is_ascii_hexdigit\(\) && !byte\.is_ascii_uppercase\(\)\) \}/
  const length = need(planId.exec(command), "plan id")[1]
  need(length === "64" && planId.exec(authority)?.[1] === length && command.includes('match object.get("confirmedPlanId").and_then(Value::as_str) { Some(plan_id) if is_plan_id(plan_id)') &&
    command.includes('let confirmed = request .get("confirmedPlanId") .and_then(Value::as_str) .unwrap_or_default(); if report.get("planId").and_then(Value::as_str) != Some(confirmed) { return Err(Refusal(RESULT_INVALID));') &&
    authority.includes('json!({ "ok": false, "error": code })') &&
    producer.includes('confirmed_plan_id != plan.plan_id') && producer.includes('"plan_confirmation_mismatch"'), "confirmation")
  envelopeKeys(answer, "RefusedEnvelope", "code")
  need(authority.includes("if let Ok(RefusedEnvelope { ok: false, code }) = serde_json::from_value(envelope.clone()) { return Err(code); }") &&
    compact(native("main")).includes("RefusedEnvelope { ok: false, code:"), "refusal")
  // The next step after an apply reads the report the window gets.
  need(authority.includes('(self.config.on_applied)(&answer["report"])') && rust("commands/authorities/safe_reset/hooks").includes('&answer["report"]'), "report hooks")
  const { fields, declarations } = resetFields(source)
  const variants = need(/#\[derive\([^)]+Serialize\)\] #\[serde\(rename_all = "snake_case"\)\] pub enum TargetCategory \{ ((?:\w+, )+)\}/.exec(producer), "category")[1]
  const categories = variants.trim().slice(0, -1).split(", ").map(name => name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase())
  need(categories.join(",") === "settings,connections,cache,conversation_state,project_metadata,selected_project" && producer.includes('kind: if metadata.is_dir() { "directory" } else { "file" } .to_string()') &&
    producer.includes("Ok(ResetPlan { protection, schema_version: 1, plan_id,") &&
    producer.includes("ResetReport { schema_version: 1, plan_id: plan.plan_id.clone(), completed: true, removed: Vec::new(), preserved: plan.preserved.clone(), refused: plan.refused.clone(),") &&
    removal.includes('Some(target.category), REMOVED,') && removal.includes("Some(target.category), REMOVED_AT_NEXT_START,") &&
    removal.includes("report.completed = false; report.refused.push("), "producer")
  need(producer.includes('let file_count = if metadata.is_dir() && deleted_now {') &&
    producer.includes('at_next_start: !deleted_now,') &&
    producer.includes('filter(|target| target.kind == "directory" && !target.at_next_start)') &&
    producer.includes("report.completed = false; report.refused.push(held); return Ok(report);") &&
    removal.includes("Err(_) if past_return =>") && removal.includes("break;"), "report invariants")
  const cap = constant(source, "TARGET_FILE_COUNT_CAP")
  const maxBytes = constant(adapter, "MAX_STDOUT_BYTES")
  const delayed = constant(source, "REMOVED_AT_NEXT_START")
  const reasons = Object.fromEntries(["PROJECT_ROOT_PRESERVED", "PROJECT_NOT_SELECTED", "PROTECTED_COMMSUITE_PATH", "WINDOW_STORAGE_PRESERVED"]
    .map(name => [name, constant(answer, name)]))
  const protection = [...new Set((source + native("protection")).match(/"reset_protection_\w+"/g))].map(code => JSON.parse(code)).sort()
  need(protection.length, "protection refusals")
  need(delayed === "removed_at_next_start" && Number.isSafeInteger(cap) && Number.isSafeInteger(maxBytes), "limits")
  return { signatures, lines: `
const resetCategories = ${JSON.stringify(categories)} as const
export type DesktopResetCategory = typeof resetCategories[number]
${declarations.join("\n")}
/** The reasons Settings puts into words; any other is shown as "left as it was". */
export const desktopResetReasons = ${JSON.stringify(reasons)} as const
/** Refusals that say which check of the project protection stopped the reset. */
export const desktopResetProtectionErrors: ReadonlySet<unknown> = new Set(${JSON.stringify(protection)})
type ResetFailure = { readonly ok: false; readonly error: string }
export type DesktopResetPreviewAnswer = ResetFailure | { readonly ok: true; readonly plan: DesktopResetPlan }
export type DesktopResetApplyAnswer = ResetFailure | { readonly ok: true; readonly report: DesktopResetReport }
type PreviewRequest = DesktopHostArgs<"safe_reset_preview">["request"]
type ApplyRequest = DesktopHostArgs<"safe_reset_apply">["request"]
export interface DesktopResetBridge {
  preview(paths: PreviewRequest["selectedProjectPaths"]): Promise<unknown>
  apply(paths: ApplyRequest["selectedProjectPaths"], confirmedPlanId: ApplyRequest["confirmedPlanId"]): Promise<unknown>
}

export function isDesktopResetPlanId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{${length}}$/.test(value)
}
function resetText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\\0")
}
function resetCategory(value: unknown): value is DesktopResetCategory {
  return resetCategories.some(category => category === value)
}
function resetRecord(value: unknown, keys: string[], optional: string[]) {
  try {
    return readExactSerializableRecordOrNull(value, keys.filter(key => !optional.includes(key) || Object.hasOwn(Object(value), key)))
  } catch { return null }
}
function resetEntry(value: unknown): ResetEntry | null {
  const row = resetRecord(value, ${JSON.stringify(fields.ResetPathReport)}, ["category"])
  if (!row || !resetText(row.path) || !resetText(row.reason)) return null
  const entry = { path: row.path, reason: row.reason }
  if (!Object.hasOwn(row, "category")) return entry
  return resetCategory(row.category) ? { ...entry, category: row.category } : null
}
function resetTarget(value: unknown): ResetTarget | null {
  const row = resetRecord(value, ${JSON.stringify(fields.ResetTarget)}, ["workspaceId", "fileCount"])
  if (!row || !resetText(row.path) || !resetText(row.fingerprint) || !resetCategory(row.category) ||
      row.category === "selected_project" || (row.kind !== "file" && row.kind !== "directory")) return null
  if (Object.hasOwn(row, "workspaceId") && !resetText(row.workspaceId)) return null
  const target: ResetTarget = { path: row.path, category: row.category, kind: row.kind, fingerprint: row.fingerprint,
    ...(typeof row.workspaceId === "string" ? { workspaceId: row.workspaceId } : {}) }
  if (!Object.hasOwn(row, "fileCount")) return target
  const count = readExactSerializableRecordOrNull(row.fileCount, ${JSON.stringify(fields.TargetFileCount)})
  if (row.kind !== "directory" || !count || typeof count.files !== "number" || !Number.isSafeInteger(count.files) ||
      count.files < 0 || count.files > ${cap} || typeof count.moreThanCap !== "boolean" ||
      (count.moreThanCap && count.files !== ${cap})) return null
  return { ...target, fileCount: { files: count.files, moreThanCap: count.moreThanCap } }
}
function resetRows<T>(value: unknown, read: (entry: unknown) => T | null): readonly T[] | null {
  // A row needs at least one byte in the host's capped JSON response.
  const entries = readExactSerializableArray(value, ${maxBytes})
  if (!entries) return null
  const rows: T[] = []
  for (const entry of entries) {
    const row = read(entry)
    if (!row) return null
    rows.push(row)
  }
  return rows
}
function resetFailure(value: unknown): ResetFailure | null {
  const row = readExactSerializableRecordOrNull(value, ["ok", "error"])
  return row?.ok === false && resetText(row.error) ? { ok: false, error: row.error } : null
}
// Settings never requests deletion of a selected project.
export function readDesktopResetPreview(value: unknown): DesktopResetPreviewAnswer | null {
  const reply = readExactSerializableRecordOrNull(value, ["ok", "plan"])
  if (reply?.ok !== true) return resetFailure(value)
  const plan = readExactSerializableRecordOrNull(reply.plan, ${JSON.stringify(fields.ResetPlan)})
  if (plan?.schemaVersion !== 1 || !isDesktopResetPlanId(plan.planId)) return null
  const targets = resetRows(plan.targets, resetTarget)
  const preserved = resetRows(plan.preserved, resetEntry), refused = resetRows(plan.refused, resetEntry)
  if (targets && new Set(targets.map(row => row.path)).size !== targets.length) return null
  return targets && preserved && refused ? { ok: true, plan: { schemaVersion: 1, planId: plan.planId, targets, preserved, refused } } : null
}
export function readDesktopResetApply(value: unknown, confirmed: DesktopResetPlan): DesktopResetApplyAnswer | null {
  const reply = readExactSerializableRecordOrNull(value, ["ok", "report"])
  if (reply?.ok !== true) return resetFailure(value)
  const report = readExactSerializableRecordOrNull(reply.report, ${JSON.stringify(fields.ResetReport)})
  if (report?.schemaVersion !== 1 || !isDesktopResetPlanId(report.planId) || report.planId !== confirmed.planId ||
      typeof report.completed !== "boolean") return null
  const removed = resetRows(report.removed, resetEntry)
  const preserved = resetRows(report.preserved, resetEntry), refused = resetRows(report.refused, resetEntry)
  if (!removed || !preserved || !refused || removed.some(row => !row.category || row.category === "selected_project" ||
      (row.reason !== ${JSON.stringify(constant(answer, "REMOVED"))} && row.reason !== ${JSON.stringify(delayed)}))) return null
  // The host clones both sorted lists. An additional refusal means a partial result.
  const same = (rows: readonly ResetEntry[], prior: readonly ResetEntry[]) => rows.length === prior.length &&
    rows.every(({ path, category, reason }, i) => path === prior[i].path && category === prior[i].category && reason === prior[i].reason)
  if (!same(preserved, confirmed.preserved) || (report.completed && !same(refused, confirmed.refused))) return null
  const paths = new Map(removed.map(row => [row.path, row.category]))
  if (paths.size !== removed.length) return null
  if (report.completed) {
    // The plan id binds immediate directories. Files may legitimately appear or
    // disappear before apply. Older previews did not expose a directory count.
    if (confirmed.targets.some(target => target.fileCount && paths.get(target.path) !== target.category)) return null
  } else {
    // Native removal stops at the first refusal. The held-file branch appends
    // its refusal while the normal branch sorts it into the original list.
    if (!refused.length || refused.length > confirmed.refused.length + 1 ||
        removed.some(row => row.reason !== ${JSON.stringify(constant(answer, "REMOVED"))})) return null
    let index = 0
    for (const row of refused) {
      const prior = confirmed.refused[index]
      if (prior && prior.path === row.path && prior.category === row.category && prior.reason === row.reason) index++
    }
    if (index !== confirmed.refused.length) return null
  }
  return { ok: true, report: { schemaVersion: 1, planId: report.planId, completed: report.completed, removed, preserved, refused } }
}
`.trim().split("\n") }
}
