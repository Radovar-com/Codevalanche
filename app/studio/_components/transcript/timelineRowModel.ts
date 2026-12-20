// Pure derivation of the transcript's render list: (events, state) -> rows.
//
// The transcript's shape is decided here and nowhere else, so what a long
// session renders can be tested without mounting a renderer. Nothing in this
// module reads a clock, a DOM node or a store.
//
// The load-bearing property is ROW IDENTITY STABILITY: re-deriving after an
// event is appended must leave every existing row's key byte-identical. Keys are
// therefore derived from the event's own identity and NEVER from its index in
// the array -- an index-derived key silently re-keys the whole list whenever
// anything is prepended or filtered, which makes React discard and rebuild every
// row (losing scroll position, selection and expansion state in the process).
//
// Origin presentation lives here rather than in a module of its own because
// this is where it has both a producer (the event) and a consumer (the row). An
// origin is only ever reported from data that was actually supplied: an event
// that does not carry one produces no label, never a guessed one.

import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import type { TranscriptRowKind, TranscriptRowOutcome } from "./toolCallGrouping.ts"

export const TRANSCRIPT_ROW_KEY_PREFIX = "transcript-row:"

/**
 * Prefix for a key that names a SURFACE as well as an event.
 *
 * It is a different prefix rather than an extra segment on the shared one so
 * that a scoped key and an unscoped key can never spell the same string: the two
 * forms diverge on the character right after "transcript-row", before any
 * caller-supplied text is reached. With a shared prefix an event id that happens
 * to contain the separator would let surface "a" + event "b" collide with the
 * unscoped event "a:b".
 */
const TRANSCRIPT_ROW_KEY_SURFACE_PREFIX = "transcript-row@"

/**
 * Raw origin as an adapter received it. Every field is optional because upstream
 * transports genuinely omit them; that is the case this model exists to handle
 * without inventing an answer.
 */
interface TranscriptOriginInput {
  readonly taskId?: string | null
  readonly agentName?: string | null
  /**
   * The source task's own title, when the server could look it up (a forked
   * conversation names the one it was forked from). Measured on 0.2.6481,
   * 2026-09-04: without it every copied row read "From task cwc_example-…",
   * an internal id the user has never seen anywhere else.
   */
  readonly taskTitle?: string | null
  /** Server-derived runtime provider for this event, if it is known. */
  readonly providerId?: string | null
}

/**
 * A resolved origin. Only ever constructed when a real task identity was
 * supplied, so the presence of this object is itself the evidence that the label
 * is not fabricated.
 */
interface TranscriptOrigin {
  readonly taskId: string
  readonly agentName: string | null
  readonly taskTitle?: string
  readonly providerId?: string
  readonly label: string
}

export interface TranscriptEvent {
  readonly id: string
  readonly kind: TranscriptRowKind
  readonly outcome?: TranscriptRowOutcome
  readonly label?: string | null
  readonly origin?: TranscriptOriginInput | null
}

export interface TranscriptDerivationState {
  /** The event currently streaming, if any. Affects presentation, never identity. */
  readonly streamingEventId?: string | null
  /**
   * The task this transcript belongs to. When it is unknown, no origin label is
   * ever produced: without it we cannot tell "from another task" from "from this
   * task". A wrong attribution is worse than a missing one, so the resolver
   * suppresses all labels when this identity is unavailable.
   */
  readonly currentTaskId?: string | null
  /**
   * The transcript INSTANCE these rows are being derived for.
   *
   * Supplied by every surface that can appear more than once (the chat
   * transcript, the prompt rail). Omitted by a surface that is singular by
   * construction, such as the activity ledger, whose keys therefore keep the
   * unscoped form.
   */
  readonly surfaceId?: string | null
}

export interface TranscriptTimelineRow {
  /** Stable across re-derivation. Safe to use as a React key. */
  readonly key: string
  readonly eventId: string
  readonly kind: TranscriptRowKind
  readonly outcome: TranscriptRowOutcome
  readonly label: string | null
  readonly isStreaming: boolean
  /** null means "no origin to show", never "origin unknown so we guessed one". */
  readonly origin: TranscriptOrigin | null
}

/**
 * Row key for the nth occurrence of an event id.
 *
 * The first occurrence gets the bare key. Later occurrences -- a duplicate id
 * from a retrying transport -- get an ordinal suffix instead of being dropped.
 * Because occurrences are numbered in arrival order and events are appended,
 * an append can never renumber an occurrence that already exists.
 */
export function buildTranscriptRowKey(
  eventId: string,
  occurrence = 0,
  surfaceId?: string | null,
): string {
  // Sanitized the same way an anchor's surface segment is, so the surface can
  // never introduce the delimiter and rewrite where the event id begins.
  const surface = (surfaceId ?? "").trim().replace(/[^A-Za-z0-9_-]+/g, "-")
  const base = surface.length > 0
    ? `${TRANSCRIPT_ROW_KEY_SURFACE_PREFIX}${surface}:${eventId.trim()}`
    : `${TRANSCRIPT_ROW_KEY_PREFIX}${eventId.trim()}`
  return occurrence > 0 ? `${base}#${occurrence}` : base
}

/**
 * Decide whether a message carries enough origin evidence for a label.
 *
 * Returns null -- meaning "show no label" -- in every case where the answer is
 * not established by the data:
 *  - no origin supplied, or no task id in it;
 *  - the current task is unknown, so "another task" cannot be asserted;
 *  - the origin IS the current task and has no server-derived execution provider.
 */
export function resolveTranscriptOrigin(
  origin: TranscriptOriginInput | null | undefined,
  currentTaskId: string | null | undefined,
): TranscriptOrigin | null {
  const taskId = (origin?.taskId ?? "").trim()
  if (taskId.length === 0) return null

  const currentTask = (currentTaskId ?? "").trim()
  if (currentTask.length === 0) return null

  const providerId = (origin?.providerId ?? "").trim()
  const isCrossTask = currentTask !== taskId
  if (!isCrossTask && providerId.length === 0) return null

  const agentName = (origin?.agentName ?? "").trim()
  const providerLabel = providerId ? formatTranscriptProviderLabel(providerId) : null
  if (!isCrossTask && providerLabel) {
    return {
      taskId,
      agentName: agentName.length > 0 ? agentName : null,
      providerId,
      label: studioT("studio.timeline.executedWith", { provider: providerLabel }),
    }
  }
  const taskTitle = (origin?.taskTitle ?? "").trim()
  const sourceLabel = agentName.length > 0
    ? `From ${agentName}`
    : taskTitle.length > 0
      ? `From "${taskTitle}"`
      : `From task ${taskId}`
  return {
    taskId,
    agentName: agentName.length > 0 ? agentName : null,
    ...(taskTitle.length > 0 ? { taskTitle } : {}),
    ...(providerId ? { providerId } : {}),
    // Both branches say only what is known. Without a name the task id is shown
    // verbatim rather than dressed up as an agent that was never named.
    label: providerLabel ? `${sourceLabel} via ${providerLabel}` : sourceLabel,
  }
}

function formatTranscriptProviderLabel(providerId: string): string {
  switch (providerId) {
    case "anthropic-cli": return "Claude Code"
    case "creator-local": return "Codevalanche Local"
    case "openai-compatible-local": return "OpenAI-compatible local"
    case "lmstudio": return "LM Studio"
    case "zai-plan": return "Z.ai Coding Plan"
    case "zai": return "Z.ai"
    default: return providerId
  }
}

/**
 * Derive the render list.
 *
 * Events whose id is blank are dropped: a row with no identity cannot be keyed,
 * anchored or deep-linked, and giving it a positional identity would reintroduce
 * exactly the index-keying this module exists to prevent.
 */
export function deriveTranscriptRows(
  events: readonly TranscriptEvent[],
  state: TranscriptDerivationState = {},
): TranscriptTimelineRow[] {
  const occurrences = new Map<string, number>()
  const rows: TranscriptTimelineRow[] = []
  const streamingEventId = (state.streamingEventId ?? "").trim()

  for (const event of events) {
    const eventId = event.id.trim()
    if (eventId.length === 0) continue

    const occurrence = occurrences.get(eventId) ?? 0
    occurrences.set(eventId, occurrence + 1)

    const label = (event.label ?? "").trim()
    rows.push({
      key: buildTranscriptRowKey(eventId, occurrence, state.surfaceId),
      eventId,
      kind: event.kind,
      // An adapter that cannot classify an outcome must not be read as success:
      // the default keeps the row on the visible, non-collapsible side.
      outcome: event.outcome ?? "warned",
      label: label.length > 0 ? label : null,
      isStreaming: streamingEventId.length > 0 && streamingEventId === eventId,
      origin: resolveTranscriptOrigin(event.origin, state.currentTaskId),
    })
  }

  return rows
}

/**
 * Where a forked conversation's copied messages begin, as ONE divider.
 *
 * Q28 (QA night, 25 Sep 2026): after "Fork chat" every copied message carried
 * its own "From ‘<title>’" line, so a forked conversation read as a column of
 * identical captions. A fork is one event — the conversation continued from
 * another one — so it is shown once: a divider before the first copied message
 * of each contiguous run from the same source. The copied messages themselves
 * carry no caption. Origins that are NOT a fork (a message of this task that
 * ran on another provider) keep their per-message label, because that fact is
 * about the message, not about where the conversation came from.
 *
 * `dividers` maps the first copied message of a run to its source's title
 * (null when the server could not name it); `labels` is what stays per
 * message. RETIRED HERE: the per-message "From …" caption on forked rows.
 */
export type TranscriptForkPresentation = {
  readonly dividers: ReadonlyMap<string, { readonly sourceTitle: string | null }>
  readonly labels: ReadonlyMap<string, string>
}

export function planTranscriptForkPresentation(
  rows: readonly TranscriptTimelineRow[],
  currentTaskId: string | null | undefined,
): TranscriptForkPresentation {
  const current = (currentTaskId ?? "").trim()
  const dividers = new Map<string, { readonly sourceTitle: string | null }>()
  const labels = new Map<string, string>()
  let previousForkSource: string | null = null
  for (const row of rows) {
    const origin = row.origin
    const isFork = origin !== null && current.length > 0 && origin.taskId !== current
    if (!isFork) {
      previousForkSource = null
      if (origin) labels.set(row.eventId, origin.label)
      continue
    }
    if (origin.taskId !== previousForkSource) {
      dividers.set(row.eventId, { sourceTitle: origin.taskTitle ?? null })
    }
    previousForkSource = origin.taskId
  }
  return { dividers, labels }
}

/**
 * The keys of a derived list, in order. Used by the tests that pin identity
 * stability -- the claim is checked against the derivation's real output rather
 * than against the intent stated in this comment.
 */
export function listTranscriptRowKeys(
  rows: readonly TranscriptTimelineRow[],
): string[] {
  return rows.map((row) => row.key)
}
