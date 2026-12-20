/**
 * Is there agent work in this report worth standing in for the transcript?
 *
 * WHAT DEFECT THIS PREVENTS. The chat pane shows the ledger when the thread has
 * no turns yet, so a returning user sees what the agent did before the
 * conversation was opened. A brand-new project has no such history: workspace
 * scaffolding writes ONE bookkeeping row ("Project created", actor `system`)
 * and the summary reads `0 runs · 0 tools`. Rendering the card anyway put an
 * "Agent activity" panel with a filter bar and a `pass` pill above the composer
 * on every New task: an unexplained control surface in the one place a first
 * impression is formed.
 *
 * The predicate is on the SUMMARY, not on the entry list: the summary counts
 * exactly the four things that mean an agent ran (runs, tool calls) or that
 * something needs attention (blocked, warning), and `workspaceActivityCount` —
 * the bucket the scaffolding row lands in — is deliberately not among them.
 * Bookkeeping alone never earns the card; one real run always does.
 */
export function hasCodevalancheStudioAgentActivityToShow(
  report:
    | {
        readonly summary?: {
          readonly agentRunCount?: number
          readonly toolCallCount?: number
          readonly blockedCount?: number
          readonly warningCount?: number
        }
      }
    | null
    | undefined,
): boolean {
  const summary = report?.summary
  if (!summary) return false
  return [
    summary.agentRunCount,
    summary.toolCallCount,
    summary.blockedCount,
    summary.warningCount,
  ].some((count) => typeof count === "number" && count > 0)
}
