/**
 * The questions the agent's browser is waiting on (open a site, save a file),
 * held once per project for every surface that shows them: the conversation
 * that asked and the Browser panel. Client-safe and I/O-free: the fetch, the
 * answer and the poll timer are handed in, so the Studio wires the real ones
 * (`app/studio/_components/codevalancheStudioBrowserConsentWatch.ts`) and a
 * test wires fakes.
 *
 * ONE poll per project, not one per surface. It runs while at least one surface
 * holds the project and stops on the last release, which also forgets the list,
 * so a later surface never shows a stale question. An answer given in one place
 * removes the question from every surface at once, and a poll response that was
 * already on its way cannot bring an answered question back.
 *
 * CU-W10 B04 (15 Oct 2026): WHILE A RUN IS LIVE A QUESTION IS AN EVENT. A
 * surface that holds the project for a live run (`retain(id, { live: true })`:
 * the conversation whose run may ask) turns the project's poll into ONE held
 * ask. The server answers it the moment the pending list changes and it is
 * asked again at once, so a new question reaches the screen in milliseconds
 * instead of at the next five-second read. Every held answer carries the whole
 * list, so a reconnect (a failed ask, a restarted sidecar) reconciles by
 * itself. A failed ask waits the poll's own five seconds before the next one;
 * when the last live holder lets go, its held ask goes with it and the project
 * is read every five seconds again.
 *
 * 23 Dec 2026: the app announces a change of the pending list on the page's
 * shared notification stream, so while that stream delivers, the list is read
 * at each announcement and nothing is held. The held ask keeps one of the
 * WebView's six connections; it is left for when the stream is away.
 */

import type {
  CodevalancheDesktopBrowserConsentDecision,
  CodevalancheDesktopBrowserConsentLateReason,
  CodevalancheDesktopBrowserConsentRequest,
} from "./codevalancheDesktopBrowserConsent.ts"
import type { CodevalancheStudioLocaleKey } from "../localization/codevalancheStudioLocaleKeys.ts"
import type { StateAnnouncements } from "./notifications/stateAnnouncements.ts"
import { codevalancheHeldAsks, type CodevalancheHeldAsks } from "../client-runtime/codevalancheHeldAsks.ts"

export type CodevalancheDesktopBrowserConsentRequests = readonly CodevalancheDesktopBrowserConsentRequest[]

/**
 * #198: why an answer did not arrive -- the question expired, its run ended,
 * it was no longer waiting, or the answer itself was not delivered.
 */
export type CodevalancheDesktopBrowserConsentAnswerFailure = CodevalancheDesktopBrowserConsentLateReason | "not_remembered" | "not_delivered"

const MAX_REMEMBERED_ANSWER_FAILURES = 32

/** How long the server may hold one ask while a run is live (the browser agent's own ask holds as long). */
import { consentHoldMs as CODEVALANCHE_DESKTOP_BROWSER_CONSENT_HOLD_MS } from "../generated/contracts/consent-views.ts"
/** With announcements: how long the list may go unread when nothing was announced. */
const CODEVALANCHE_DESKTOP_BROWSER_CONSENT_QUIET_MS = 20_000

export type CodevalancheDesktopBrowserConsentWatch = {
  read: (workspaceId: string | null) => CodevalancheDesktopBrowserConsentRequests
  subscribe: (workspaceId: string | null, listener: () => void) => () => void
  /**
   * Starts the project's poll on the first holder; the returned release stops
   * it on the last. `live`: a run of the project is live, so a question can
   * arrive at any moment and the poll becomes a held ask (CU-W10 B04).
   */
  retain: (workspaceId: string, options?: { readonly live?: boolean }) => () => void
  /** Sends the answer; on success the question leaves every surface. Resolves false when it did not arrive. */
  decide: (input: {
    workspaceId: string
    requestId: string
    decision: CodevalancheDesktopBrowserConsentDecision
    saveDirectory: string | null
  }) => Promise<boolean>
  /** #198: why the last answer to `requestId` did not arrive; null after a delivered one. */
  readAnswerFailure: (requestId: string) => CodevalancheDesktopBrowserConsentAnswerFailure | null
}

/** One held answer: the whole pending list and the cursor that names it. */
type CodevalancheDesktopBrowserConsentHeldAnswer = {
  readonly requests: readonly CodevalancheDesktopBrowserConsentRequest[]
  readonly cursor: string
}

export type CodevalancheDesktopBrowserConsentWatchDeps = {
  /** Null: the read failed, so the questions on screen stay. */
  readonly fetchPending: (workspaceId: string) => Promise<CodevalancheDesktopBrowserConsentRequest[] | null>
  /** True when delivered; a late answer may say why it came too late (#198). */
  readonly decide: (input: {
    requestId: string
    decision: CodevalancheDesktopBrowserConsentDecision
    saveDirectory: string | null
  }) => Promise<boolean | Readonly<{ ok: false; reason: CodevalancheDesktopBrowserConsentLateReason | "not_remembered" }>>
  /** Runs `task` now and again after each completion; returns the stop. */
  readonly startPoll: (task: () => Promise<void>) => () => void
  /** Schedules the consent event stream of a live run independently of idle panel reads. */
  readonly startLivePoll?: CodevalancheDesktopBrowserConsentWatchDeps["startPoll"]
  /**
   * CU-W10 B04: one held ask. The server answers at once when the list changed
   * since `after` (or `after` is null), otherwise when it changes or `waitMs`
   * passes; `signal` lets it go. Null when no list and cursor came back.
   * Absent: the watch only reads every five seconds, live run or not.
   */
  readonly waitForChange?: (input: {
    workspaceId: string
    after: string | null
    waitMs: number
    signal: AbortSignal
  }) => Promise<CodevalancheDesktopBrowserConsentHeldAnswer | null>
  /** The changes the app announces while a run is live. Absent: every change is waited for with a held ask. */
  readonly announcements?: (onHealthy: () => void) => StateAnnouncements
  /** Test seam: the clock that tells a held answer from an instant one. */
  readonly now?: () => number
  /** COR-STOP3: the held ask lets its connection go while a Stop is under way. Test seam; production shares the page's one. */
  readonly heldAsks?: CodevalancheHeldAsks
}

export const CODEVALANCHE_DESKTOP_BROWSER_CONSENT_NO_REQUESTS: CodevalancheDesktopBrowserConsentRequests = Object.freeze([])

type ProjectWatch = {
  requests: CodevalancheDesktopBrowserConsentRequests
  readonly listeners: Set<() => void>
  /** Ids answered here: a poll response that was already in flight must not revive them. */
  readonly answered: Set<string>
  holders: number
  /** Holders whose run is live: while there is one, the poll is a held ask. */
  liveHolders: number
  stopPoll: (() => void) | null
  generation: number
  /** The cursor of the last held answer; null before the first one and after a failed ask. */
  cursor: string | null
  /** The held ask the server is keeping open right now. */
  heldAsk: AbortController | null
}

export function createCodevalancheDesktopBrowserConsentWatch(
  deps: CodevalancheDesktopBrowserConsentWatchDeps,
): CodevalancheDesktopBrowserConsentWatch {
  const projects = new Map<string, ProjectWatch>()
  const none = CODEVALANCHE_DESKTOP_BROWSER_CONSENT_NO_REQUESTS
  const now = deps.now ?? (() => Date.now())
  const heldAsks = deps.heldAsks ?? codevalancheHeldAsks
  // Bounded: only the last few failed answers are worth a sentence.
  const answerFailures = new Map<string, CodevalancheDesktopBrowserConsentAnswerFailure>()
  const rememberAnswerFailure = (requestId: string, failure: CodevalancheDesktopBrowserConsentAnswerFailure) => {
    answerFailures.delete(requestId)
    answerFailures.set(requestId, failure)
    while (answerFailures.size > MAX_REMEMBERED_ANSWER_FAILURES) {
      const oldest = answerFailures.keys().next().value
      if (oldest === undefined) break
      answerFailures.delete(oldest)
    }
  }

  const project = (workspaceId: string): ProjectWatch => {
    let entry = projects.get(workspaceId)
    if (!entry) {
      entry = {
        requests: none, listeners: new Set(), answered: new Set(), holders: 0, liveHolders: 0,
        stopPoll: null, generation: 0, cursor: null, heldAsk: null,
      }
      projects.set(workspaceId, entry)
    }
    return entry
  }

  const publish = (entry: ProjectWatch, next: readonly CodevalancheDesktopBrowserConsentRequest[]) => {
    const visible = next.filter((request) => !entry.answered.has(request.id))
    const unchanged = visible.length === entry.requests.length
      && visible.every((request, index) => request.id === entry.requests[index]?.id)
    // The same questions keep the same array, so a render that reads it does
    // not loop and a poll that found nothing new repaints nothing.
    if (unchanged) return
    entry.requests = visible.length === 0 ? none : Object.freeze([...visible])
    for (const listener of [...entry.listeners]) listener()
  }

  // A response for a poll that was stopped (or restarted) since it left is not
  // the current answer.
  const current = (entry: ProjectWatch, generation: number) => generation === entry.generation && entry.holders > 0

  const accept = (entry: ProjectWatch, pending: readonly CodevalancheDesktopBrowserConsentRequest[]) => {
    // Answered ids the server no longer lists cannot come back; forget them.
    const listed = new Set(pending.map((request) => request.id))
    for (const id of [...entry.answered]) if (!listed.has(id)) entry.answered.delete(id)
    publish(entry, pending)
  }

  // CU-W10 B04: held asks back to back while a live run holds the project. It
  // returns (and the poll's five seconds follow) when the ask failed, when the
  // server answered the same list at once (that is not holding: never a loop
  // of instant asks), or when the last live holder let go.
  const holdForChanges = async (
    workspaceId: string,
    entry: ProjectWatch,
    generation: number,
    waitForChange: NonNullable<CodevalancheDesktopBrowserConsentWatchDeps["waitForChange"]>,
  ) => {
    let letHeldAskGo: (() => void) | null = null
    const announced = deps.announcements?.(() => letHeldAskGo?.())
    try {
      await askForChanges()
    } finally {
      announced?.close()
    }

    async function askForChanges() { while (current(entry, generation) && entry.liveHolders > 0) {
      // A Stop under way has this connection: ask again once it has its answer.
      const clear = heldAsks.whenClear()
      if (clear) {
        await clear
        if (!current(entry, generation) || entry.liveHolders === 0) return
      }
      const ask = new AbortController()
      entry.heldAsk = ask
      let yielded = false
      if (announced?.healthy()) {
        await announced.next(CODEVALANCHE_DESKTOP_BROWSER_CONSENT_QUIET_MS, ask.signal)
        if (!current(entry, generation) || ask.signal.aborted) return
        if (!announced.healthy()) continue
        let answer: CodevalancheDesktopBrowserConsentHeldAnswer | null
        try { answer = await waitForChange({ workspaceId, after: null, waitMs: 0, signal: ask.signal }) } catch { answer = null }
        if (entry.heldAsk === ask) entry.heldAsk = null
        if (!answer || !current(entry, generation) || ask.signal.aborted) return
        entry.cursor = answer.cursor
        accept(entry, answer.requests)
        continue
      }
      letHeldAskGo = () => { yielded = true; ask.abort() }
      const unhold = heldAsks.hold(letHeldAskGo)
      const after = entry.cursor
      const askedAt = now()
      let answer: CodevalancheDesktopBrowserConsentHeldAnswer | null
      try {
        answer = await waitForChange({ workspaceId, after, waitMs: CODEVALANCHE_DESKTOP_BROWSER_CONSENT_HOLD_MS, signal: ask.signal })
      } catch {
        answer = null
      } finally {
        unhold()
        letHeldAskGo = null
        if (entry.heldAsk === ask) entry.heldAsk = null
      }
      // Let go for a Stop (and nothing else): the same ask, again, once the Stop has its answer.
      if (yielded && current(entry, generation)) continue
      if (!current(entry, generation) || ask.signal.aborted) return
      if (!answer) {
        // The next ask is answered at once with the whole list: reconcile.
        entry.cursor = null
        return
      }
      entry.cursor = answer.cursor
      accept(entry, answer.requests)
      if (answer.cursor === after && now() - askedAt < CODEVALANCHE_DESKTOP_BROWSER_CONSENT_HOLD_MS / 2) return
    } }
  }

  const startProjectPoll = (workspaceId: string, entry: ProjectWatch) => {
    const generation = ++entry.generation
    const startPoll = deps.waitForChange && entry.liveHolders > 0
      ? deps.startLivePoll ?? deps.startPoll
      : deps.startPoll
    entry.stopPoll = startPoll(async () => {
      const waitForChange = deps.waitForChange
      if (waitForChange && entry.liveHolders > 0) {
        await holdForChanges(workspaceId, entry, generation, waitForChange)
        return
      }
      const pending = await deps.fetchPending(workspaceId)
      if (!pending || !current(entry, generation)) return
      accept(entry, pending)
    })
  }

  return {
    read: (workspaceId) => (workspaceId ? projects.get(workspaceId)?.requests ?? none : none),
    subscribe: (workspaceId, listener) => {
      if (!workspaceId) return () => undefined
      const entry = project(workspaceId)
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
      }
    },
    retain: (workspaceId, options) => {
      const entry = project(workspaceId)
      const live = options?.live === true
      entry.holders += 1
      if (live) entry.liveHolders += 1
      if (entry.holders === 1) {
        startProjectPoll(workspaceId, entry)
      } else if (live && entry.liveHolders === 1 && deps.waitForChange) {
        // A run went live while the project was read every five seconds: hold
        // an ask now, not after the five seconds already counting.
        entry.stopPoll?.()
        startProjectPoll(workspaceId, entry)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        entry.holders -= 1
        if (live) {
          entry.liveHolders -= 1
          // The last live run let go: so does its held ask.
          if (entry.liveHolders === 0) {
            entry.heldAsk?.abort()
            if (entry.holders > 0 && deps.startLivePoll && deps.waitForChange) {
              entry.stopPoll?.()
              startProjectPoll(workspaceId, entry)
            }
          }
        }
        if (entry.holders > 0) return
        entry.generation += 1
        entry.stopPoll?.()
        entry.stopPoll = null
        entry.heldAsk?.abort()
        entry.heldAsk = null
        entry.cursor = null
        entry.answered.clear()
        publish(entry, [])
      }
    },
    decide: async (input) => {
      const result = await deps.decide({
        requestId: input.requestId,
        decision: input.decision,
        saveDirectory: input.saveDirectory,
      })
      if (result !== true) {
        rememberAnswerFailure(input.requestId, typeof result === "object" && result !== null ? result.reason : "not_delivered")
        return false
      }
      answerFailures.delete(input.requestId)
      const entry = project(input.workspaceId)
      entry.answered.add(input.requestId)
      publish(entry, entry.requests)
      return true
    },
    readAnswerFailure: (requestId) => answerFailures.get(requestId) ?? null,
  }
}

/**
 * #198 (13 Oct 2026): what a browser question shows about its time, and what a
 * late answer says.
 *
 * A question the agent's run asks has no deadline any more: it waits until it
 * is answered or the run ends, like the harnesses' own prompts, and its
 * `expiresAt` is null. Only a question no run can end keeps a deadline, and
 * then the row says "Expires in 1:59", and "expired" once it has passed,
 * instead of vanishing two minutes later with no word. An answer that arrives
 * after the question stopped waiting says which way it ended.
 */
export type CodevalancheBrowserConsentDeadline =
  | { readonly kind: "none" }
  | { readonly kind: "counting"; readonly remainingMs: number }
  | { readonly kind: "expired" }

export function readCodevalancheBrowserConsentDeadline(
  expiresAt: string | null | undefined,
  nowMs: number,
): CodevalancheBrowserConsentDeadline {
  if (!expiresAt) return { kind: "none" }
  const deadlineMs = Date.parse(expiresAt)
  if (!Number.isFinite(deadlineMs)) return { kind: "none" }
  const remainingMs = deadlineMs - nowMs
  return remainingMs > 0 ? { kind: "counting", remainingMs } : { kind: "expired" }
}

/** "1:59": whole seconds rounded up, so the last second reads 0:01, never 0:00. */
export function formatCodevalancheBrowserConsentRemaining(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1_000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

const BROWSER_CONSENT_ANSWER_FAILURE_KEYS = {
  expired: "studio.approval.consentExpired",
  run_ended: "studio.approval.consentRunEnded",
  not_waiting: "studio.approval.consentNoLongerWaiting",
  not_remembered: "studio.approval.consentNotRemembered",
  not_delivered: "studio.remaining.browserConsentAnswerFailed",
} as const satisfies Readonly<Record<CodevalancheDesktopBrowserConsentAnswerFailure, CodevalancheStudioLocaleKey>>

/** The sentence for an answer that did not arrive; an unknown cause reads as "not delivered". */
export function describeCodevalancheBrowserConsentAnswerFailure(
  failure: CodevalancheDesktopBrowserConsentAnswerFailure | null | undefined,
): (typeof BROWSER_CONSENT_ANSWER_FAILURE_KEYS)[CodevalancheDesktopBrowserConsentAnswerFailure] {
  return BROWSER_CONSENT_ANSWER_FAILURE_KEYS[failure ?? "not_delivered"]
}
