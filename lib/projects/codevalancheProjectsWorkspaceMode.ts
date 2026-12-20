import type { ProjectControlRecord } from "./codevalancheProjectsControlValidation.ts"

const CELL = Symbol.for("codevalanche.projects.workspaceModes.v1")
const scope = globalThis as typeof globalThis & { [CELL]?: Map<string, boolean> }
const modes = () => scope[CELL] ??= new Map<string, boolean>()
const ARCHIVED = Symbol.for("codevalanche.projects.archivedWorkspaceHints.v1")
const archivedScope = globalThis as typeof globalThis & { [ARCHIVED]?: Map<string, string> }
const archived = () => archivedScope[ARCHIVED] ??= new Map<string, string>()
const RUNS = Symbol.for("codevalanche.projects.workspaceRunHints.v1")
const runScope = globalThis as typeof globalThis & { [RUNS]?: Map<string, Set<string>> }
const runs = () => runScope[RUNS] ??= new Map<string, Set<string>>()
export const isCodevalancheProjectsWorkspaceArchived = (workspaceId: string, tenantId: string): boolean => archived().get(workspaceId) === tenantId
export function observeCodevalancheProjectsWorkspaceMode(record: ProjectControlRecord): void {
  const change = record.data.kind === "projects.transition" ? record.data.change : null
  const project = change && typeof change === "object" && "project" in change ? change.project : null
  const enabling = project && typeof project === "object" && "mode" in project && project.mode === "coordinator"
  if (change && typeof change === "object" && (enabling || modes().get(record.scope.projectId))) {
    const ids = runs().get(record.scope.projectId) ?? new Set<string>()
    const patch = change as { operations?: Record<string, { admission?: { runId?: string } }>; threads?: Record<string, { runIds?: string[]; source?: { runId?: string } }> }
    for (const operation of Object.values(patch.operations ?? {})) if (operation.admission?.runId) ids.add(operation.admission.runId)
    for (const thread of Object.values(patch.threads ?? {})) {
      for (const runId of thread.runIds ?? []) ids.add(runId)
      if (thread.source?.runId) ids.add(thread.source.runId)
    }
    runs().set(record.scope.projectId, ids)
  }
  if (!project || typeof project !== "object" || !("mode" in project)) return
  if (project.mode === "coordinator" && "lifecycle" in project && project.lifecycle === "archived") archived().set(record.scope.projectId, record.scope.tenantId)
  else archived().delete(record.scope.projectId)
  if (project.mode === "coordinator" && (!("lifecycle" in project) || project.lifecycle !== "deleted")) modes().set(record.scope.projectId, true)
  else { modes().delete(record.scope.projectId); runs().delete(record.scope.projectId) }
}
