/**
 * WHAT EVERY APP ROUTE WRITES ABOUT ITSELF.
 *
 * WHAT THIS REPLACES. Three routes measured themselves — `models route
 * answered`, `permissions route answered`, `running route answered` — and
 * nothing else did. On the 0.2.7735 boot that made A3 a guessing game: the
 * `bootRequests` field of the `studio.interactive` milestone showed
 * `d/*:553/1000/8772` and a doubly starred `c/workspaces` conversation read at
 * `552/791/6608` holding two of the
 * WebView's six per-host connections for four and eight seconds, and the
 * sidecar log had no line for either of them. `*` is what
 * `summarizeCodevalancheDesktopBootRequestPath` prints for a path segment that
 * is not in its allowlist, so the renderer side could name the SHAPE and not
 * the route. This makes the server side name it, with a duration and a status
 * beside it, from `sidecar.log` alone.
 *
 * WHY IT LIVES IN THE SHARED WRAPPER. A per-route opt-in reproduces exactly the
 * state above: the three routes somebody suspected are instrumented and the one
 * that actually held the connection is not. `withSession` and `withPublic` are
 * the two doors every Codevalanche App Route already passes through (the
 * governance rule is stated in `withPublic.ts`), so a route cannot be added
 * without being observed, and `tests/codevalanche-desktop-route-observation-census.test.mts`
 * fails closed on a handler that leaves through neither.
 *
 * WHAT IT MAY CARRY. The route TEMPLATE, starred by the same allowlist the boot
 * summary uses — so a workspace id, a conversation id, a run id or a file name
 * becomes `*` here exactly as it does there, and the two can be read side by
 * side. Plus the method, the status, a duration, and named phase/count fields a
 * route may attach for its own legs. Never a query string: the query holds the
 * workspace root, the model id and the connection id.
 *
 * HOW MUCH IT WRITES. Every answer during the process's first
 * `CODEVALANCHE_DESKTOP_ROUTE_STARTUP_WINDOW_MS`, which is the window A3 is
 * about and the same window `startCodevalancheDesktopStartupLoopObservation`
 * samples; after that, only answers at or above
 * `CODEVALANCHE_DESKTOP_ROUTE_SLOW_ANSWER_FLOOR_MS`. A line per poll forever
 * would be the log-noise failure `RepeatedErrorAggregator` exists for — the
 * running route already guards itself the same way, and this keeps that rule
 * rather than restating it per route.
 */

import { createLogger } from "../observability/logger.ts"

export const CODEVALANCHE_DESKTOP_ROUTE_ANSWERED_LOG_MESSAGE = "route answered"
export const CODEVALANCHE_DESKTOP_ROUTE_OBSERVATION_SCHEMA = "codevalanche.desktop.route-timing@1"
/** The boot window A3 is measured over, and the loop observation's own window. */
export const CODEVALANCHE_DESKTOP_ROUTE_STARTUP_WINDOW_MS = 15_000
/** After the window, only an answer this slow is worth a permanent line. */
export const CODEVALANCHE_DESKTOP_ROUTE_SLOW_ANSWER_FLOOR_MS = 1_000
/** Distinct templates the startup table may hold. Bounded, like every table here. */
const CODEVALANCHE_DESKTOP_ROUTE_TABLE_MAX_ROUTES = 64
const ROUTE_TABLE_DEFAULT_TOP_N = 12
/** Phase and count keys one route may attach. A route with more is misusing this. */
const MAX_ATTACHED_KEYS = 16
const ATTACHED_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9.]{0,39}$/u

export type CodevalancheDesktopRouteObservationRecord = {
  readonly schema: typeof CODEVALANCHE_DESKTOP_ROUTE_OBSERVATION_SCHEMA
  /** The starred template, e.g. `d/agent/runs`, or a workspace read with its ids starred. */
  readonly route: string
  readonly method: string
  readonly status: number
  readonly durationMs: number
  /**
   * Process-relative start, so a line can be joined to the renderer's
   * `bootRequests` entry for the same route without a wall clock in between.
   */
  readonly startedAtMs: number
  readonly phases?: Readonly<Record<string, number>>
  readonly counts?: Readonly<Record<string, number | boolean>>
}

type CodevalancheDesktopRouteTableRow = {
  readonly route: string
  readonly calls: number
  readonly totalMs: number
  readonly maxMs: number
  /** Answers with a status at or above 400, including the ones this wrapper made. */
  readonly errors: number
}

export type CodevalancheDesktopRouteObservation = {
  /** A leg this route owns, timed around the work that performs it. */
  phase<Result>(name: string, work: () => Result | Promise<Result>): Promise<Result>
  /** A leg timed by the code that owns it, in milliseconds. */
  record(name: string, durationMs: number): void
  /** A named count or verdict. Never a path, an id or free text. */
  count(name: string, value: number | boolean): void
  finish(status: number): void
}

type TableEntry = { calls: number; totalMs: number; maxMs: number; errors: number }

type CodevalancheDesktopRouteTableReader = (limit: number) => readonly CodevalancheDesktopRouteTableRow[]

type RouteObservationGlobal = typeof globalThis & {
  __codevalancheDesktopRouteTable?: Map<string, TableEntry>
  /**
   * The table's reader, published rather than imported.
   *
   * `codevalancheDesktopStartupDiagnostics.ts` is on the sidecar's READINESS
   * path, whose module and byte budget is pinned by
   * `tests/codevalanche-desktop-sidecar-startup-imports.test.mts` — and a static
   * import of this module from there put 22.8 KiB of request-time code into the
   * graph that answers "is the sidecar up?", which is precisely the regression
   * that budget exists to catch. The startup line reads this slot instead: it is
   * filled the first time any route is answered, which is always long before the
   * fifteen-second window closes, and an unfilled slot is an honest empty table.
   */
  __codevalancheDesktopRouteTableReader?: CodevalancheDesktopRouteTableReader
}

/**
 * The table lives on `globalThis` for the reason every other per-process handle
 * in this directory does: Next reloads modules in development, and a
 * module-scoped table would be emptied by a reload mid-boot — which is exactly
 * the fifteen seconds it exists to describe.
 */
function table(): Map<string, TableEntry> {
  const runtimeGlobal = globalThis as RouteObservationGlobal
  runtimeGlobal.__codevalancheDesktopRouteTable ??= new Map<string, TableEntry>()
  return runtimeGlobal.__codevalancheDesktopRouteTable
}

let routeLogger: ReturnType<typeof createLogger> | null = null
function logger() {
  routeLogger ??= createLogger("codevalanche.desktop.route")
  return routeLogger
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

function admissibleKey(name: string): boolean {
  return ATTACHED_KEY_PATTERN.test(name)
}

/**
 * The phase a route records for time it HOLDS a request open on purpose: a
 * long-poll that answers when there is something to answer, or at the end of
 * its wait. Lane C6's browser-agent ask (`waitMs`, up to 25 s) records its
 * wait under this name (`app/api/codevalanche/workspaces/[workspaceId]/browser-agent/route.ts`).
 */
export const CODEVALANCHE_DESKTOP_ROUTE_HELD_PHASE = "held"

/**
 * Does this answer earn a permanent `route answered` line?
 *
 * Every answer of the boot window does. After it, only a slow one does, and a
 * hold is not slowness: the declared `held` phase is taken off the duration
 * before it is compared with the floor (lot D · D2). Without that, the browser
 * agent's held ask wrote a "slow" line about every 25 s for as long as a run
 * was live (C6's README, known limit 1), and a genuinely slow route drowned in
 * them. The line that IS written still carries the whole duration and the
 * `held` phase beside it, and the startup table keeps the whole duration too:
 * a held request does occupy one of the WebView's connections.
 */
export function shouldPublishCodevalancheDesktopRouteAnswer(
  record: Pick<CodevalancheDesktopRouteObservationRecord, "startedAtMs" | "durationMs" | "phases">,
): boolean {
  if (record.startedAtMs <= CODEVALANCHE_DESKTOP_ROUTE_STARTUP_WINDOW_MS) return true
  const held = record.phases?.[CODEVALANCHE_DESKTOP_ROUTE_HELD_PHASE]
  const heldMs = typeof held === "number" && Number.isFinite(held) && held > 0 ? held : 0
  return record.durationMs - heldMs >= CODEVALANCHE_DESKTOP_ROUTE_SLOW_ANSWER_FLOOR_MS
}

function defaultEmit(record: CodevalancheDesktopRouteObservationRecord): void {
  if (!shouldPublishCodevalancheDesktopRouteAnswer(record)) return
  logger().info({
    msg: CODEVALANCHE_DESKTOP_ROUTE_ANSWERED_LOG_MESSAGE,
    processId: process.pid,
    ...record,
  })
}

/**
 * One observed answer. `finish` is idempotent and never throws: an observation
 * that fails must not change the request's outcome.
 */
export function createCodevalancheDesktopRouteObservation(input: {
  readonly route: string
  readonly method: string
  readonly now?: () => number
  readonly emit?: (record: CodevalancheDesktopRouteObservationRecord) => void
  /** Test seam: process-relative start, so a table window can be exercised. */
  readonly startedAtMs?: number
}): CodevalancheDesktopRouteObservation {
  const now = input.now ?? (() => performance.now())
  const emit = input.emit ?? defaultEmit
  const started = now()
  const startedAtMs = input.startedAtMs ?? started
  const phases: Record<string, number> = {}
  const counts: Record<string, number | boolean> = {}
  let finished = false

  const add = (name: string, durationMs: number) => {
    if (!admissibleKey(name) || !Number.isFinite(durationMs)) return
    if (phases[name] === undefined && Object.keys(phases).length >= MAX_ATTACHED_KEYS) return
    phases[name] = round((phases[name] ?? 0) + Math.max(0, durationMs))
  }

  return {
    async phase(name, work) {
      const from = now()
      try {
        return await work()
      } finally {
        add(name, now() - from)
      }
    },
    record(name, durationMs) {
      add(name, durationMs)
    },
    count(name, value) {
      if (!admissibleKey(name)) return
      if (typeof value === "number" && !Number.isFinite(value)) return
      if (counts[name] === undefined && Object.keys(counts).length >= MAX_ATTACHED_KEYS) return
      counts[name] = value
    },
    finish(status) {
      if (finished) return
      finished = true
      const durationMs = round(Math.max(0, now() - started))
      try {
        if (startedAtMs <= CODEVALANCHE_DESKTOP_ROUTE_STARTUP_WINDOW_MS && input.route) {
          const rows = table()
          const entry = rows.get(input.route)
          if (entry) {
            entry.calls += 1
            entry.totalMs = round(entry.totalMs + durationMs)
            entry.maxMs = Math.max(entry.maxMs, durationMs)
            if (status >= 400) entry.errors += 1
          } else if (rows.size < CODEVALANCHE_DESKTOP_ROUTE_TABLE_MAX_ROUTES) {
            rows.set(input.route, {
              calls: 1, totalMs: durationMs, maxMs: durationMs, errors: status >= 400 ? 1 : 0,
            })
          }
        }
      } catch { /* A table that cannot be updated is not a failed request. */ }
      try {
        emit({
          schema: CODEVALANCHE_DESKTOP_ROUTE_OBSERVATION_SCHEMA,
          route: input.route,
          method: input.method,
          status,
          durationMs,
          startedAtMs: round(startedAtMs),
          ...(Object.keys(phases).length > 0 ? { phases: { ...phases } } : {}),
          ...(Object.keys(counts).length > 0 ? { counts: { ...counts } } : {}),
        })
      } catch { /* Diagnostics must not change the request's outcome. */ }
    },
  }
}

/**
 * The first window's per-route table, most expensive first.
 *
 * Sorted by TOTAL time rather than by count: the failure this exists for is one
 * route holding a connection for eight seconds, which a call-count ranking puts
 * below a cheap poll that ran thirty times.
 */
export function readCodevalancheDesktopRouteTable(
  limit: number = ROUTE_TABLE_DEFAULT_TOP_N,
): readonly CodevalancheDesktopRouteTableRow[] {
  const rows = [...table().entries()].map(([route, entry]) => ({
    route, calls: entry.calls, totalMs: round(entry.totalMs), maxMs: round(entry.maxMs), errors: entry.errors,
  }))
  rows.sort((left, right) => right.totalMs - left.totalMs || right.maxMs - left.maxMs
    || (left.route < right.route ? -1 : left.route > right.route ? 1 : 0))
  return rows.slice(0, Math.max(0, limit))
}

// Published on load, so the readiness path can read the table without importing
// this module. See `__codevalancheDesktopRouteTableReader` above.
;(globalThis as RouteObservationGlobal).__codevalancheDesktopRouteTableReader = readCodevalancheDesktopRouteTable

/** Test seam: the table is per process because the boot is. */
export function resetCodevalancheDesktopRouteObservationsForTests(): void {
  const runtimeGlobal = globalThis as RouteObservationGlobal
  delete runtimeGlobal.__codevalancheDesktopRouteTable
}
