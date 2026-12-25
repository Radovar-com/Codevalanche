import type { CodevalancheAgentStudioProjection } from "../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { readCodevalancheAgentStudioDisplayStatus } from "../../../lib/agent/codevalancheAgentRunStatusTable.ts"
import { isCodevalancheAppOwnFolder } from "./codevalancheStudioAppOwnFolder.ts"
import { isProjectSidebarOwnCopy } from "./codevalancheStudioProjectSidebarGroupsModel.ts"

/**
 * The live run's "Working in <folder>" line, or null. Maintainer, 5 Dec 2026: it
 * opens the run, so the conversation draws it above the run's answer (its
 * first piece) when that answer is on screen; the timeline under the
 * transcript draws it only while the run has no answer yet.
 */
export function resolveCodevalancheResponseTimelineRunFolder(
  projection: Pick<CodevalancheAgentStudioProjection, "nativeRunStatus" | "runFolder" | "runId" | "status"> | null | undefined,
  isRunningAgent: boolean,
): { id: string; path: string } | null {
  // P09: the engine's verdict decides whether the run is still live (it may finish while retaining the last tool).
  const status = readCodevalancheAgentStudioDisplayStatus(projection)
  const live = projection?.nativeRunStatus === "finished" ? null : projection
  if (!live?.runFolder || !(isRunningAgent || ["running", "running_external_agent", "waiting_remote_approval"].includes(status ?? ""))) return null
  // An agent's own copy is named with signs, not words: the path would tell nobody where it works.
  if (isCodevalancheAppOwnFolder(live.runFolder) || isProjectSidebarOwnCopy(live.runFolder)) return null
  return { id: `folder:${live.runId || "current"}`, path: live.runFolder }
}
