// The Studio page's heartbeat (10 Nov 2026). The ✕ did nothing on 1.1.54 and
// main.log said only that the close question was not answered: the page was
// frozen and nothing said what it was doing. Every few seconds the page now
// tells the shell what it is doing; the shell keeps the latest note and logs
// it when the beats stop, and logs the next one when they come back
// (desktop/src-tauri/src/window/page_watchdog.rs).
//
// A note is small and carries no content: the route, whether the tab is
// visible, the session state, the long tasks since the last beat, the JS heap,
// the DOM size and the test id of the last thing pressed.

export const CODEVALANCHE_STUDIO_PAGE_HEARTBEAT_EVERY_MS = 5_000

export type CodevalancheStudioPageHeartbeatNote = {
  document?: number
  route: string
  visible: boolean
  session: string | null
  beat: number
  sinceLastBeatMs: number
  longTasks: number
  longTaskMaxMs: number
  longTaskTotalMs: number
  heapMb: number | null
  domNodes: number | null
  lastPress: { target: string; agoMs: number } | null
  /** Which voice read each reply since the last beat (oldest first, at most 10). */
  voiceReads?: CodevalancheStudioVoiceRead[]
}

/**
 * One reply read aloud: by the natural voice, the Windows (system) voice, or the browser's; "none": left unread.
 * Or `turn`: how long each step of a hands-free turn took, in ms after the person stopped speaking, sent with the
 * reply's first sound (`CodevalancheVoiceTurnTimes`). Or `ownVoice`: how a comparison of the voice heard with the
 * person's went (`codevalancheVoiceModeOwnVoice.ts`). All ride the same list, which the shell logs as it is.
 */
export type CodevalancheStudioVoiceRead = {
  voice: "natural" | "system" | "browser" | "none"
  /** The text's length when known up front (a streamed reply's is not). */
  chars: number | null
  /** Why it did not go to the natural voice, when it did not. */
  reason?: string
} | { turn: Readonly<Record<string, number | null>> } | { ownVoice: Readonly<Record<string, number | null>> }

const VOICE_READS_LIMIT = 10
const REASON_LIMIT = 160
let voiceReadListener: ((read: CodevalancheStudioVoiceRead) => void) | null = null

/** Voice playback says which voice reads a reply; the mounted heartbeat carries it to main.log. */
export function reportCodevalancheStudioVoiceRead(read: Extract<CodevalancheStudioVoiceRead, { voice: string }>): void {
  try {
    voiceReadListener?.({ voice: read.voice, chars: read.chars, ...(read.reason ? { reason: read.reason.slice(0, REASON_LIMIT) } : {}) })
  } catch {
    // A witness, never a reason for the voice to fail.
  }
}

/** Voice mode says how long a turn's steps took; numbers only, never words. */
export function reportCodevalancheStudioVoiceTurn(times: Readonly<Record<string, number | null>>): void {
  try {
    const turn: Record<string, number | null> = {}
    for (const [step, ms] of Object.entries(times)) turn[step] = typeof ms === "number" && Number.isFinite(ms) ? Math.round(ms) : null
    voiceReadListener?.({ turn })
  } catch {
    // A witness, never a reason for the voice to fail.
  }
}

/** Voice mode says how a voice comparison went (which way, how alike, on how much speech); numbers only. */
export function reportCodevalancheStudioOwnVoice(numbers: Readonly<Record<string, number | null>>): void {
  try {
    const ownVoice: Record<string, number | null> = {}
    for (const [name, value] of Object.entries(numbers)) ownVoice[name] = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null
    voiceReadListener?.({ ownVoice })
  } catch {
    // A witness, never a reason for the voice to fail.
  }
}

/** The heartbeat's listener for voice reads; returns its removal. */
export function listenCodevalancheStudioVoiceReads(listener: (read: CodevalancheStudioVoiceRead) => void): () => void {
  voiceReadListener = listener
  return () => { if (voiceReadListener === listener) voiceReadListener = null }
}

export type CodevalancheStudioPageHeartbeatEnvironment = {
  now: () => number
  route: () => string
  visible: () => boolean
  session: () => string | null
  heapBytes: () => number | null
  domNodes: () => number | null
}

/** What happened in the page between two beats. */
export type CodevalancheStudioPageHeartbeat = {
  onLongTask: (durationMs: number) => void
  onPress: (target: string) => void
  onVoiceRead: (read: CodevalancheStudioVoiceRead) => void
  /** The note for this beat; the long-task tally starts over after it. */
  note: () => CodevalancheStudioPageHeartbeatNote
}

const TARGET_LIMIT = 80

export function createCodevalancheStudioPageHeartbeat(
  environment: CodevalancheStudioPageHeartbeatEnvironment,
): CodevalancheStudioPageHeartbeat {
  let beat = 0
  let lastBeatAt = environment.now()
  let longTasks = 0
  let longTaskMaxMs = 0
  let longTaskTotalMs = 0
  let lastPress: { target: string; at: number } | null = null
  let voiceReads: CodevalancheStudioVoiceRead[] = []
  return {
    onVoiceRead(read) {
      voiceReads = [...voiceReads, read].slice(-VOICE_READS_LIMIT)
    },
    onLongTask(durationMs) {
      if (!Number.isFinite(durationMs) || durationMs < 0) return
      longTasks += 1
      longTaskMaxMs = Math.max(longTaskMaxMs, durationMs)
      longTaskTotalMs += durationMs
    },
    onPress(target) {
      lastPress = { target: target.slice(0, TARGET_LIMIT), at: environment.now() }
    },
    note() {
      const now = environment.now()
      const heap = environment.heapBytes()
      const note: CodevalancheStudioPageHeartbeatNote = {
        route: environment.route().slice(0, 200),
        visible: environment.visible(),
        session: environment.session(),
        beat: ++beat,
        sinceLastBeatMs: Math.round(now - lastBeatAt),
        longTasks,
        longTaskMaxMs: Math.round(longTaskMaxMs),
        longTaskTotalMs: Math.round(longTaskTotalMs),
        heapMb: heap === null ? null : Math.round(heap / 1_048_576),
        domNodes: environment.domNodes(),
        lastPress: lastPress ? { target: lastPress.target, agoMs: Math.round(now - lastPress.at) } : null,
        ...(voiceReads.length ? { voiceReads } : {}),
      }
      voiceReads = []
      lastBeatAt = now
      longTasks = 0
      longTaskMaxMs = 0
      longTaskTotalMs = 0
      return note
    },
  }
}

/** The name of what was pressed: the nearest test id, else the tag. Never its text. */
export function describeCodevalancheStudioPressTarget(target: unknown): string {
  const element = target as { closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null; tagName?: unknown } | null
  if (!element || typeof element.closest !== "function") return "unknown"
  const named = element.closest("[data-testid]")?.getAttribute("data-testid")
  if (named) return named
  return typeof element.tagName === "string" ? element.tagName.toLowerCase() : "unknown"
}

type CodevalancheDesktopPageHeartbeatGlobal = {
  codevalancheDesktop?: { windowControls?: { pageHeartbeat?: unknown } }
}

/** The shell's door for the beat, or `null` (a browser tab, or an older shell). */
export function readCodevalancheDesktopPageHeartbeat(
  globalLike: CodevalancheDesktopPageHeartbeatGlobal = globalThis as CodevalancheDesktopPageHeartbeatGlobal,
): ((note: CodevalancheStudioPageHeartbeatNote | { stopped: true } | { mounted: true } | CodevalancheStudioUpdateHealthWord) => unknown) | null {
  const door = globalLike?.codevalancheDesktop?.windowControls?.pageHeartbeat
  return typeof door === "function" ? (door as (note: CodevalancheStudioPageHeartbeatNote | { stopped: true } | { mounted: true } | CodevalancheStudioUpdateHealthWord) => unknown) : null
}

/** The two words of the update's health check (page_watchdog.rs). */
type CodevalancheStudioUpdateHealthWord =
  | { studioReady: true; document: number | null }
  | { awaitingChoice: true; document: number | null }

/**
 * The shell's answer to `studioReady`: `written` (the healthy marker is on
 * disk), `not-watched` (no update to confirm), `replaced` (this document is
 * not the current one) end the conversation; `retry` (the disk refused) and
 * `pending` (the shell has not named this document yet) ask again later.
 */
type StudioReadyAnswer = "written" | "not-watched" | "replaced" | "retry" | "pending"
const STUDIO_READY_SETTLED: ReadonlySet<StudioReadyAnswer> = new Set(["written", "not-watched", "replaced"])
const STUDIO_READY_RETRY_MAX_MS = 30_000
/** A bridge that never answers is a lost answer, asked again (audit 4 Dec 2026). */
const STUDIO_READY_ANSWER_MS = 10_000

function answerWithin<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("studio_ready_no_answer")), ms)
  })
  return Promise.race([answer, late]).finally(() => clearTimeout(timer))
}

let studioReady: Promise<StudioReadyAnswer> | null = null
/**
 * This document is about to be replaced (the Guest choice reloads it). Its word
 * would prove a document the person will never use: if the next one fails, the
 * update must still be recoverable (Astra's reverification, 4 Dec 2026).
 */
let documentLeaving = false

export function markCodevalancheStudioDocumentLeaving(): void {
  documentLeaving = true
}

/**
 * The page tells the shell that STUDIO is usable. This, not the mount below,
 * is what proves an update healthy (Astra's review, 3 Dec 2026): the welcome
 * screen and the document the Guest choice is about to reload mount too.
 *
 * The word names the document the shell gave this page
 * (`__codevalancheStudioDocument`, set when the document finished loading), so
 * a late word from a replaced document proves nothing. One conversation per
 * document, at most one request in flight: a refused or lost request, a disk
 * that refused the marker, or a document the shell has not named yet is asked
 * again with a growing pause until the shell gives a final answer.
 */
export function reportCodevalancheStudioReady(
  globalLike: CodevalancheDesktopPageHeartbeatGlobal = globalThis as CodevalancheDesktopPageHeartbeatGlobal,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  answerMs: number = STUDIO_READY_ANSWER_MS,
): Promise<StudioReadyAnswer> | null {
  const door = readCodevalancheDesktopPageHeartbeat(globalLike)
  if (!door || documentLeaving) return null
  studioReady ??= sendDocumentWord("studioReady", door, globalLike, () => !documentLeaving, wait, answerMs)
  return studioReady
}

async function sendDocumentWord(
  word: "studioReady" | "awaitingChoice",
  door: NonNullable<ReturnType<typeof readCodevalancheDesktopPageHeartbeat>>,
  globalLike: CodevalancheDesktopPageHeartbeatGlobal,
  active: () => boolean,
  wait: (ms: number) => Promise<void>,
  answerMs: number,
): Promise<StudioReadyAnswer> {
  for (let attempt = 0; active(); attempt += 1) {
    const named = (globalLike as { __codevalancheStudioDocument?: unknown }).__codevalancheStudioDocument
    let answer: StudioReadyAnswer = "retry"
    try {
      const reply = await answerWithin(
        Promise.resolve(door(word === "studioReady"
          ? { studioReady: true, document: typeof named === "number" ? named : null }
          : { awaitingChoice: true, document: typeof named === "number" ? named : null })),
        answerMs,
      ) as { health?: unknown } | null
      if (typeof reply?.health === "string" && ["written", "not-watched", "replaced", "retry", "pending"].includes(reply.health)) {
        answer = reply.health as StudioReadyAnswer
      }
    } catch {
      // A refused or lost request is asked again.
      answer = "retry"
    }
    if (STUDIO_READY_SETTLED.has(answer)) return answer
    await wait(Math.min(STUDIO_READY_RETRY_MAX_MS, 500 * 2 ** Math.min(attempt, 6)))
  }
  return "replaced"
}

/**
 * The start screen with no project open is Studio too (audit 4 Dec 2026): a
 * Guest typing there keeps the redirect into the chat panel waiting, and with
 * no Tasks home there is no redirect at all, so the composer's proof never
 * comes. A gesture on the revealed, interactive start screen proves it.
 * A deep link to something missing is not the start screen.
 */
export function startScreenProvesStudio(input: {
  missingIdentity: boolean
  startScreenInUse: boolean
  /** The Welcome has decided and is not over the start screen. */
  welcomeSettledAway: boolean
  surfaceUsable: boolean
}): boolean {
  if (input.missingIdentity || !input.welcomeSettledAway || !input.surfaceUsable) return false
  return input.startScreenInUse
}

/** Test seam: a new document. */
export function resetCodevalancheStudioReadyForTests(): void {
  studioReady = null
  documentLeaving = false
}

/**
 * The Welcome is on screen, waiting for the person's choice (Guest or sign in).
 * A start that ends here was not a failed start of the update.
 */
export function reportCodevalancheStudioAwaitingChoice(
  globalLike: CodevalancheDesktopPageHeartbeatGlobal = globalThis as CodevalancheDesktopPageHeartbeatGlobal,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  answerMs: number = STUDIO_READY_ANSWER_MS,
): () => void {
  const door = readCodevalancheDesktopPageHeartbeat(globalLike)
  let shown = true
  if (door && !documentLeaving) void sendDocumentWord("awaitingChoice", door, globalLike, () => shown && !documentLeaving, wait, answerMs)
  return () => { shown = false }
}

/**
 * The page tells the shell that its code runs, once, from the Studio chrome's
 * first effect (27 Nov 2026: a document loaded and never ran, and the shell
 * could not tell). Not a beat: the shell watches for freezing only once the
 * heartbeat itself has mounted.
 */
export function reportCodevalancheStudioPageMounted(
  globalLike: CodevalancheDesktopPageHeartbeatGlobal = globalThis as CodevalancheDesktopPageHeartbeatGlobal,
): void {
  const door = readCodevalancheDesktopPageHeartbeat(globalLike)
  if (!door) return
  try {
    void Promise.resolve(door({ mounted: true })).catch(() => undefined)
  } catch {
    // A witness, never a reason to fail.
  }
}
