import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { isAgentChatRunAnswerMissingFromTranscript } from "./agentChatInterruptedRunHydration.ts"
import { readAgentChatKeptSettledTurnRunIds, readAgentChatKeptTurnRunIds } from "./agentChatRunLifecycleEntries.ts"

/**
 * Lot E — E4 (Q103): A STOPPED TURN IS READ FROM THE SERVER UNTIL IT IS ON
 * SCREEN.
 *
 * Measured on the installed 0.2.7823 (25 Sep 2026, run `run_364bde6bba…`,
 * trace: `cancel.interrupt_requested` 15:49:11.064Z, `child.exited` 11.211Z,
 * `fail` 11.520Z): the person pressed Stop after a minute of work, and the
 * turn became a bare "Canceled 0s" row -- no messages, no steps, no "The run
 * was stopped." -- while the server had written the stopped turn in full. It
 * stayed bare after switching conversations and back, and came back only when
 * the NEXT run in that conversation ended and refreshed the page.
 *
 * WHY. The server writes a stopped turn when the run ENDS, a moment after the
 * Stop was accepted. The one read of the conversation a run's end gets
 * (`agentChatSettledRunRefresh.ts`) came right after the Stop -- before the
 * write -- and a re-entry is served the conversation the page already held
 * (`studioConversationResource.ts` keys it by the revision the sidebar
 * reports, and the sidebar had not moved either). Nothing asked again.
 *
 * WHAT READS IT NOW. While a stopped turn of this conversation is shown -- its
 * run's state says `cancelled`, or the turn this view stopped is on screen
 * from its own copy -- and the page's transcript does not hold the server's
 * copy of it (the `agent` entry whose `relatedId` is the run), the
 * conversation is read again, with the run history beside it (the history
 * carries the "Worked for … · N steps" line). The server's copy then takes the
 * place of the local one by run identity.
 *
 * Bounded, and nothing at rest:
 *  - at most `AGENT_CHAT_SETTLED_RUN_TRANSCRIPT_MAX_READS` reads per visit, the
 *    first one at once when the run's state already says it ended (else after
 *    `AGENT_CHAT_STOPPED_TURN_FIRST_READ_DELAY_MS`, the time a stopped run takes
 *    to end and be written), then one every
 *    `AGENT_CHAT_SETTLED_RUN_TRANSCRIPT_REREAD_MS` (the Studio's I/O floor,
 *    tests/gate/codevalanche-studio-poll-intervals.test.mts);
 *  - it stops as soon as the server's copy is on screen, when the conversation
 *    or the run on screen changes, and when the view goes away (`cancel`);
 *  - a VISIT is one stay in the conversation: leaving and coming back is a new
 *    visit, and it reads again (the page may still hold the old copy).
 *
 * The first read of the visit that saw the Stop is the run's own end refresh
 * (keyed by the run id, so it merges with the one the run's end asks for);
 * every other read has a key of its own.
 *
 * Lot fidelity F-C (9 Oct 2026): the same holds for a turn whose run ENDED
 * while the view followed it -- finished with its answer, or interrupted --
 * which the view now keeps as it was read (`buildAgentChatKeptTurnAssistantEntryId`)
 * instead of dropping it for a read that could come before the server wrote
 * the turn (the server persists the transcript after `run.finished`). Such a
 * turn is kept only once its run has ended, so its first read is at once.
 */
const AGENT_CHAT_SETTLED_RUN_TRANSCRIPT_REREAD_MS = 5_000
const AGENT_CHAT_SETTLED_RUN_TRANSCRIPT_MAX_READS = 3
/** Measured above: the run ended 0.46 s after the Stop was accepted; the write follows the end. */
const AGENT_CHAT_STOPPED_TURN_FIRST_READ_DELAY_MS = 2_000

type AgentChatSettledRunTranscriptObservation = {
  readonly conversationKey: string
  readonly projection: Pick<CodevalancheAgentStudioProjection, "runId" | "status" | "nativeRunStatus"> | null | undefined
  /** The page's transcript: the server's entries for this conversation. */
  readonly serverEntries: ReadonlyArray<{ readonly kind: string; readonly relatedId?: string | null }> | null | undefined
  /** This conversation's local entries: a turn this view stopped is kept there until the server's copy arrives. */
  readonly localEntries?: ReadonlyArray<{ readonly id: string; readonly role: string; readonly runId?: string | null; readonly createdAt?: string }> | null
}

export type AgentChatSettledRunTranscriptReader = {
  observe(observation: AgentChatSettledRunTranscriptObservation): void
  /** The view is going away: nothing scheduled may read after it. */
  cancel(): void
}

/** The key one read of a stopped run's turn is merged on (see `agentChatSettledRunRefresh.ts`). */
function buildAgentChatSettledRunTranscriptReadKey(runId: string, visit: number, read: number): string {
  const id = runId.trim()
  return visit === 1 && read === 1 ? id : `settled-transcript:${id}:${visit}:${read}`
}

/**
 * The stopped run this conversation shows without the server's copy: the run
 * whose state says `cancelled`, else the newest turn this view stopped itself
 * whose server copy has not been on screen yet (`wasOnScreen`: a kept copy stays
 * in the conversation's local entries after its server copy arrived, and a long
 * conversation's page, bounded to its newest entries, can later leave the server
 * copy out -- that is not a stopped turn waiting to be read). Null when there is
 * nothing to read.
 */
export function selectAgentChatStoppedRunToRead(
  observation: AgentChatSettledRunTranscriptObservation,
  wasOnScreen: (runId: string) => boolean = () => false,
): {
  runId: string
  ended: boolean
} | null {
  const projection = observation.projection
  const projectedRunId = projection?.runId?.trim() || ""
  const status = readCodevalancheAgentStudioLifecycleStatus(projection)
  if (
    projectedRunId
    && status === "cancelled"
    && isAgentChatRunAnswerMissingFromTranscript({ runId: projectedRunId, entries: observation.serverEntries })
  ) {
    return { runId: projectedRunId, ended: true }
  }
  const localEntries = observation.localEntries ?? []
  const kept = readAgentChatKeptTurnRunIds(localEntries)
  const keptAfterEnd = new Set(readAgentChatKeptSettledTurnRunIds(localEntries))
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const runId = kept[index]!
    if (wasOnScreen(runId)) continue
    if (isAgentChatRunAnswerMissingFromTranscript({ runId, entries: observation.serverEntries })) {
      return {
        runId,
        ended: keptAfterEnd.has(runId) || (runId === projectedRunId && isAgentChatSettledProjectionStatus(status)),
      }
    }
  }
  return null
}

/** The run is over on the server, so its turn is written (`terminal` in the one status table). */
function isAgentChatSettledProjectionStatus(status: string | null | undefined): boolean {
  return hasCodevalancheAgentRunStatusCapability(status, "terminal")
}

export function createAgentChatSettledRunTranscriptReader(input: {
  /** One read: the conversation (through the settled-run gate) and the run history. */
  request: (key: string) => void
  schedule?: (callback: () => void, delayMs: number) => unknown
  unschedule?: (handle: unknown) => void
}): AgentChatSettledRunTranscriptReader {
  const schedule = input.schedule ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
  const unschedule = input.unschedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  // Visits per conversation and run, so a re-entry reads under a key of its own.
  const visits = new Map<string, number>()
  // The kept turns whose server copy has been on screen: read no more for them.
  const onScreen = new Set<string>()
  const wasOnScreen = (runId: string) => onScreen.has(runId)
  let latest: AgentChatSettledRunTranscriptObservation | null = null
  let lastConversationKey: string | null = null
  let current: {
    conversationKey: string
    runId: string
    visit: number
    reads: number
    timer: unknown
    armed: boolean
  } | null = null

  function end() {
    if (current?.armed) unschedule(current.timer)
    current = null
  }

  function stillMissing(): boolean {
    if (!current || !latest || latest.conversationKey !== current.conversationKey) return false
    return selectAgentChatStoppedRunToRead(latest, wasOnScreen)?.runId === current.runId
  }

  function read() {
    if (!current) return
    current.armed = false
    if (!stillMissing()) {
      end()
      return
    }
    current.reads += 1
    input.request(buildAgentChatSettledRunTranscriptReadKey(current.runId, current.visit, current.reads))
    if (current.reads < AGENT_CHAT_SETTLED_RUN_TRANSCRIPT_MAX_READS) scheduleReread()
  }

  function scheduleReread() {
    if (!current) return
    const visit = current
    visit.armed = true
    visit.timer = schedule(() => {
      if (current === visit) read()
    }, AGENT_CHAT_SETTLED_RUN_TRANSCRIPT_REREAD_MS)
  }

  function scheduleFirstRead() {
    if (!current) return
    const visit = current
    visit.armed = true
    visit.timer = schedule(() => {
      if (current === visit) read()
    }, AGENT_CHAT_STOPPED_TURN_FIRST_READ_DELAY_MS)
  }

  return {
    observe(observation) {
      latest = observation
      if (lastConversationKey !== observation.conversationKey) {
        // Another conversation, or back to this one: the stay that was reading is over.
        lastConversationKey = observation.conversationKey
        end()
      }
      for (const runId of readAgentChatKeptTurnRunIds(observation.localEntries ?? [])) {
        if (!isAgentChatRunAnswerMissingFromTranscript({ runId, entries: observation.serverEntries })) onScreen.add(runId)
      }
      const target = selectAgentChatStoppedRunToRead(observation, wasOnScreen)
      if (current && current.runId !== target?.runId) end()
      if (!target) return
      if (current) {
        // The run's state now says it has ended: its first read waits no longer.
        if (target.ended && current.reads === 0 && current.armed) {
          unschedule(current.timer)
          read()
        }
        return
      }
      const visitKey = `${observation.conversationKey}\u001f${target.runId}`
      const visit = (visits.get(visitKey) ?? 0) + 1
      visits.set(visitKey, visit)
      current = { conversationKey: observation.conversationKey, runId: target.runId, visit, reads: 0, timer: null, armed: false }
      if (target.ended) read()
      else scheduleFirstRead()
    },
    cancel() {
      end()
      latest = null
    },
  }
}
