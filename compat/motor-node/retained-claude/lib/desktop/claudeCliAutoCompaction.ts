import { getEnvironment } from "../../../../../lib/config/environment.ts"
import { readCodevalancheLearnedAutoCompactThreshold, recordCodevalancheLearnedAutoCompactThreshold } from "./codevalancheDesktopLearnedAutoCompactThresholdStore.ts"

/**
 * #141 (12 Oct 2026): what one Claude Code run says about compacting its own
 * context, read off its `system` frames. The owner's session compacted three
 * times at ~367k on a 1M meter and the app showed nothing: no status while it
 * ran (56-88 s), no reading after it (the meter kept the old one), and no
 * threshold before it.
 *
 *  - `system/status` `status: "compacting"` starts it; any other status frame
 *    (`null` with `compact_result`, `requesting`) ends it.
 *  - `system/compact_boundary` ends it too, and names `compact_metadata`:
 *    `trigger`, `pre_tokens`, and (2.1.296) `post_tokens`, the context it left.
 *  - An automatic compaction's `pre_tokens` is learned, per model and native
 *    credential route, as where Claude Code compacts
 *    (`codevalancheDesktopLearnedAutoCompactThresholdStore.ts`).
 */
export type ClaudeCliAutoCompactionRoute = {
  readonly credentialRoute: string | null | undefined
  readonly selectedModelId: string | null | undefined
}

export type ClaudeCliCompactionFrame = {
  /** true: compaction started; false: it ended; null: the frame says neither. */
  readonly compacting: boolean | null
  /** The context the compaction left, when Claude Code reported it. */
  readonly compactedToTokens: number | null
}

const positiveTokens = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null

/** One run's watch; `route` is null off a native cloud route (nothing is learned or read there). */
export function createClaudeCliAutoCompactionWatch(
  route: ClaudeCliAutoCompactionRoute | null,
  env: Record<string, string | undefined> | undefined,
) {
  let learnedThresholdTokens = route
    ? readCodevalancheLearnedAutoCompactThreshold({ harnessId: "claude-code", ...route }, env ?? getEnvironment())
    : null
  return {
    /** The envelope/report fields of the learned threshold, or none. */
    learnedThreshold(): { learnedAutoCompactThresholdTokens?: number } {
      return learnedThresholdTokens ? { learnedAutoCompactThresholdTokens: learnedThresholdTokens } : {}
    },
    /** The same threshold as the run's final context report carries it. */
    reportedThreshold(): { autoCompactThresholdTokens?: number; autoCompactThresholdSource?: "learned" } {
      return learnedThresholdTokens ? { autoCompactThresholdTokens: learnedThresholdTokens, autoCompactThresholdSource: "learned" } : {}
    },
    observe(event: Record<string, unknown>): ClaudeCliCompactionFrame {
      if (event.subtype === "status") return { compacting: event.status === "compacting", compactedToTokens: null }
      if (event.subtype !== "compact_boundary") return { compacting: null, compactedToTokens: null }
      const metadata = event.compact_metadata && typeof event.compact_metadata === "object" && !Array.isArray(event.compact_metadata)
        ? event.compact_metadata as Record<string, unknown> : {}
      if (route && metadata.trigger === "auto") {
        learnedThresholdTokens = recordCodevalancheLearnedAutoCompactThreshold({ harnessId: "claude-code", ...route,
          compactedFromTokens: positiveTokens(metadata.pre_tokens) }, env ?? getEnvironment()) ?? learnedThresholdTokens
      }
      return { compacting: false, compactedToTokens: positiveTokens(metadata.post_tokens) }
    },
  }
}
