import {
  readCodevalancheDesktopBootRequestsInFlight,
  type CodevalancheDesktopBootRequestInFlight,
} from "./codevalancheDesktopBootRequestsInFlight.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/** Browser observations only. They never influence admission or retain URLs. */
type BootRequestTiming = {
  readonly startAtMs: number
  readonly requestAtMs: number
  readonly connectStartAtMs: number
  readonly connectEndAtMs: number
  readonly responseStartAtMs: number
  readonly endAtMs: number
  readonly observedAtMs: number
}

function unknownTiming(observedAtMs = -1): BootRequestTiming {
  return { startAtMs: -1, requestAtMs: -1, connectStartAtMs: -1, connectEndAtMs: -1,
    responseStartAtMs: -1, endAtMs: -1, observedAtMs }
}

function observedPhase(value: unknown, startAtMs: number, endAtMs: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value >= startAtMs && value <= endAtMs
    ? value
    : -1
}

export function selectCodevalancheDesktopBootRequestTiming(input: {
  readonly origin: string
  readonly pathname: string
  readonly entries: readonly unknown[]
  readonly observedAtMs: number
}): BootRequestTiming {
  const observedAtMs = Number.isFinite(input.observedAtMs) ? input.observedAtMs : -1
  let result = unknownTiming(observedAtMs)
  for (const candidate of input.entries) {
    try {
      if (!candidate || typeof candidate !== "object") continue
      const entry = candidate as Record<string, unknown>
      if (entry.entryType !== "resource" || (entry.initiatorType !== "fetch" && entry.initiatorType !== "xmlhttprequest")) continue
      if (typeof entry.name !== "string") continue
      const url = new URL(entry.name)
      if (url.origin !== input.origin || url.pathname !== input.pathname) continue
      const start = entry.startTime
      const end = entry.responseEnd
      if (typeof start !== "number" || !Number.isFinite(start) || start < 0
        || typeof end !== "number" || !Number.isFinite(end) || end <= 0 || end < start || end < result.endAtMs) continue
      const request = entry.requestStart
      result = { startAtMs: start, endAtMs: end, observedAtMs,
        requestAtMs: observedPhase(request, start, end),
        connectStartAtMs: observedPhase(entry.connectStart, start, end),
        connectEndAtMs: observedPhase(entry.connectEnd, start, end),
        responseStartAtMs: observedPhase(entry.responseStart, start, end) }
    } catch { /* A missing or unreadable observation cannot break the surface. */ }
  }
  return result
}

function readBrowserTiming(pathname: string): BootRequestTiming {
  try {
    return selectCodevalancheDesktopBootRequestTiming({
      origin: globalThis.location.origin, pathname,
      entries: globalThis.performance.getEntriesByType("resource"), observedAtMs: globalThis.performance.now(),
    })
  } catch { return unknownTiming() }
}

function readPageTimeOrigin(): number {
  try { return Number.isFinite(globalThis.performance.timeOrigin) ? globalThis.performance.timeOrigin : -1 }
  catch { return -1 }
}

/**
 * THE BOOT'S CONCURRENCY, AS ONE LINE OF THE MILESTONE.
 *
 * The 0.2.7717 series showed the permission request waiting 0.4-1.8 s between
 * `startTime` and `requestStart` with `connectStart === connectEnd ===
 * startTime` — no connection opened, so the WebView queued it — and the sidecar
 * log records only three routes, so which requests held the six per-host
 * connections was not observable at all. This makes it observable from
 * `main.log` alone, on the next installed candidate, without a profiler.
 *
 * WHAT IT MAY CARRY. A PATHNAME, never a query: the query holds the workspace
 * root, the model id and the connection id, and `main.log` travels in
 * diagnostics bundles. Every path segment that is not a plain lowercase word is
 * replaced by `*`, so a workspace id, a conversation id or a file name cannot
 * reach the log through a route shape either.
 */
const BOOT_REQUEST_MAX_ENTRIES = 40
/**
 * The native host refuses any renderer detail string longer than
 * `BOOT_MILESTONE_MAX_DETAIL_STRING` = 512 CHARACTERS
 * (`desktop/src-tauri/src/commands/mod.rs`), and a refused detail drops the
 * WHOLE milestone rather than the field — a `studio.interactive` line lost to a
 * long summary would cost more than the summary is worth. 480 is the same
 * budget `serializeCodevalancheStudioBootHoldTrace` already spends, with the
 * remainder left for the JSON quoting around it.
 */
const BOOT_REQUEST_MAX_CHARS = 480

/** The two prefixes every studio route shares, so the budget buys entries. */
const BOOT_REQUEST_PATH_ALIASES: readonly (readonly [string, string])[] = [
  ["/api/codevalanche-desktop/", "d/"],
  ["/api/codevalanche/", "c/"],
]

/**
 * THE ROUTE WORDS, AS AN ALLOWLIST.
 *
 * Deliberately a list of admitted words rather than a rule for rejecting ids: a
 * workspace id is whatever the registry minted, a conversation id is whatever
 * the ledger minted, and a "does this look like an id" test is a test against
 * the ids somebody has already seen. A segment that is not one of these words —
 * every id, every hash, every file name, every project title — becomes `*`, and
 * the route SHAPE is what this field is for anyway.
 *
 * A route added later shows up as `*` until its word is listed here, which is a
 * missing name in a log line rather than a leak.
 *
 * WHY IT IS NOW THE WHOLE CENSUS (A3, 2026-09-19). The hand-picked list above
 * this paragraph's predecessor had 36 words, and boot 03 of 0.2.7735 paid for
 * it: nine of the seventeen requests in the milestone's `bootRequests` field
 * were starred at their first or second segment — including the two that held
 * connections for 4 s and 8 s. A shape nobody can name is a shape nobody can
 * fix. Every entry here is a STATIC directory name under `app/api` — a
 * literal in this repository, never anything a user typed — and
 * `tests/codevalanche-desktop-route-observation-census.test.mts` fails closed
 * when a route is added whose static segments are not all listed, so the next
 * missing name is caught at test time instead of on an installed boot.
 *
 * Dynamic segments (`[workspaceId]`, `[runId]`, `[...slug]`) are deliberately
 * NOT here and never can be: they are the ids, and they stay `*`.
 */
const BOOT_REQUEST_ROUTE_WORDS: ReadonlySet<string> = new Set([
  "accounts", "active", "activity", "activity-context", "activity-inbox", "admin", "admissions",
  "admit", "adoption", "agent", "agent-context", "agent-coordination", "agent-tools",
  "agent-undo", "ai-review-decisions", "ai-usage", "api", "approve", "archive", "auto-update",
  "artifacts", "auth", "automations", "autosync", "backend-lifecycle", "boot-timeline",
  "bootstrap", "browse", "browser", "browser-agent", "browser-reachability", "callback", "cancel",
  "capabilities", "chat-attachments", "chatgpt-export", "checks", "claude",
  "code-workbench", "codevalanche", "codevalanche-desktop", "codex", "companion",
  "compare", "computer-use", "consent", "continue", "contracts", "conversation",
  "connectors", "conversations", "delete", "desktop", "detail", "dev-signin", "developer-review", "diagnostic-pack", "diagnostics", "dialogue", "disk-cleanup",
  "download", "downloads", "effort", "end-run", "engine", "environment", "events", "export",
  "feature-flags", "feedback", "files", "flow", "folders", "fork", "generated", "git", "goals", "handoff", "harness-turn", "health",
  "history", "idle", "image-proxy", "import", "import-github", "input", "intake", "inventory", "local-ai",
  "local-servers", "logout", "logs", "manifest", "markdown", "messages", "metrics",
  "models", "oidc", "onboarding", "operation", "panels", "permission-mode", "permissions", "plugins",
  "visual-proof", "preview", "produced", "profile", "prompt-queue", "provenance", "providers",
  "pull-requests", "qualification", "question", "queued-steer", "reactions", "readiness", "receipt",
  "recover", "recovery", "registry-maintenance", "release-gate", "release-history", "reload",
  "report", "restart-intent", "retry", "run", "running", "runs", "runtime-packs", "screenshot", "search",
  "search-replace", "secrets", "selective-apply", "session", "session-recovery",
  "settings", "sign-in", "skills", "snapshot", "snapshots", "source-decisions", "harness-commands",
  "sources", "stabilize", "start", "status", "steer", "steps", "stream", "studio-files",
  "studio-bootstrap", "studio-panels", "studio-ui-state", "sweep-plan", "sync", "synthesis", "terminal-shells", "tick",
  "third-party-notices", "tier1", "transcribe", "unread-notifications", "update", "updates", "usage", "visual-diff", "visual-frame",
  "voice", "watch", "web", "windows-sandbox", "workspaces",
  // Integration 8: routes the Astra lots added.
  "agent-turns", "composer-prediction", "connected-services", "github-task", "publish", "supabase",
  "terminal", "terminal-command", "vercel",
  // Connections (AI connections centre and ACP agents).
  "acp", "auth-observation", "configuration", "connections", "login", "native-setup", "registry", "verify",
  // Projects (workspace project list and its attention feed).
  "attention", "projects",
  // F1: the project menu's "I trust this project's Claude settings".
  "claude-settings-trust",
  // 1.1.1 merge: Android device, iOS preview, web remote and the FN Node-residency doors.
  "android-device", "automation-clock", "ios-preview", "node-lifecycle", "ready", "shutdown", "web-remote",
])

/** One route's shape, with every id, title and file name replaced by `*`. */
export function summarizeCodevalancheDesktopBootRequestPath(pathname: string): string {
  const shaped = pathname
    .split("/")
    .map((segment) => segment === "" || BOOT_REQUEST_ROUTE_WORDS.has(segment) ? segment : "*")
    .join("/")
  for (const [prefix, alias] of BOOT_REQUEST_PATH_ALIASES) {
    if (shaped.startsWith(prefix)) return alias + shaped.slice(prefix.length)
  }
  return shaped
}

function bootRequestPhase(value: unknown, startAtMs: number): string {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value >= startAtMs
    ? String(Math.round(value))
    : "-"
}

type ObservedBootRequest = {
  readonly startAtMs: number
  /** Infinity while unanswered, -1 when the end was not observable. */
  readonly durationMs: number
  readonly part: string
}

/**
 * WHICH ENTRIES THE BUDGET BUYS (speed audit, item 3, 2026-11-08).
 *
 * When everything fits, everything is listed, oldest first, exactly as before.
 * When it does not, the field used to keep the OLDEST entries and drop the
 * rest, and a boot's oldest requests are its fastest: on the owner's slow boots
 * of 8 Nov the line held fifteen requests that had all answered by 1.6 s and
 * none of what the window then waited 16-47 s for. Now the budget goes first to
 * the requests that have not answered (oldest first), then to the slowest
 * finished ones, and the chosen entries are printed in start order again so the
 * line still reads as a timeline.
 */
function selectBootRequests(
  observed: readonly ObservedBootRequest[],
  maxEntries: number,
  maxChars: number,
): readonly ObservedBootRequest[] {
  const byStart = [...observed].sort((left, right) => left.startAtMs - right.startAtMs)
  if (byStart.length <= maxEntries && byStart.map(({ part }) => part).join(",").length <= maxChars) return byStart
  const byCost = byStart
    .map((entry, order) => ({ entry, order }))
    .sort((left, right) => {
      if (left.entry.durationMs !== right.entry.durationMs) {
        return right.entry.durationMs > left.entry.durationMs ? 1 : -1
      }
      return left.order - right.order
    })
  const chosen: { entry: ObservedBootRequest; order: number }[] = []
  let length = -1
  for (const candidate of byCost) {
    if (chosen.length >= maxEntries) break
    // A part that does not fit is skipped, never cut: a shorter one may still fit.
    if (length + 1 + candidate.entry.part.length > maxChars) continue
    chosen.push(candidate)
    length += 1 + candidate.entry.part.length
  }
  return chosen.sort((left, right) => left.order - right.order).map(({ entry }) => entry)
}

/**
 * Every same-origin fetch that STARTED before `untilMs`, as
 * `path:start/request/end`, and every one that has not answered yet as
 * `path:start/-/p` (it has waited `untilMs - start`). Bounded twice: by entry
 * count and by the host's string limit, and it leaves an entry out rather than
 * truncating it into something that reads as a different number.
 */
export function summarizeCodevalancheDesktopBootRequests(input: {
  readonly origin: string
  readonly entries: readonly unknown[]
  readonly untilMs: number
  readonly pending?: readonly CodevalancheDesktopBootRequestInFlight[]
  readonly maxEntries?: number
  readonly maxChars?: number
}): string {
  const maxEntries = input.maxEntries ?? BOOT_REQUEST_MAX_ENTRIES
  const maxChars = input.maxChars ?? BOOT_REQUEST_MAX_CHARS
  if (!Number.isFinite(input.untilMs) || input.untilMs <= 0) return ""
  const observed: ObservedBootRequest[] = []
  for (const candidate of input.entries) {
    try {
      if (!candidate || typeof candidate !== "object") continue
      const entry = candidate as Record<string, unknown>
      if (entry.entryType !== "resource" || (entry.initiatorType !== "fetch" && entry.initiatorType !== "xmlhttprequest")) continue
      if (typeof entry.name !== "string") continue
      const start = entry.startTime
      if (typeof start !== "number" || !Number.isFinite(start) || start < 0 || start >= input.untilMs) continue
      const url = new URL(entry.name)
      if (url.origin !== input.origin) continue
      const end = entry.responseEnd
      observed.push({
        startAtMs: start,
        durationMs: typeof end === "number" && Number.isFinite(end) && end > 0 && end >= start ? end - start : -1,
        part: `${summarizeCodevalancheDesktopBootRequestPath(url.pathname)}:${Math.round(start)}`
          + `/${bootRequestPhase(entry.requestStart, start)}/${bootRequestPhase(end, start)}`,
      })
    } catch { /* An unreadable observation cannot break the milestone. */ }
  }
  for (const request of input.pending ?? []) {
    try {
      const start = request.startAtMs
      if (typeof start !== "number" || !Number.isFinite(start) || start < 0 || start >= input.untilMs) continue
      if (typeof request.pathname !== "string" || !request.pathname.startsWith("/")) continue
      observed.push({
        startAtMs: start,
        durationMs: Number.POSITIVE_INFINITY,
        part: `${summarizeCodevalancheDesktopBootRequestPath(request.pathname)}:${Math.round(start)}/-/p`,
      })
    } catch { /* An unreadable observation cannot break the milestone. */ }
  }
  return selectBootRequests(observed, maxEntries, maxChars).map(({ part }) => part).join(",")
}

function readBrowserBootRequests(untilMs: number): string {
  try {
    return summarizeCodevalancheDesktopBootRequests({
      origin: globalThis.location.origin,
      entries: globalThis.performance.getEntriesByType("resource"),
      pending: readCodevalancheDesktopBootRequestsInFlight(),
      untilMs,
    })
  } catch { return "" }
}

export function buildCodevalancheDesktopModelTimingDetail(
  timing = readBrowserTiming(codevalancheRoutePath("/api/codevalanche-desktop/models")),
) {
  return { modelStartAtMs: timing.startAtMs, modelRequestAtMs: timing.requestAtMs,
    modelConnectStartAtMs: timing.connectStartAtMs, modelConnectEndAtMs: timing.connectEndAtMs,
    modelResponseStartAtMs: timing.responseStartAtMs, modelEndAtMs: timing.endAtMs,
    selectionObservedAtMs: timing.observedAtMs, pageTimeOriginMs: readPageTimeOrigin() }
}

export function buildCodevalancheDesktopInteractiveTimingDetail(sample: {
  readonly sampleEndedAtMs: number
  readonly revealedAtMs: number
  readonly interactiveAtMs: number
  readonly composerFocusableAtMs: number
  readonly promptAdmissibleAtMs: number
}, permission = readBrowserTiming(codevalancheRoutePath("/api/codevalanche-desktop/permissions")), metadata: {
  readonly pageTimeOriginMs?: number
  readonly bootHolds?: string
  readonly bootRequests?: string
  /** Each retried project read at boot (26 Nov 2026): `pageMs:status:code@route`. */
  readonly bootRetries?: string
} = {}) {
  // Flat bounded scalars only; the native host rejects paths and nested data.
  // Resource timings are the latest completed matching fetch, not proof of
  // provider execution. -1 means unavailable, including cached-only readiness.
  // FIFTEEN KEYS: the host admits sixteen (`BOOT_MILESTONE_MAX_DETAIL_KEYS`).
  // The fifteenth (26 Nov 2026) is why a slow start waited: the retried
  // project reads. A sixteenth fact belongs in its own milestone.
  const untilMs = sample.promptAdmissibleAtMs > 0 ? sample.promptAdmissibleAtMs : sample.sampleEndedAtMs
  return { sampleEndedAtMs: sample.sampleEndedAtMs, revealedAtMs: sample.revealedAtMs,
    interactiveAtMs: sample.interactiveAtMs, composerFocusableAtMs: sample.composerFocusableAtMs,
    promptAdmissibleAtMs: sample.promptAdmissibleAtMs, permissionStartAtMs: permission.startAtMs,
    permissionRequestAtMs: permission.requestAtMs,
    permissionConnectStartAtMs: permission.connectStartAtMs,
    permissionConnectEndAtMs: permission.connectEndAtMs,
    permissionResponseStartAtMs: permission.responseStartAtMs,
    permissionEndAtMs: permission.endAtMs,
    pageTimeOriginMs: metadata.pageTimeOriginMs ?? readPageTimeOrigin(),
    bootHolds: metadata.bootHolds ?? "",
    bootRequests: metadata.bootRequests ?? readBrowserBootRequests(untilMs),
    bootRetries: metadata.bootRetries ?? "" }
}
