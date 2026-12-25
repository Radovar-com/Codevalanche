/**
 * How many streams the page keeps open, whatever the number of agents (23 Dec 2026).
 *
 * The browser opens at most six connections to the app. Every run started from
 * the window used to keep one for itself until it ended, on screen or not: with
 * two agents all six were taken, and a permission card, a Send or an answer
 * waited tens of seconds in the browser's own queue.
 *
 * At most five connections are held for good, so one is always free. The fixed
 * streams (notifications, running work, attention) come first. Two runs are
 * live beside them, a Coordinator and the agent opened next to it, and never
 * less than one. A run has a seat only while its conversation is on screen, the
 * one put there last first. A run without a seat goes on in the app: the
 * running-work stream says when it needs something, and its events are read by
 * their number, so none is lost and none is drawn twice.
 */
const HELD_CONNECTIONS_LIMIT = 5
const LIVE_RUNS_LIMIT = 2

type RunStreamSeatClaim = {
  seated(): boolean
  /** Its conversation is on screen, with a seat or without one. */
  onScreen(): boolean
  release(): void
}

export type RunStreamSeats = {
  /** A stream that stays open whatever is on screen. Returns its release. */
  holdFixed(): () => void
  /** What this place of the screen shows now; null once it shows nothing. */
  show(place: object, conversationKey: string | null): void
  /**
   * A run that wants to be read live. `onChange` tells each later change of its seat.
   * `writtenIn`: the key of the draft a new conversation was written in, on screen until its own is.
   * `pinned`: spoken as it arrives, so it keeps its seat wherever the person is.
   */
  claim(input: { conversationKey: string; writtenIn?: string | null; pinned?: boolean; onChange(seated: boolean): void }): RunStreamSeatClaim
}

export function createRunStreamSeats(limit = HELD_CONNECTIONS_LIMIT): RunStreamSeats {
  type SeatRequest = { conversationKey: string; writtenIn: string | null; pinned: boolean; seated: boolean; onChange(seated: boolean): void }
  const claims = new Set<SeatRequest>()
  // In the order they were put on screen, the last one last.
  const shown = new Map<object, string>()
  let fixed = 0
  let everShown = false
  let queued = false

  function rank(claim: SeatRequest): number {
    if (claim.pinned) return Infinity
    // A host that never says what is on screen (no Studio around it) keeps every run live.
    if (!everShown) return 0
    const keys = [...shown.values()]
    const own = keys.lastIndexOf(claim.conversationKey)
    if (own >= 0) claim.writtenIn = null
    return own >= 0 || claim.writtenIn === null ? own : keys.lastIndexOf(claim.writtenIn)
  }
  function assign() {
    queued = false
    const free = everShown ? Math.max(1, Math.min(LIVE_RUNS_LIMIT, limit - fixed)) : Infinity
    const wanted = [...claims].map(claim => ({ claim, rank: rank(claim) })).filter(entry => entry.rank >= 0).sort((a, b) => b.rank - a.rank)
    const seated = new Set(wanted.slice(0, free).map(entry => entry.claim))
    // Seats are given up before they are given out.
    const changed = [...claims].filter(claim => claim.seated !== seated.has(claim)).sort((a, b) => Number(b.seated) - Number(a.seated))
    for (const claim of changed) claim.seated = seated.has(claim)
    for (const claim of changed) if (claims.has(claim)) claim.onChange(claim.seated)
  }
  // One screen change (a view leaving, the next one taking its place) is one assignment.
  function assignSoon() {
    if (queued) return
    queued = true
    queueMicrotask(assign)
  }
  return {
    holdFixed() {
      fixed += 1
      assignSoon()
      let held = true
      return () => {
        if (!held) return
        held = false
        fixed -= 1
        assignSoon()
      }
    },
    show(place, conversationKey) {
      if (shown.get(place) === (conversationKey ?? undefined)) return
      shown.delete(place)
      if (conversationKey !== null) {
        shown.set(place, conversationKey)
        everShown = true
      }
      assignSoon()
    },
    claim(input) {
      const claim: SeatRequest = { conversationKey: input.conversationKey, writtenIn: input.writtenIn ?? null, pinned: input.pinned === true, seated: false, onChange: input.onChange }
      claims.add(claim)
      // A new claim answers for itself at once; it is not told what `seated` already says.
      claim.onChange = () => {}
      assign()
      claim.onChange = input.onChange
      return {
        seated: () => claim.seated,
        onScreen: () => rank(claim) >= 0,
        release() { if (claims.delete(claim)) assignSoon() },
      }
    },
  }
}
