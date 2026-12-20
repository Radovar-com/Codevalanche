/**
 * #167 (owner, 12 Oct 2026): THE FIRST STUDIO DOCUMENT OF A PROCESS, TIMED.
 *
 * Warm start went from about 3 s (0.2.9222) to about 5.5 s (0.2.9245 and
 * 0.2.9258). The boot timeline put the whole difference between
 * `session.restored` and `studio.did-finish-load`: the /studio document's
 * stream stayed open about 3.2 s longer, and the startup loop line saw one
 * block of about 3 s. Every App Route writes a `route answered` line about
 * itself (`codevalancheDesktopRouteObservation.ts`); the document did not,
 * so sidecar.log had no line at all for the 3.3 s in question, and the only
 * per-phase timing the page had (`CODEVALANCHE_STUDIO_RENDER_TIMING=1`) is off
 * in every shipped build.
 *
 * So the first /studio render of every process writes ONE `route answered`
 * line, always, with the route-timing schema and the template `page/studio`:
 *
 * - `durationMs`: from the start of the page's loaders until the response
 *   closed (`after()`), so the whole server side of the document;
 * - `phases.listing`: the registry listing (`listCodevalancheWorkspaces`);
 * - `phases.selected`: everything from the listing to the page's data being
 *   ready (the selected project's loaders);
 * - `phases.render`: from the data being ready until the response closed
 *   (RSC serialisation, server rendering of the shell, the stream);
 * - `phases.renderBusy`: how much of `render` the event loop was busy
 *   (`eventLoopUtilization`), which tells a blocked loop from a wait;
 * - `phases.firstTick`: from the data being ready to the first timer turn
 *   after it, i.e. the synchronous work that followed the data at once.
 *
 * Counts: `workspaces`, `projectSelected` (a project was loaded) and `document`
 * (the WebView asked for a document, not a client navigation's payload).
 *
 * `selected`, OPENED UP. 0.2.9273's first line read `selected: 3147` while the
 * same loaders on a copy of the same project answer in 70-215 ms, and the
 * startup loop line saw one 2.9 s block. So the line also carries each of the
 * selected project's loaders, as `selected.<loader>`:
 *
 * - `selected.workspace`: the manifest read (`getCodevalancheWorkspace`);
 * - `selected.conversations`: the conversation list;
 * - `selected.report`, `selected.loopHistory`, `selected.modelPreference`: the
 *   three loaders that run TOGETHER, each from their common start to its own
 *   answer, so they overlap and do not add up;
 * - `selected.provenance`: the start card of a started project's first draft,
 *   present only when it ran.
 *
 * Each is wall time, so a block of the loop by OTHER work of the process lands
 * in whichever loader was waiting at the time; `renderBusy` and the startup
 * loop line say whether the loop was blocked at all.
 *
 * WHAT IT COSTS. One property read for every later render, plus one for its
 * loader clock, whose `time` hands each loader's promise back unchanged. For
 * the first: a few `performance.now()` reads, one `then` per loader, two
 * utilisation reads, one zero-delay timer and one `after()` callback. No
 * polling, no sampling loop, no path, no id.
 * It never throws into the page: a failure here is a missing line, nothing
 * else. The row also joins the startup route table, so the fifteen-second
 * `startup event loop observed` line lists the document beside the routes.
 */

import { performance } from "node:perf_hooks"

import { createLogger } from "../observability/logger.ts"
import {
  CODEVALANCHE_DESKTOP_ROUTE_ANSWERED_LOG_MESSAGE,
  createCodevalancheDesktopRouteObservation,
  type CodevalancheDesktopRouteObservationRecord,
} from "./codevalancheDesktopRouteObservation.ts"

/** The template the document's line carries; no API route summarises to it. */
export const CODEVALANCHE_DESKTOP_STUDIO_RENDER_ROUTE = "page/studio"

const FIRST_RENDER_CLAIMED = Symbol.for("codevalanche.desktop.studio.firstRenderTimed.v1")
type FirstRenderGlobal = typeof globalThis & { [FIRST_RENDER_CLAIMED]?: true }

type Utilization = { readonly idle: number; readonly active: number; readonly utilization: number }

export type CodevalancheDesktopFirstStudioRenderInput = {
  /** `performance.now()` when the page's loaders began. */
  readonly startedAtMs: number
  readonly listingMs: number
  readonly selectedMs: number
  readonly workspaces: number
  readonly selected: boolean
  /**
   * `sec-fetch-dest: document`; false for a client navigation. (Next hides the
   * `rsc` request header from `headers()`, so it cannot tell the two apart.)
   */
  readonly document: boolean
  /** The selected project's loaders, from the page's loader clock; written as `selected.<loader>`. */
  readonly selectedPhases?: CodevalancheDesktopStudioSelectedPhases
}

/** The selected project's loaders the first line names, in the page's order. */
export const CODEVALANCHE_DESKTOP_STUDIO_SELECTED_PHASES = [
  "workspace",
  "conversations",
  "report",
  "loopHistory",
  "modelPreference",
  "provenance",
] as const

type CodevalancheDesktopStudioSelectedPhase = typeof CODEVALANCHE_DESKTOP_STUDIO_SELECTED_PHASES[number]
type CodevalancheDesktopStudioSelectedPhases = Readonly<Partial<Record<CodevalancheDesktopStudioSelectedPhase, number>>>

/** Times the selected project's loaders while this process's first line is still unwritten. */
export type CodevalancheDesktopStudioSelectedPhaseClock = {
  /** Resolves and rejects exactly as `work` does; a clock that is off returns `work` itself. */
  time<T>(phase: CodevalancheDesktopStudioSelectedPhase, work: Promise<T>): Promise<T>
  read(): CodevalancheDesktopStudioSelectedPhases
}

const NO_SELECTED_PHASES: CodevalancheDesktopStudioSelectedPhases = Object.freeze({})
const SELECTED_PHASE_CLOCK_OFF: CodevalancheDesktopStudioSelectedPhaseClock = Object.freeze({
  time: <T>(_phase: CodevalancheDesktopStudioSelectedPhase, work: Promise<T>) => work,
  read: () => NO_SELECTED_PHASES,
})

/**
 * The page's loader clock: on once the process has written its first line, it
 * is a constant whose `time` returns the loader's own promise. A render that
 * redirects writes no line, so the render after it is timed in turn.
 */
export function startCodevalancheDesktopStudioSelectedPhaseClock(
  now: () => number = () => performance.now(),
): CodevalancheDesktopStudioSelectedPhaseClock {
  if ((globalThis as FirstRenderGlobal)[FIRST_RENDER_CLAIMED]) return SELECTED_PHASE_CLOCK_OFF
  const phases: Partial<Record<CodevalancheDesktopStudioSelectedPhase, number>> = {}
  return {
    time(phase, work) {
      const from = now()
      const settle = () => { phases[phase] = now() - from }
      return work.then(
        (value) => { settle(); return value },
        (error: unknown) => { settle(); throw error },
      )
    },
    read: () => ({ ...phases }),
  }
}

export type CodevalancheDesktopFirstStudioRenderDeps = {
  /** Next's `after()`: runs the callback once the response has closed. */
  readonly afterResponse?: (callback: () => void) => void
  readonly now?: () => number
  readonly eventLoopUtilization?: (since?: Utilization) => Utilization
  readonly setTimer?: (callback: () => void) => void
  readonly emit?: (record: CodevalancheDesktopRouteObservationRecord) => void
}

let renderLogger: ReturnType<typeof createLogger> | null = null

/** Always written: there is one such line per process, whatever its duration. */
function emitFirstStudioRender(record: CodevalancheDesktopRouteObservationRecord): void {
  renderLogger ??= createLogger("codevalanche.desktop.route")
  renderLogger.info({ msg: CODEVALANCHE_DESKTOP_ROUTE_ANSWERED_LOG_MESSAGE, processId: process.pid, ...record })
}

function readEventLoopUtilization(since?: Utilization): Utilization {
  return since ? performance.eventLoopUtilization(since) : performance.eventLoopUtilization()
}

/**
 * Times the first /studio render of this process; every later call returns at
 * once. Call it when the page's data is ready, after its redirects, so a
 * render that redirects does not use up the one line.
 */
export function observeCodevalancheDesktopFirstStudioRender(
  input: CodevalancheDesktopFirstStudioRenderInput,
  deps: CodevalancheDesktopFirstStudioRenderDeps = {},
): void {
  const shared = globalThis as FirstRenderGlobal
  if (shared[FIRST_RENDER_CLAIMED]) return
  shared[FIRST_RENDER_CLAIMED] = true
  try {
    const clock = deps.now ?? (() => performance.now())
    const utilization = deps.eventLoopUtilization ?? readEventLoopUtilization
    const dataReadyAt = clock()
    const utilizationAtData = utilization()
    let startRead = false
    const observation = createCodevalancheDesktopRouteObservation({
      route: CODEVALANCHE_DESKTOP_STUDIO_RENDER_ROUTE,
      method: "GET",
      startedAtMs: input.startedAtMs,
      // The observation is created when the data is ready; its duration starts
      // where the loaders started.
      now: () => {
        if (startRead) return clock()
        startRead = true
        return input.startedAtMs
      },
      emit: deps.emit ?? emitFirstStudioRender,
    })
    observation.record("listing", input.listingMs)
    observation.record("selected", input.selectedMs)
    for (const phase of CODEVALANCHE_DESKTOP_STUDIO_SELECTED_PHASES) {
      const ms = input.selectedPhases?.[phase]
      if (typeof ms === "number") observation.record(`selected.${phase}`, ms)
    }
    observation.count("workspaces", input.workspaces)
    observation.count("projectSelected", input.selected)
    observation.count("document", input.document)
    let firstTickMs: number | null = null
    const setTimer = deps.setTimer ?? ((callback: () => void) => { setTimeout(callback, 0) })
    setTimer(() => { firstTickMs = clock() - dataReadyAt })
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      try {
        observation.record("render", clock() - dataReadyAt)
        observation.record("renderBusy", utilization(utilizationAtData).active)
        if (firstTickMs !== null) observation.record("firstTick", firstTickMs)
      } catch { /* A phase that cannot be read is left out of the line. */ }
      observation.finish(200)
    }
    try {
      if (!deps.afterResponse) throw new Error("no_after_response")
      deps.afterResponse(finish)
    } catch {
      // Outside a request scope `after()` throws: the line then closes on the
      // next timer turn and `render` covers only what ran before it.
      setTimer(finish)
    }
  } catch { /* Diagnostics never change the page's outcome. */ }
}

/** Test seam: the claim is per process because the boot is. */
export function resetCodevalancheDesktopFirstStudioRenderForTests(): void {
  delete (globalThis as FirstRenderGlobal)[FIRST_RENDER_CLAIMED]
}
