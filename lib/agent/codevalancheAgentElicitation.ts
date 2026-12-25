import { operationContracts } from "../generated/contracts/agent-actions/index.ts"
import type {
  CodevalancheAgentElicitation,
  CodevalancheAgentElicitationField,
} from "./codevalancheAgentPlatformKernel.ts"

/**
 * n10 V5: a Codex MCP server's own form or link, as the owner answers it (C-6 contract v2).
 * The runtime already bounds and flattens it; this reader is the card's own guard, so a
 * shape the card cannot draw honestly is `unsupported` (Decline and Cancel only), never a
 * half-drawn form, and a link that is not plain http(s) is never offered to open.
 */

const { limits, values: rules } = operationContracts["runs.question"].policy
const items = (limit: { readonly value: number; readonly unit: "items" }) => limit.value
const units = (limit: { readonly value: number; readonly unit: "utf16" }) => limit.value
const inputLimit: { readonly value: number; readonly unit: "unicodeScalars" } = limits.elicitationInput
const utf8 = new TextEncoder()
function byteText(value: unknown, limit: { readonly value: number; readonly unit: "bytes" }) {
  return typeof value === "string" && value.length && value.length <= limit.value
    && utf8.encode(value).byteLength <= limit.value ? value : undefined
}
const TYPES = new Set(["string", "number", "integer", "boolean", "enum"])
const FORMATS = new Set<string>(rules.elicitationFormats)

const text = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined

/** The link to open, only as a plain http(s) URL (no spaces, no credentials in it). */
function readCodevalancheAgentElicitationUrl(value: unknown): string | null {
  if (typeof value !== "string" || !byteText(value, limits.elicitationUrl) || /\s/u.test(value)) return null
  try {
    const url = new URL(value)
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && url.hostname ? url.href : null
  } catch {
    return null
  }
}

/** The host the owner is sent to, shown next to the server's name. */
export function codevalancheAgentElicitationUrlHost(url: string): string {
  try { return new URL(url).hostname } catch { return "" }
}

function readField(value: unknown): CodevalancheAgentElicitationField | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Record<string, unknown>
  const name = byteText(raw.name, limits.elicitationFieldName)
  if (!name || typeof raw.type !== "string" || !TYPES.has(raw.type)) return null
  const type = raw.type as CodevalancheAgentElicitationField["type"]
  const field: CodevalancheAgentElicitationField = { name, type, required: raw.required === true }
  const title = text(raw.title, units(limits.elicitationTitle)), description = text(raw.description, units(limits.elicitationDescription))
  if (title) field.title = title
  if (description) field.description = description
  if (type === "enum") {
    if (!Array.isArray(raw.options) || raw.options.length === 0 || raw.options.length > items(limits.elicitationOptions)) return null
    const options = raw.options.map(option => {
      const entry = option as Record<string, unknown> | null
      const optionValue = byteText(entry?.value, limits.elicitationOptionValue)
      return optionValue ? { value: optionValue, label: text(entry?.label, units(limits.elicitationTitle)) ?? optionValue } : null
    })
    if (options.some(option => !option)) return null
    field.options = options as { value: string; label: string }[]
  }
  for (const key of ["minLength", "maxLength", "minimum", "maximum"] as const) {
    const bound = finite(raw[key])
    if (bound !== undefined) field[key] = bound
  }
  if (typeof raw.format === "string" && FORMATS.has(raw.format)) field.format = raw.format as CodevalancheAgentElicitationField["format"]
  const fallback = raw.default
  if (typeof fallback === "string" || typeof fallback === "boolean" || finite(fallback) !== undefined) field.default = fallback as string | number | boolean
  return field
}

/** The elicitation a waiting question carries, or null when it carries none (an ordinary question). */
export function readCodevalancheAgentElicitation(value: unknown): CodevalancheAgentElicitation | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Record<string, unknown>
  const requestId = byteText(raw.requestId, limits.questionId), serverName = text(raw.serverName, units(limits.elicitationServer))
  if (!requestId || !serverName) return null
  const message = typeof raw.message === "string" ? raw.message.slice(0, units(limits.elicitationMessage)) : ""
  const mode: CodevalancheAgentElicitation["mode"] = raw.mode === "url" ? "url" : "form"
  const base = { requestId, serverName, message, mode, fields: [] as CodevalancheAgentElicitationField[], url: null }
  if (raw.unsupported === true) return { ...base, unsupported: true }
  if (mode === "url") {
    const url = readCodevalancheAgentElicitationUrl(raw.url)
    return url ? { ...base, url, unsupported: false } : { ...base, unsupported: true }
  }
  if (!Array.isArray(raw.fields) || raw.fields.length > items(limits.elicitationFields)) return { ...base, unsupported: true }
  const fields = raw.fields.map(readField)
  if (fields.some(field => !field)) return { ...base, unsupported: true }
  return { ...base, fields: fields as CodevalancheAgentElicitationField[], unsupported: false }
}

export type CodevalancheAgentElicitationValues = Record<string, string | boolean | undefined>
export type CodevalancheAgentElicitationProblem = {
  field: string
  rule: "required" | "invalid" | "minLength" | "maxLength" | "minimum" | "maximum"
}

/** What the card starts with: the server's defaults, as the owner will see them in the fields. */
export function codevalancheAgentElicitationInitialValues(fields: readonly CodevalancheAgentElicitationField[]): CodevalancheAgentElicitationValues {
  const values: CodevalancheAgentElicitationValues = {}
  for (const field of fields) {
    if (field.default === undefined) continue
    if (field.type === "boolean") values[field.name] = field.default === true
    else if (field.type === "enum") { if (field.options?.some(option => option.value === field.default)) values[field.name] = String(field.default) }
    else values[field.name] = String(field.default)
  }
  return values
}

const EMAIL = new RegExp(rules.elicitationEmailPattern[0], "u")
const DATE = new RegExp(rules.elicitationDatePattern[0], "u")
const DATE_TIME = new RegExp(rules.elicitationDateTimePattern[0], "u")

function formatOk(format: CodevalancheAgentElicitationField["format"], value: string) {
  if (format === "email") return EMAIL.test(value)
  if (format === "uri") { try { return !!new URL(value).protocol } catch { return false } }
  if (format === "date" || format === "date-time") {
    if (!(format === "date" ? DATE : DATE_TIME).test(value)) return false
    // Date.parse alone silently rolls a short month's excess days into the next month.
    const calendar = value.slice(0, 10)
    const date = new Date(calendar + "T00:00:00Z")
    return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === calendar
  }
  return true
}

/**
 * The content Accept sends, or the first field the owner still has to fix (the same rules the
 * runtime checks, so a click that would be refused is caught on the card, under its field).
 * Empty optional fields are left out; numbers are sent as numbers, as MCP reads them.
 */
export function buildCodevalancheAgentElicitationContent(
  fields: readonly CodevalancheAgentElicitationField[],
  values: CodevalancheAgentElicitationValues,
): { ok: true; content: Record<string, string | number | boolean> } | { ok: false; problem: CodevalancheAgentElicitationProblem } {
  const content: Record<string, string | number | boolean> = {}
  for (const field of fields) {
    const value = values[field.name]
    const fail = (rule: CodevalancheAgentElicitationProblem["rule"]) => ({ ok: false as const, problem: { field: field.name, rule } })
    if (field.type === "boolean") {
      if (typeof value === "boolean") content[field.name] = value
      else if (field.required) content[field.name] = false
      continue
    }
    const written = typeof value === "string" ? value.trim() : ""
    if (!written) {
      if (field.required) return fail("required")
      continue
    }
    if (field.type === "enum") {
      if (!field.options?.some(option => option.value === written)) return fail("invalid")
      content[field.name] = written
      continue
    }
    if (field.type === "number" || field.type === "integer") {
      const number = Number(written)
      if (!Number.isFinite(number) || field.type === "integer" && !Number.isInteger(number)) return fail("invalid")
      if (field.minimum !== undefined && number < field.minimum) return fail("minimum")
      if (field.maximum !== undefined && number > field.maximum) return fail("maximum")
      content[field.name] = number
      continue
    }
    const length = [...written].length
    if (field.minLength !== undefined && length < field.minLength) return fail("minLength")
    if (field.maxLength !== undefined && length > field.maxLength) return fail("maxLength")
    if (length > inputLimit.value) return fail("invalid")
    if (!formatOk(field.format, written)) return fail("invalid")
    content[field.name] = written
  }
  return { ok: true, content }
}
