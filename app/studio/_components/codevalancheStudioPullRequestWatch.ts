import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { formatCodevalancheStudioClockTime } from "./codevalancheStudioChatTimelineFormat.ts"

// The merge method as a sentence in the reader's words, not the API value ("squash").
const WATCH_MERGED_KEYS: Readonly<Record<string, "studio.git.watchMergedMerge" | "studio.git.watchMergedSquash" | "studio.git.watchMergedRebase">> = {
  merge: "studio.git.watchMergedMerge",
  squash: "studio.git.watchMergedSquash",
  rebase: "studio.git.watchMergedRebase",
}

/** The engine's watch of one pull request. */
export type CodevalancheStudioPullRequestWatch = {
  active: boolean
  lastTickAt: string | null
  lastPlan: { action: string; reason?: string; method?: string } | null
  pendingFix: { fixKey: string; prompt: string; acknowledgedAt: string | null } | null
  /** The pull request's own conversation (R2-5); null until first opened from here. */
  conversationId?: string | null
  merged: { at: string; method: string } | null
  lastError: string | null
}

/** The watch as one line: merged and how, still looking and since when, or stopped. */
export function describeCodevalancheStudioPullRequestWatch(watch: CodevalancheStudioPullRequestWatch | null): string {
  if (watch?.merged) {
    const { method } = watch.merged
    return WATCH_MERGED_KEYS[method] ? studioT(WATCH_MERGED_KEYS[method]) : studioT("studio.git.watchMerged", { method })
  }
  if (!watch?.active) return studioT("studio.git.watchStopped")
  return studioT("studio.git.watchActive", { when: watch.lastTickAt ? formatCodevalancheStudioClockTime(watch.lastTickAt) : studioT("studio.git.watchNotChecked") })
}
