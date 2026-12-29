import {
  CODEVALANCHE_ERROR_REPORT_OS_PATTERN,
  codevalancheErrorReportScreenForPath,
  isCodevalancheErrorReportAiKind,
  isCodevalancheErrorReportCode,
  isCodevalancheErrorReportScreen,
  isCodevalancheErrorReportStep,
  type CodevalancheErrorReportAiKind,
  type CodevalancheErrorReportCode,
  type CodevalancheErrorReportScreen,
  type CodevalancheErrorReportStep,
} from "./codevalancheErrorReportCatalog.ts"
import { announceCodevalancheDurableRendererPreference } from "../../ui/codevalancheDurableRendererPreferenceEvents.ts"
import {
  CODEVALANCHE_ERROR_REPORT_FIELDS as REPORT_KEYS,
  CODEVALANCHE_ERROR_REPORT_MAX_BATCH as MAX_BATCH,
} from "../../generated/contracts/workspace-routes/report-fields.ts"
import { readErrorReportReply } from "../../generated/contracts/workspace-routes/error-report-replies.ts"
import { codevalancheRoutePath } from "../../generated/contracts/workspace-routes/index.ts"

/**
 * Opt-in error reports (Maintainer, 8 Nov 2026). One switch in Settings › Send
 * feedback ("Help improve the app") turns these reports on, and nothing else;
 * it is off by default and the app never asks at install or on first start.
 *
 * What leaves the computer is exactly {@link CodevalancheErrorReport}: six
 * fields from closed lists. The shell route stamps the app version and checks
 * every field again before anything goes out (`native_route_error_reports.rs`).
 *
 * - Off: nothing is recorded, queued or sent, and turning it off empties the
 *   local queue at once.
 * - The same error (code, screen, step, AI) is sent at most once per UTC day,
 *   so there is no installation id: counts are "computers that hit it today".
 * - At most {@link MAX_QUEUE} reports wait for a connection; older ones drop.
 */
export type CodevalancheErrorReport = {
  readonly os: string
  readonly code: CodevalancheErrorReportCode
  readonly screen: CodevalancheErrorReportScreen
  readonly step: CodevalancheErrorReportStep
  readonly ai: CodevalancheErrorReportAiKind
  /** The hour it happened, `YYYY-MM-DDTHH:00:00Z`. */
  readonly hour: string
}

export type CodevalancheErrorReportInput = {
  readonly code: CodevalancheErrorReportCode
  readonly screen?: CodevalancheErrorReportScreen
  readonly step?: CodevalancheErrorReportStep
  readonly ai?: CodevalancheErrorReportAiKind
}

export type ErrorReportStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">
export type ErrorReportFetch = (input: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status"> & { json(): Promise<unknown> }>

export const CODEVALANCHE_ERROR_REPORTS_CONSENT_KEY = "codevalanche.error-reports.consent"
export const CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY = "codevalanche.error-reports.queue"
export const CODEVALANCHE_ERROR_REPORTS_SENT_KEY = "codevalanche.error-reports.sent"
export const CODEVALANCHE_ERROR_REPORTS_LAST_KEY = "codevalanche.error-reports.last"
export const CODEVALANCHE_ERROR_REPORTS_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/error-reports")
export const MAX_QUEUE = 50
export { MAX_BATCH }
const HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/

type Durable = (key: string, value: string | null) => void
type Runtime = {
  storage: ErrorReportStorage | null
  fetch: ErrorReportFetch | null
  now: () => number
  os: string
  screen: CodevalancheErrorReportScreen | null
  durable: Durable
  flushing: Promise<number> | null
}

const runtime: Runtime = {
  storage: null,
  fetch: null,
  now: () => Date.now(),
  os: "windows",
  screen: null,
  // Audit UI-04: each boot's localStorage starts empty; these keys are on the
  // closed durable list (`STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS`).
  durable: announceCodevalancheDurableRendererPreference,
  flushing: null,
}

function storage(): ErrorReportStorage | null {
  if (runtime.storage) return runtime.storage
  try { return globalThis.localStorage ?? null } catch { return null }
}

function read(key: string): string | null {
  try { return storage()?.getItem(key) ?? null } catch { return null }
}
function write(key: string, value: string | null): void {
  // A full or blocked storage keeps nothing, and never the value being
  // replaced: an old "on" must not outlive the "off" that could not be saved.
  if (!keep(key, value)) {
    value = null
    keep(key, value)
  }
  try { runtime.durable(key, value) } catch { /* The durable mirror is best-effort too. */ }
}
function keep(key: string, value: string | null): boolean {
  const selected = storage()
  try {
    if (value === null) selected?.removeItem(key)
    else selected?.setItem(key, value)
    return true
  } catch { return false }
}

/** Test and boot seam: storage, transport, clock, OS label and the durable mirror. */
export function configureCodevalancheErrorReports(options: {
  readonly storage?: ErrorReportStorage | null
  readonly fetch?: ErrorReportFetch | null
  readonly now?: () => number
  readonly os?: string
  readonly durable?: Durable
}): void {
  if (options.storage !== undefined) runtime.storage = options.storage
  if (options.fetch !== undefined) runtime.fetch = options.fetch
  if (options.now) runtime.now = options.now
  if (options.os !== undefined && CODEVALANCHE_ERROR_REPORT_OS_PATTERN.test(options.os)) runtime.os = options.os
  if (options.durable) runtime.durable = options.durable
}

/** `true` only after the person turned the switch on under the current wording. */
export function readCodevalancheErrorReportsConsent(): boolean {
  return read(CODEVALANCHE_ERROR_REPORTS_CONSENT_KEY) === "true"
}

/** Whether the person ever answered the switch under the current wording. */
function hasCodevalancheErrorReportsChoice(): boolean {
  const value = read(CODEVALANCHE_ERROR_REPORTS_CONSENT_KEY)
  return value === "true" || value === "false"
}

/** The switch. Off empties the queue, the daily marks and the last report at once. */
export function setCodevalancheErrorReportsConsent(enabled: boolean): void {
  write(CODEVALANCHE_ERROR_REPORTS_CONSENT_KEY, String(enabled))
  if (!enabled) clearCodevalancheErrorReports()
}

/** "Delete reports not sent yet": the queue only; the choice stays. */
export function clearCodevalancheErrorReportQueue(): void {
  write(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY, null)
}

function clearCodevalancheErrorReports(): void {
  write(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY, null)
  write(CODEVALANCHE_ERROR_REPORTS_SENT_KEY, null)
  write(CODEVALANCHE_ERROR_REPORTS_LAST_KEY, null)
}

/**
 * Usage statistics are not part of the switch. What an older build kept about
 * them is removed at the start; it never counts as a "yes" to error reports.
 * Returns whether the storage let it: a blocked one is asked again at the next start.
 */
export function reconcileCodevalancheErrorReportsConsent(forgetAnalytics: () => void): boolean {
  let forgotten = true
  try { forgetAnalytics() } catch { forgotten = false }
  if (!hasCodevalancheErrorReportsChoice()) write(CODEVALANCHE_ERROR_REPORTS_CONSENT_KEY, "false")
  return forgotten
}

/** The view on screen, so a script error caught globally names it. */
function noteCodevalancheErrorReportScreen(screen: CodevalancheErrorReportScreen | null): void {
  runtime.screen = screen && isCodevalancheErrorReportScreen(screen) ? screen : null
}

function hourOf(ms: number): string {
  const date = new Date(Number.isFinite(ms) ? ms : 0)
  date.setUTCMinutes(0, 0, 0)
  return date.toISOString().replace(/\.\d{3}Z$/, "Z")
}

/**
 * The report for `input`, or `null` when any field is outside its list. Only
 * known values are copied; nothing else on `input` is read.
 */
export function buildCodevalancheErrorReport(input: CodevalancheErrorReportInput, now = runtime.now()): CodevalancheErrorReport | null {
  if (!input || typeof input !== "object") return null
  const code = input.code
  const screen = input.screen ?? runtime.screen ?? currentPathScreen()
  const step = input.step ?? "other"
  const ai = input.ai ?? "none"
  if (!isCodevalancheErrorReportCode(code) || !isCodevalancheErrorReportScreen(screen)
    || !isCodevalancheErrorReportStep(step) || !isCodevalancheErrorReportAiKind(ai)) return null
  const os = CODEVALANCHE_ERROR_REPORT_OS_PATTERN.test(runtime.os) ? runtime.os : "windows"
  return { os, code, screen, step, ai, hour: hourOf(now) }
}

function currentPathScreen(): CodevalancheErrorReportScreen {
  try { return codevalancheErrorReportScreenForPath(globalThis.location?.pathname) } catch { return "other" }
}

/** A stored report, re-checked field by field; anything else is dropped. */
export function sanitizeCodevalancheErrorReport(value: unknown): CodevalancheErrorReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== REPORT_KEYS.length || !REPORT_KEYS.every((key) => keys.includes(key))) return null
  const { os, code, screen, step, ai, hour } = record
  if (typeof os !== "string" || !CODEVALANCHE_ERROR_REPORT_OS_PATTERN.test(os)) return null
  if (!isCodevalancheErrorReportCode(code) || !isCodevalancheErrorReportScreen(screen)
    || !isCodevalancheErrorReportStep(step) || !isCodevalancheErrorReportAiKind(ai)) return null
  if (typeof hour !== "string" || !HOUR_PATTERN.test(hour)) return null
  return { os, code, screen, step, ai, hour }
}

function readList(key: string): unknown[] {
  try {
    const parsed = JSON.parse(read(key) ?? "[]") as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

/** Reports older than this are not worth sending (the server refuses them too). */
const MAX_REPORT_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function readCodevalancheErrorReportQueue(): CodevalancheErrorReport[] {
  const oldest = runtime.now() - MAX_REPORT_AGE_MS
  return readList(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY)
    .map(sanitizeCodevalancheErrorReport)
    .filter((report): report is CodevalancheErrorReport => report !== null && Date.parse(report.hour) >= oldest - 60 * 60 * 1000)
    .slice(-MAX_QUEUE)
}

/** The last report that reached our server ("See the last report sent"). */
export function readLastCodevalancheErrorReport(): CodevalancheErrorReport | null {
  try { return sanitizeCodevalancheErrorReport(JSON.parse(read(CODEVALANCHE_ERROR_REPORTS_LAST_KEY) ?? "null")) } catch { return null }
}

function dayOf(ms: number): string {
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString().slice(0, 10)
}

function fingerprint(report: CodevalancheErrorReport): string {
  return [report.code, report.screen, report.step, report.ai].join("|")
}

/** Marks of what was already queued today; marks from other days are dropped. */
function sentToday(now: number): Set<string> {
  const today = dayOf(now)
  const marks = new Set<string>()
  for (const entry of readList(CODEVALANCHE_ERROR_REPORTS_SENT_KEY)) {
    if (typeof entry === "string" && entry.startsWith(`${today}|`)) marks.add(entry.slice(today.length + 1))
  }
  return marks
}

/**
 * Record an error. Does nothing without consent or for a value outside the
 * lists, and at most once per UTC day for the same code, screen, step and AI.
 * Returns whether a report was queued. Sending happens in the background.
 */
export function recordCodevalancheError(input: CodevalancheErrorReportInput): boolean {
  if (!readCodevalancheErrorReportsConsent()) return false
  const now = runtime.now()
  const report = buildCodevalancheErrorReport(input, now)
  if (!report) return false
  const marks = sentToday(now)
  const key = fingerprint(report)
  if (marks.has(key)) return false
  marks.add(key)
  const today = dayOf(now)
  write(CODEVALANCHE_ERROR_REPORTS_SENT_KEY, JSON.stringify([...marks].slice(-200).map((mark) => `${today}|${mark}`)))
  const queue = [...readCodevalancheErrorReportQueue(), report].slice(-MAX_QUEUE)
  write(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY, JSON.stringify(queue))
  void flushCodevalancheErrorReports()
  return true
}

/**
 * Send what waits, at most {@link MAX_BATCH} at a time, through the shell's
 * own route (never straight to the internet: the page may not reach it).
 * Resolves with how many were accepted. A refusal keeps the queue for later;
 * consent is read again before every send.
 */
export function flushCodevalancheErrorReports(): Promise<number> {
  if (runtime.flushing) return runtime.flushing
  // Held only while it runs: with nothing to send the work ends before this line
  // does, so it may not clear the field itself (a finished pass would stay in it
  // and every later report would wait for the next start).
  const pass = sendWaitingReports().finally(() => { if (runtime.flushing === pass) runtime.flushing = null })
  runtime.flushing = pass
  return pass
}

async function sendWaitingReports(): Promise<number> {
  let accepted = 0
  for (let round = 0; round < Math.ceil(MAX_QUEUE / MAX_BATCH); round++) {
    if (!readCodevalancheErrorReportsConsent()) {
      if (read(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY) !== null) clearCodevalancheErrorReportQueue()
      break
    }
    const queue = readCodevalancheErrorReportQueue()
    if (queue.length === 0) break
    const fetcher = runtime.fetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null)
    if (!fetcher) break
    const batch = queue.slice(0, MAX_BATCH)
    let ok = false
    let refused = false
    try {
      const response = await fetcher(CODEVALANCHE_ERROR_REPORTS_ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ reports: batch }),
      })
      const outcome = readErrorReportReply(response.status, response.ok, await response.json(), batch.length)
      ok = outcome === "accepted"
      // 400: the batch can never be accepted (an old report, a list the
      // server no longer takes); it is dropped so it cannot block the rest.
      refused = outcome === "refused"
    } catch { ok = false }
    if (refused) {
      const rest = readCodevalancheErrorReportQueue().slice(batch.length)
      write(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY, rest.length ? JSON.stringify(rest) : null)
      continue
    }
    if (!ok) break
    // The person may have turned the switch off while the request ran.
    if (!readCodevalancheErrorReportsConsent()) { clearCodevalancheErrorReports(); break }
    const rest = readCodevalancheErrorReportQueue().slice(batch.length)
    write(CODEVALANCHE_ERROR_REPORTS_QUEUE_KEY, rest.length ? JSON.stringify(rest) : null)
    write(CODEVALANCHE_ERROR_REPORTS_LAST_KEY, JSON.stringify(batch[batch.length - 1]))
    accepted += batch.length
  }
  return accepted
}

/** Script errors the page would otherwise only log. Never reads more than the event type. */
export function installCodevalancheErrorReportHandlers(target: Pick<Window, "addEventListener" | "removeEventListener"> | null = typeof window === "undefined" ? null : window): () => void {
  if (!target) return () => {}
  const onError = (event: Event) => {
    // A failed image or script load bubbles here too; only real script errors count.
    const script = typeof ErrorEvent !== "undefined" ? event instanceof ErrorEvent : "message" in event
    if (!script) return
    const message = (event as ErrorEvent).message
    // Benign browser notice, not a fault of ours.
    if (typeof message === "string" && message.startsWith("ResizeObserver loop")) return
    recordCodevalancheError({ code: "APP_SCRIPT_ERROR", step: "other" })
  }
  const onRejection = () => { recordCodevalancheError({ code: "APP_UNHANDLED_REJECTION", step: "other" }) }
  target.addEventListener("error", onError)
  target.addEventListener("unhandledrejection", onRejection)
  return () => {
    target.removeEventListener("error", onError)
    target.removeEventListener("unhandledrejection", onRejection)
  }
}

/** `windows 11` from the WebView's client hints where it gives them, else the family. */
export async function detectCodevalancheErrorReportOs(nav: unknown = globalThis.navigator): Promise<string> {
  const value = nav as { userAgentData?: { platform?: string; getHighEntropyValues?: (hints: string[]) => Promise<{ platformVersion?: string }> }; userAgent?: string } | undefined
  const platform = (value?.userAgentData?.platform ?? value?.userAgent ?? "").toLowerCase()
  const family = platform.includes("mac") ? "macos" : platform.includes("linux") ? "linux" : "windows"
  try {
    const hints = await value?.userAgentData?.getHighEntropyValues?.(["platformVersion"])
    const major = Number.parseInt(hints?.platformVersion?.split(".")[0] ?? "", 10)
    if (family === "windows" && Number.isFinite(major) && major > 0) return major >= 13 ? "windows 11" : "windows 10"
    if (family === "macos" && Number.isFinite(major) && major > 0 && major < 100) return `macos ${major}`
  } catch { /* No client hints: the family alone. */ }
  return family
}
