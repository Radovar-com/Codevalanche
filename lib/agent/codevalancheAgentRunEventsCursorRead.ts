import type { CodevalancheAgentApiResponse } from "./codevalancheAgentApiRuntime.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheRuntimeTruth } from "./codevalancheAgentRuntimeTruth.ts"
import {
  buildCodevalancheAgentRunControlProjection,
  readCodevalancheAgentRunControlRevision,
  type CodevalancheAgentRunEventsProjection,
} from "./codevalancheAgentRunControlProjection.ts"
import {
  buildCodevalancheAgentRunEventsPage,
  readCodevalancheAgentRunEventsPageRequest,
  type CodevalancheAgentRunEventsPageRequest,
} from "./codevalancheAgentRunEventsPage.ts"

/**
 * Lot C — C7 (RC-5) / E1 (F01) / P3: THE ANSWER TO A CURSOR READ OF A RUN, given
 * its verified log and the state replayed from it (the API runtime's
 * `list_events`, which reads, validates and replays before it gets here).
 *
 * Legacy (no `page`): the state and every event after `afterSeq`; asked for the
 * `control` with nothing new, the control replaces the state. Unchanged, byte
 * for byte -- this is where `codevalancheAgentApiRuntime.ts` used to build it.
 *
 * Paged (`page`, P3): the events are a bounded page (`codevalancheAgentRunEventsPage.ts`)
 * and travel in `page` only. Only the page that reaches the head carries the
 * run's state, or its control under the F01 rule (asked for, nothing after the
 * cursor); a page behind the head carries neither, so a long catch-up is a run
 * of bounded answers -- and only that page replays the run (`readState`). The
 * page's events are already the public observation, so the answer's text pass
 * (`sanitize`) is applied to the rest of it only.
 */
export function answerCodevalancheAgentRunEventsCursorRead(input: {
  requestId: string
  runId: string | undefined
  afterSeq: number | undefined
  projection?: CodevalancheAgentRunEventsProjection
  page?: CodevalancheAgentRunEventsPageRequest
  /** The state replayed from `events`: asked for only when the answer carries it (or its control). */
  readState: () => CodevalancheAgentRunState
  events: readonly CodevalancheAgentEvent[]
  runtimeTruth?: CodevalancheRuntimeTruth
  sanitize: (response: CodevalancheAgentApiResponse) => CodevalancheAgentApiResponse
}): CodevalancheAgentApiResponse {
  const { requestId, runId, afterSeq, events, runtimeTruth, sanitize } = input
  const control = () => ({ control: buildCodevalancheAgentRunControlProjection(input.readState(), readCodevalancheAgentRunControlRevision(events)) })
  const truth = runtimeTruth ? { runtimeTruth } : {}
  if (input.page === undefined) {
    const after = events.filter((event) => event.seq > afterSeq!)
    const asControl = input.projection === "control" && after.length === 0
    return sanitize({ requestId, ok: true, runId, ...(asControl ? control() : { state: input.readState() }), events: after, ...truth })
  }
  const refuse = (error: string) => sanitize({ requestId, ok: false, runId: runId || null, error })
  const request = readCodevalancheAgentRunEventsPageRequest(input.page)
  if (!request.ok) return refuse(request.error)
  if (afterSeq === undefined) return refuse("page_requires_after_seq")
  const built = buildCodevalancheAgentRunEventsPage({ runId: runId || events[0]?.runId || "", events, afterSeq, pageSize: request.request.pageSize })
  if (!built.ok) return refuse(built.error)
  const page = built.page
  const head = !page.complete ? {} : input.projection === "control" && page.nextAfterSeq === afterSeq ? control() : { state: input.readState() }
  return { ...sanitize({ requestId, ok: true, runId, ...head, ...truth }), page }
}
