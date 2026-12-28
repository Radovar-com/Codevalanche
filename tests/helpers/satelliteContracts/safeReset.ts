/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
const PLAN_ID_PATTERN = /^[0-9a-f]{64}$/
const TARGET_CATEGORIES = new Set([
  "settings",
  "connections",
  "cache",
  "conversation_state",
  "project_metadata",
  "selected_project",
])

export function readCodevalancheDesktopSafeResetHostEnvelope(value: unknown) {
  if (!isRecord(value)) invalid()
  if (value.ok === false) {
    exactKeys(value, ["ok", "code"])
    if (typeof value.code !== "string" || !value.code.trim()) invalid()
    return value
  }
  if (value.ok !== true) invalid()
  if ("plan" in value) {
    exactKeys(value, ["ok", "plan"])
    readPlan(value.plan)
    return value
  }
  if ("report" in value) {
    exactKeys(value, ["ok", "report"])
    readReport(value.report)
    return value
  }
  invalid()
}

function readPlan(value: unknown) {
  if (!isRecord(value)) invalid()
  exactKeys(value, ["schemaVersion", "planId", "targets", "preserved", "refused"])
  if (value.schemaVersion !== 1 || !isPlanId(value.planId)) invalid()
  readTargets(value.targets)
  readPathReports(value.preserved)
  readPathReports(value.refused)
}

function readReport(value: unknown) {
  if (!isRecord(value)) invalid()
  exactKeys(value, [
    "schemaVersion",
    "planId",
    "completed",
    "removed",
    "preserved",
    "refused",
  ])
  if (
    value.schemaVersion !== 1
    || !isPlanId(value.planId)
    || typeof value.completed !== "boolean"
  ) invalid()
  readPathReports(value.removed)
  readPathReports(value.preserved)
  readPathReports(value.refused)
}

function readTargets(value: unknown) {
  if (!Array.isArray(value) || value.length > 10_000) invalid()
  for (const target of value) {
    if (!isRecord(target)) invalid()
    const allowed = ["path", "category", "kind", "fingerprint", "workspaceId"]
    if (Object.keys(target).some((key) => !allowed.includes(key))) invalid()
    if (
      typeof target.path !== "string"
      || !target.path
      || !TARGET_CATEGORIES.has(String(target.category))
      || !["file", "directory"].includes(String(target.kind))
      || typeof target.fingerprint !== "string"
      || !target.fingerprint
      || ("workspaceId" in target
        && (typeof target.workspaceId !== "string" || !target.workspaceId))
    ) invalid()
  }
}

function readPathReports(value: unknown) {
  if (!Array.isArray(value) || value.length > 20_000) invalid()
  for (const entry of value) {
    if (!isRecord(entry)) invalid()
    const allowed = ["path", "category", "reason"]
    if (Object.keys(entry).some((key) => !allowed.includes(key))) invalid()
    if (
      typeof entry.path !== "string"
      || !entry.path
      || ("category" in entry && !TARGET_CATEGORIES.has(String(entry.category)))
      || typeof entry.reason !== "string"
      || !entry.reason
    ) invalid()
  }
}

function exactKeys(record: Record<string, unknown>, expected: string[]) {
  const actual = Object.keys(record).sort()
  const wanted = [...expected].sort()
  if (
    actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])
  ) invalid()
}

function isPlanId(value: unknown): value is string {
  return typeof value === "string" && PLAN_ID_PATTERN.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function invalid(): never {
  throw new Error("invalid_codevalanche_safe_reset_envelope")
}
