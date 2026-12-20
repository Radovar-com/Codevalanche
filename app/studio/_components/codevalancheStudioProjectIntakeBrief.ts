import type { CodevalancheWorkspaceIntakeReport } from "@/lib/codevalanche/workspace/workspaceIntake.ts"
import {
  isCodevalancheReservedWorkspace,
  matchesCodevalancheLegacyTasksHomeSignature,
  type CodevalancheReservedRoleWorkspaceFields,
} from "../../../lib/codevalanche/workspace/workspaceReservedRole.ts"

/**
 * THE PROJECT'S BRIEF, ON ITS FIRST EMPTY STATE (owner, 11 Oct 2026).
 *
 * The brief a person wrote when starting a project used to sit at the top of
 * the project's hidden "General" conversation. There is no General any more:
 * the brief shows where the first prompt of a project with no conversations is
 * written, the new-conversation empty state, and only there.
 *
 * Once per project: as soon as the project has a conversation, live or
 * archived, the empty state of a further new conversation does not repeat it.
 * The rule it had is kept: only a brief the person supplied is shown, never
 * the one a template filled in, and it has no dismiss control of its own.
 *
 * Projects only (owner, 17 Oct 2026): the Tasks home and each individual
 * task's storage are not projects. The Tasks home is created with a stored
 * placeholder ("Standalone tasks that live outside any project."), which used
 * to read as a brief the person wrote on every new task.
 */
export function selectCodevalancheProjectIntakeBrief(
  selected: {
    readonly intakeReport: CodevalancheWorkspaceIntakeReport | null
    readonly conversationSummaries: readonly unknown[]
    readonly projectHasConversations?: boolean
  } | null | undefined,
  workspace?: CodevalancheReservedRoleWorkspaceFields | null,
): CodevalancheWorkspaceIntakeReport | null {
  if (workspace && (isCodevalancheReservedWorkspace(workspace) || matchesCodevalancheLegacyTasksHomeSignature(workspace))) return null
  const report = selected?.intakeReport ?? null
  if (!report || report.brief.suppliedByUser !== true || !report.brief.value.trim()) return null
  if (selected?.projectHasConversations === true || (selected?.conversationSummaries.length ?? 0) > 0) return null
  return report
}
