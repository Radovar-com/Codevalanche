/** The offline restore tool returns one JSON object. A refused operation is
 * distinct from a malformed receipt and must never be shown as a restore. */
export type StoreRestoreReceipt =
  | { ok: true; copies: string[] }
  | { ok: true; report: { restored_from: string; replaced: string[] } }
  | { ok: false; code: string; detail: string }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function path(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0")
}

function paths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(path) && new Set(value).size === value.length
}

export function readStoreRestoreReceipt(value: unknown): StoreRestoreReceipt | null {
  if (!record(value) || !Object.hasOwn(value, "ok")) return null
  const fields = Object.keys(value).length
  if (value.ok === false && fields === 3 && typeof value.code === "string"
    && /^store\.error\.[a-z_]+$/u.test(value.code) && typeof value.detail === "string" && value.detail.length > 0) {
    return { ok: false, code: value.code, detail: value.detail }
  }
  if (value.ok !== true || fields !== 2) return null
  if (Object.hasOwn(value, "copies") && paths(value.copies)) return { ok: true, copies: value.copies }
  const report = value.report
  if (!Object.hasOwn(value, "report") || !record(report) || Object.keys(report).length !== 2
    || !path(report.restored_from) || !paths(report.replaced) || !report.replaced.length
    || report.replaced.includes(report.restored_from)) return null
  return { ok: true, report: { restored_from: report.restored_from, replaced: report.replaced } }
}
