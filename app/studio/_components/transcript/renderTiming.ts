/**
 * Opt-in render-cost accounting for the transcript (Lot 3, step 7).
 *
 * The plan forbids reducing the deferred transcript mount until the real cost
 * has been shown to fall, and it asks for that cost split into Markdown,
 * syntax highlighting and diff rendering. A production bundle is minified, so
 * a CPU profile cannot name those branches; this module is the seam that can.
 *
 * THREE PROPERTIES ARE DELIBERATE.
 *
 * 1. It is inert unless a sink is installed. No sink means no clock read, no
 *    allocation and no bookkeeping — `measure…` simply calls the computation.
 *    The measurement harness installs the sink on the `globalThis` key below
 *    before any application script runs, which is why nothing here imports
 *    anything and nothing exports a switch a product code path could flip.
 * 2. The sink is plain data. The harness reads and clears `buckets` itself, so
 *    the measured page needs no extra API surface, and the same structure is
 *    what the node fossils assert against.
 * 3. Nested branches are reported, not silently folded. The highlighter runs
 *    INSIDE the Markdown subtree, so `summarize…` publishes the subtree, the
 *    highlighter and the subtraction of one from the other separately. Adding
 *    the two raw numbers would double-count the same milliseconds, and a
 *    "split" that double-counts is worse than no split.
 */

export type CodevalancheTranscriptRenderTimingBucket =
  /** The whole rendered transcript region, from render entry to subtree commit. */
  | "transcript"
  /** Normalising and linkifying one message body before it is parsed. */
  | "markdownFormat"
  /** Parsing and committing one message's Markdown subtree. Contains `highlight`. */
  | "markdownRender"
  /** One fenced code block through the syntax highlighter. */
  | "highlight"
  /** One changed-files / diff review surface. */
  | "diff"

type CodevalancheTranscriptRenderTimingBucketTotals = {
  count: number
  totalMs: number
  maxMs: number
}

type CodevalancheTranscriptRenderTimingSink = {
  /**
   * Settable by the harness so accounting can be paused around setup work
   * without tearing the sink down and losing the reference the page holds.
   */
  enabled: boolean
  buckets: Partial<Record<
    CodevalancheTranscriptRenderTimingBucket,
    CodevalancheTranscriptRenderTimingBucketTotals
  >>
}

export const CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY = "__codevalancheTranscriptRenderTiming"

export function createCodevalancheTranscriptRenderTimingSink(): CodevalancheTranscriptRenderTimingSink {
  return { enabled: true, buckets: {} }
}

/**
 * The installed sink, or null. Anything on the key that is not a sink shaped
 * like the one above is ignored: a page that happens to define the name must
 * not be able to make the transcript throw mid-render.
 */
export function readCodevalancheTranscriptRenderTimingSink(
  scope: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): CodevalancheTranscriptRenderTimingSink | null {
  const candidate = scope[CODEVALANCHE_TRANSCRIPT_RENDER_TIMING_GLOBAL_KEY]
  if (!candidate || typeof candidate !== "object") return null
  const sink = candidate as Partial<CodevalancheTranscriptRenderTimingSink>
  if (sink.enabled !== true) return null
  if (!sink.buckets || typeof sink.buckets !== "object") return null
  return sink as CodevalancheTranscriptRenderTimingSink
}

export function recordCodevalancheTranscriptRenderTiming(
  bucket: CodevalancheTranscriptRenderTimingBucket,
  durationMs: number,
  scope?: Record<string, unknown>,
): void {
  const sink = readCodevalancheTranscriptRenderTimingSink(scope)
  if (!sink) return
  // A sample that is not a number at all is a fault in the caller, and folding
  // it in would make every total after it NaN — the measurement would read as
  // "no cost" rather than as broken.
  if (!Number.isFinite(durationMs)) return
  // A clock that went backwards across a commit is still a real sample; it just
  // cannot have cost less than nothing.
  const value = durationMs > 0 ? durationMs : 0
  const totals = sink.buckets[bucket]
  if (!totals) {
    sink.buckets[bucket] = { count: 1, totalMs: value, maxMs: value }
    return
  }
  totals.count += 1
  totals.totalMs += value
  if (value > totals.maxMs) totals.maxMs = value
}

function readClockMs(): number {
  const performanceLike = (globalThis as { performance?: { now?: () => number } }).performance
  return typeof performanceLike?.now === "function" ? performanceLike.now() : Date.now()
}

/**
 * Opens a span that a React subtree closes from its own layout effect.
 *
 * Returns null when nothing is listening, which is what makes the call site
 * free: the effect that would close the span has `[startedAt]` as its only
 * dependency, so with accounting off it runs once and does nothing for the rest
 * of the session.
 */
export function startCodevalancheTranscriptRenderTiming(
  scope?: Record<string, unknown>,
): number | null {
  return readCodevalancheTranscriptRenderTimingSink(scope) ? readClockMs() : null
}

export function finishCodevalancheTranscriptRenderTiming(
  bucket: CodevalancheTranscriptRenderTimingBucket,
  startedAt: number | null,
  scope?: Record<string, unknown>,
): void {
  if (startedAt === null) return
  recordCodevalancheTranscriptRenderTiming(bucket, readClockMs() - startedAt, scope)
}

/** Times one synchronous computation, including one that throws. */
export function measureCodevalancheTranscriptRender<T>(
  bucket: CodevalancheTranscriptRenderTimingBucket,
  compute: () => T,
  scope?: Record<string, unknown>,
): T {
  const startedAt = startCodevalancheTranscriptRenderTiming(scope)
  if (startedAt === null) return compute()
  try {
    return compute()
  } finally {
    finishCodevalancheTranscriptRenderTiming(bucket, startedAt, scope)
  }
}

type CodevalancheTranscriptRenderTimingSummary = {
  transcriptMs: number
  markdownFormatMs: number
  markdownRenderMs: number
  highlightMs: number
  /** The Markdown subtree with the highlighter it contains taken back out. */
  markdownOnlyMs: number
  diffMs: number
  /** React's own reconciliation and commit: the transcript minus the branches above. */
  unaccountedMs: number
  counts: Partial<Record<CodevalancheTranscriptRenderTimingBucket, number>>
}

export function summarizeCodevalancheTranscriptRenderTimings(
  sink: CodevalancheTranscriptRenderTimingSink,
): CodevalancheTranscriptRenderTimingSummary {
  const totalOf = (bucket: CodevalancheTranscriptRenderTimingBucket) =>
    Math.round(((sink.buckets[bucket]?.totalMs ?? 0) + Number.EPSILON) * 1000) / 1000
  const transcriptMs = totalOf("transcript")
  const markdownFormatMs = totalOf("markdownFormat")
  const markdownRenderMs = totalOf("markdownRender")
  const highlightMs = totalOf("highlight")
  const diffMs = totalOf("diff")
  const counts: Partial<Record<CodevalancheTranscriptRenderTimingBucket, number>> = {}
  for (const [bucket, totals] of Object.entries(sink.buckets)) {
    counts[bucket as CodevalancheTranscriptRenderTimingBucket] = totals?.count ?? 0
  }
  return {
    transcriptMs,
    markdownFormatMs,
    markdownRenderMs,
    highlightMs,
    markdownOnlyMs: Math.max(0, markdownRenderMs - highlightMs),
    diffMs,
    // Concurrent rendering can interleave two message subtrees inside one
    // transcript span, so the parts can exceed the whole. That is a limit of
    // the method, not a negative cost.
    unaccountedMs: Math.max(0, transcriptMs - markdownRenderMs - diffMs - markdownFormatMs),
    counts,
  }
}
