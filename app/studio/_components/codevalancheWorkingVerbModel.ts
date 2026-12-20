// Relative on purpose: the node test runner resolves this module directly, where the "@/" alias does not exist.
import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioLocaleKey,
} from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheStudioAgentLiveStatus } from "./runningAgentProgressModel.ts"

/**
 * The playful word the live status line wears while a run says only THAT it is
 * working -- "Pondering…", "Chibzuiesc…" -- never WHAT it is doing.
 *
 * WHEN. Only in the general state: thinking, working or responding with nothing
 * more concrete on the line. "Running a command: rg -n …", "Editing a file: …",
 * an approval, a cancel, a start or a failure keep their exact words (item 3,
 * owner 7 Oct 2026: the line says what the run does). A playful word in their
 * place would hide the one fact the line exists to give.
 *
 * WHICH. One word per STRETCH of general state, chosen when the stretch starts
 * and kept until the next concrete step. The word is a pure function of the run
 * and the stretch's index: no `Math.random`, no clock. A re-render, a remount,
 * the server render, and a reload that can read back how many steps the run
 * took, all draw the same word for the same stretch. Each run walks its own
 * shuffle of the list, so a new stretch never draws the word just shown.
 *
 * WHERE THE WORDS LIVE. In the bundles, like every word on screen
 * (`studio.liveStatus.workingVerb.01` … `.24`). Each language has its own list,
 * written in that language rather than translated from the English one; the
 * count is the same everywhere because the inventory is one list of keys.
 *
 * WHAT A SCREEN READER HEARS. Never this word. It changes every stretch and says
 * nothing the plain label ("Working · 7s") does not, so the component keeps the
 * plain label as the accessible text and hides the word.
 */
export const CODEVALANCHE_WORKING_VERB_KEYS = [
  "studio.liveStatus.workingVerb.01",
  "studio.liveStatus.workingVerb.02",
  "studio.liveStatus.workingVerb.03",
  "studio.liveStatus.workingVerb.04",
  "studio.liveStatus.workingVerb.05",
  "studio.liveStatus.workingVerb.06",
  "studio.liveStatus.workingVerb.07",
  "studio.liveStatus.workingVerb.08",
  "studio.liveStatus.workingVerb.09",
  "studio.liveStatus.workingVerb.10",
  "studio.liveStatus.workingVerb.11",
  "studio.liveStatus.workingVerb.12",
  "studio.liveStatus.workingVerb.13",
  "studio.liveStatus.workingVerb.14",
  "studio.liveStatus.workingVerb.15",
  "studio.liveStatus.workingVerb.16",
  "studio.liveStatus.workingVerb.17",
  "studio.liveStatus.workingVerb.18",
  "studio.liveStatus.workingVerb.19",
  "studio.liveStatus.workingVerb.20",
  "studio.liveStatus.workingVerb.21",
  "studio.liveStatus.workingVerb.22",
  "studio.liveStatus.workingVerb.23",
  "studio.liveStatus.workingVerb.24",
] as const satisfies readonly CodevalancheStudioLocaleKey[]

/** The stored English live tokens that say only that a run works (`codevalancheLiveStatusLabels.ts`). */
const GENERAL_WORKING_LABELS: ReadonlySet<string> = new Set(["Working", "Running desktop agent", "Thinking", "Responding"])
const GENERAL_WORKING_STATUSES: ReadonlySet<CodevalancheStudioAgentLiveStatus> = new Set(["thinking", "responding"])

export type CodevalancheWorkingVerbStateInput = {
  /** The message's live status, when the caller has one. Anything but thinking or responding is concrete. */
  readonly status?: CodevalancheStudioAgentLiveStatus | null
  /** The stored English live label ("Working", "Starting desktop agent"). Empty means none. */
  readonly label?: string | null
  /** What the line already says the run is doing, in the reader's words. Any text is concrete. */
  readonly activity?: string | null
}

/**
 * True only when the line would say nothing more than "working". A label this
 * file does not list is a concrete phase or the harness's own words, and stays
 * as it is: a playful word never replaces text it was not told is generic.
 */
export function isCodevalancheGeneralWorkingState(input: CodevalancheWorkingVerbStateInput): boolean {
  if (input.activity?.trim()) return false
  if (input.status && !GENERAL_WORKING_STATUSES.has(input.status)) return false
  const label = (input.label ?? "").trim().replace(/(?:\.+|…)$/u, "")
  return label === "" || GENERAL_WORKING_LABELS.has(label)
}

/**
 * The run a live or plan line belongs to, read from its part id (`live:<runId>`,
 * `plan:<runId>`, `codevalancheResponseTimelineModel.ts`). `null` for the line of
 * a run that has no id yet (`live:current`).
 */
export function readCodevalancheWorkingVerbRunId(partId: string): string | null {
  const runId = /^(?:live|plan):(.+)$/u.exec(partId)?.[1] ?? ""
  return runId && runId !== "current" ? runId : null
}

// FNV-1a -- tiny, stable, and the same on the server and in every browser.
function hashCodevalancheWorkingVerbSeed(seed: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

// mulberry32: a few lines of deterministic noise for the shuffle, seeded by the run.
function createCodevalancheWorkingVerbRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), state | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * The order a run draws its words in: a Fisher-Yates shuffle seeded by the run.
 * A permutation, so every word comes up once before any comes up twice, and two
 * stretches fewer than `count` apart never draw the same word.
 */
export function orderCodevalancheWorkingVerbs(
  runKey: string,
  count: number = CODEVALANCHE_WORKING_VERB_KEYS.length,
): readonly number[] {
  const order = Array.from({ length: Math.max(1, Math.floor(count)) }, (_, index) => index)
  const random = createCodevalancheWorkingVerbRandom(hashCodevalancheWorkingVerbSeed(runKey))
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    const held = order[index]!
    order[index] = order[swap]!
    order[swap] = held
  }
  return order
}

/** Which word -- an index into `CODEVALANCHE_WORKING_VERB_KEYS` -- a run's stretch draws. */
export function pickCodevalancheWorkingVerbSlot(
  runKey: string,
  stretchIndex: number,
  count: number = CODEVALANCHE_WORKING_VERB_KEYS.length,
): number {
  const order = orderCodevalancheWorkingVerbs(runKey, count)
  return order[readCodevalancheWorkingVerbCount(stretchIndex) % order.length]!
}

/** The word itself, in the reader's language. */
export function resolveCodevalancheWorkingVerb(
  input: { readonly runKey: string; readonly stretchIndex: number },
  translate: (key: CodevalancheStudioLocaleKey) => string = studioT,
): string {
  return translate(CODEVALANCHE_WORKING_VERB_KEYS[pickCodevalancheWorkingVerbSlot(input.runKey, input.stretchIndex)]!)
}

/**
 * Where a line is in its run's sequence of general stretches. `index` is the
 * stretch shown now, or the last one; `shown` says whether this mount drew it
 * (a line that mounts in the middle of a step has drawn none yet).
 */
export type CodevalancheWorkingVerbStretch = {
  readonly runKey: string
  readonly general: boolean
  readonly index: number
  readonly shown: boolean
}

export type CodevalancheWorkingVerbStretchInput = {
  readonly runKey: string
  /** The line says only that the run works (`isCodevalancheGeneralWorkingState`). */
  readonly general: boolean
  /**
   * A count that survives a remount and a reload and only grows while the run
   * works: the steps the run has taken. `null` while it is unknown. A stretch's
   * index is never below it, which is how a reload finds the stretch it was in.
   */
  readonly anchor: number | null
}

/**
 * The stretch a fresh mount starts from. In a general stretch, the steps taken
 * so far ARE its index; in the middle of a step, the next stretch starts at
 * least there.
 */
export function initialCodevalancheWorkingVerbStretch(input: CodevalancheWorkingVerbStretchInput): CodevalancheWorkingVerbStretch {
  const anchor = readCodevalancheWorkingVerbCount(input.anchor)
  return input.general
    ? { runKey: input.runKey, general: true, index: anchor, shown: true }
    : { runKey: input.runKey, general: false, index: anchor - 1, shown: false }
}

/**
 * The stretch tracker as a pure transition: the hook is a few lines of React
 * around it, and a sequence (a step, a stretch, a step, a reload) is testable
 * without a renderer. Returns the SAME object when nothing changes, so the
 * caller's identity check is enough to avoid a render loop.
 */
export function nextCodevalancheWorkingVerbStretch(
  stretch: CodevalancheWorkingVerbStretch,
  input: CodevalancheWorkingVerbStretchInput,
): CodevalancheWorkingVerbStretch {
  if (stretch.runKey !== input.runKey) return initialCodevalancheWorkingVerbStretch(input)
  if (!input.general) return stretch.general ? { ...stretch, general: false } : stretch
  const anchor = readCodevalancheWorkingVerbCount(input.anchor)
  if (!stretch.general) {
    // A new stretch: past the last one, never below the steps taken, and never
    // the word just shown (a gap of a whole lap of the shuffle would repeat it).
    let index = Math.max(stretch.index + 1, anchor)
    if (stretch.shown && pickCodevalancheWorkingVerbSlot(input.runKey, index) === pickCodevalancheWorkingVerbSlot(input.runKey, stretch.index)) {
      index += 1
    }
    return { runKey: input.runKey, general: true, index, shown: true }
  }
  // The same stretch keeps its word -- unless the count it is anchored to
  // arrives late, as after a reload, before the run's steps were read back.
  return anchor > stretch.index ? { ...stretch, index: anchor } : stretch
}

function readCodevalancheWorkingVerbCount(value: number | null): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}
