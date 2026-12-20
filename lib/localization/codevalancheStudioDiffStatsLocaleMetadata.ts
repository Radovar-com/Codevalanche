// Activity + diff stats (sol/activity-diff-stats): these are labels, not plural sentences.
export const CODEVALANCHE_STUDIO_DIFF_STATS_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.diffStats.title.pullRequest": ["number"],
  "studio.diffStats.coverage": ["expected", "observed"],
  "studio.diffStats.binary": ["count"],
  "studio.diffStats.untracked": ["count"],
  "studio.diffStats.untrackedLowerBound": ["count"],
  "studio.diffStats.unknown": ["count"],
  "studio.diffStats.lastRead": ["time"],
  "studio.diffStats.triggerCounts": ["added", "deleted"],
  "studio.diffStats.triggerFiles": ["count"],
  "studio.diffStats.triggerAtLeastFiles": ["count"],
  "studio.diffStats.fileCount": ["count"],
  "studio.activity.subagents.done": ["count"],
  "studio.activity.subagents.running": ["count"],
  "studio.activity.subagents.stopped": ["count"],
}
