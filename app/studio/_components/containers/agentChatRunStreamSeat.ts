import type { RunStreamSeats } from "../../../../lib/client-runtime/codevalancheRunStreamSeatPlan.ts"
import { codevalancheRunStreamSeats } from "../../../../lib/client-runtime/codevalancheRunStreamSeats.ts"
import type { CodevalancheAgentEvent } from "../../../../lib/agent/codevalancheAgentWireTypes.ts"
import type { CodevalancheAgentStudioRunEventLedger } from "../../../../lib/agent/codevalancheAgentStudioRunLedger.ts"
import type { CodevalancheProjectsActionChange } from "../../../../lib/projects/codevalancheProjectsActionChanges.ts"
import { startAgentChatWatchedRunLive } from "./agentChatWatchedRunLive.ts"
import { observeAgentChatWatchedRun } from "./agentChatWatchedRunWiring.ts"

/** With something else saying when the run changes, how long a run off screen may go unread. */
const RUN_STREAM_SEAT_QUIET_READ_MS = 15_000

/** The running-work stream, for one run: told when what the run is (not what it writes) changes. */
type WatchAgentChatRun = (runId: string, onChange: () => void) => { healthy(): boolean; release(): void }

type LiveAttachment = { stop(): void; attached: boolean }

export type AgentChatRunStreamSeat = {
  /** Aborted when the send's own stream must let its connection go (see `park` of the send). */
  park: AbortSignal
  /** After the send's stream: live again whenever the run has a seat, and `sleep` for the follow's reads. */
  follow(input: {
    runId: string
    ledger: CodevalancheAgentStudioRunEventLedger
    onEvents: (events: readonly CodevalancheAgentEvent[]) => void
    onProjectsAction: (change: CodevalancheProjectsActionChange) => void
  }): { sleep(ms: number): Promise<void>; stop(): void }
  release(): void
}

/**
 * The seat of a run this window started (23 Dec 2026, `codevalancheRunStreamSeats.ts`).
 * Off screen, the run keeps no connection: the follow reads it at each change
 * the running-work stream reports, and at a slow pace in between. Back on
 * screen, it is live again from the last event it holds.
 */
export function openAgentChatRunStreamSeat(input: {
  conversationKey: string
  writtenIn?: string | null
  pinned: boolean
  signal: AbortSignal
  watchRun: WatchAgentChatRun
  seats?: RunStreamSeats
  observe?: typeof observeAgentChatWatchedRun
}): AgentChatRunStreamSeat {
  const parking = new AbortController()
  let seatChanged = () => {}
  const claim = (input.seats ?? codevalancheRunStreamSeats).claim({
    conversationKey: input.conversationKey, writtenIn: input.writtenIn, pinned: input.pinned,
    onChange(seated) {
      if (!seated) parking.abort()
      seatChanged()
    },
  })
  if (!claim.seated()) parking.abort()
  return {
    park: parking.signal,
    follow({ runId, ledger, onEvents, onProjectsAction }) {
      // The stream just ended: the first read is due now.
      let due = true
      // One read tells most ends: a stream is opened for a run that goes on after it.
      let goesOn = false
      let wakeSleep: (() => void) | null = null
      const wake = () => { due = true; wakeSleep?.() }
      let live: LiveAttachment | null = null
      const detach = () => { live?.stop(); live = null }
      seatChanged = () => {
        if (!claim.seated() || input.signal.aborted) { detach(); return }
        if (live || !goesOn) return
        const attachment = startAgentChatWatchedRunLive({
          ledger, catchUp: async () => wake(), onEvents, onProjectionEvent: wake,
          observe: (input.observe ?? observeAgentChatWatchedRun)(runId, onProjectsAction),
        })
        const own: LiveAttachment = { stop: () => attachment.stop(), attached: true }
        live = own
        const ended = () => { own.attached = false; wake() }
        void attachment.done.then(ended, ended)
      }
      const changes = input.watchRun(runId, wake)
      return {
        async sleep(ms) {
          if (goesOn) seatChanged()
          goesOn = true
          if (!due && !input.signal.aborted) {
            // What the run writes is said by its own stream only: on screen without one, it is read at the caller's pace.
            const told = live ? live.attached : changes.healthy() && !claim.onScreen()
            await new Promise<void>(resolve => {
              const finish = () => {
                clearTimeout(timer)
                input.signal.removeEventListener("abort", finish)
                wakeSleep = null
                resolve()
              }
              const timer = setTimeout(finish, told ? Math.max(ms, RUN_STREAM_SEAT_QUIET_READ_MS) : ms)
              input.signal.addEventListener("abort", finish, { once: true })
              wakeSleep = finish
            })
          }
          due = false
        },
        stop() {
          seatChanged = () => {}
          detach()
          changes.release()
        },
      }
    },
    release: () => claim.release(),
  }
}
