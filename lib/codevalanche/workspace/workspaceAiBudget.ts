/**
 * THE SHAPE of the retired ledger report of a workspace's token use against
 * the person's budget. Only the type stays: the agent-loop stream event
 * (visual/agentLoopStreamEvents.ts) still declares an optional field of it.
 *
 * The report MEASURED; it never stopped anything, and nothing in the product
 * called it after its only caller, the retired workspace release gate, went in
 * 620d6e9ae, so its builder was removed. Two things used to make a token budget
 * non-binding, and both were decisions, not accidents:
 *   - 14 Jul 2026, owner (72f7513df, docs/work-orders/WO-UNBOUNDED-USER-PROMPTS):
 *     the product must not impose a cap of its own on the harnesses it fronts, so
 *     the spend guard stopped reading the token budget and this report turned
 *     advisory ("do not truncate or block the user run").
 *   - 15 Oct 2026, owner (UPF production list S4): a budget the PERSON sets is
 *     the person's own limit, not the product's. It is enforced, with a warning
 *     before it stops a run, by lib/agent/codevalancheWorkspaceTokenBudget.ts.
 *     That counts the NEW tokens every harness run reports (cache re-reads
 *     excluded, the same measure the per-run limit uses) instead of reading the
 *     usage ledger, because the ledger has no row for a Codex cloud-route or a
 *     Gemini CLI turn and counts cache re-reads.
 *
 * The configured value is read in lib/ai-usage/workspaceTokenBudgetConfig.ts.
 */

export type CodevalancheWorkspaceAiBudgetReport = {
  workspaceId: string
  tenantId: string
  targetModelId: string | null
  status: "pass" | "warn" | "blocked"
  configured: boolean
  budgetTokens: number | null
  budgetSource: string | null
  totalKnownTokens: number
  unknownUsageCount: number
  usageEntryCount: number
  usageSource: WorkspaceAiBudgetUsageSource
  utilization: number | null
  blockingReasons: string[]
  warnings: string[]
  nextActions: string[]
}

type WorkspaceAiBudgetUsageSource = "new_ledger" | "legacy_json" | "empty"
