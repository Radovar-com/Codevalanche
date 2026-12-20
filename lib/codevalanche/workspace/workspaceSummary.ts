import type { CodevalancheWorkspaceManifest, CodevalancheWorkspaceSummary } from "./workspaceTypes.ts"
import { isCodevalancheProjectsWorkspaceArchived } from "../../projects/codevalancheProjectsWorkspaceMode.ts"

/** `viewer`: the listing caller. The coordinator summary is the owner's project state, so other members do not receive it. */
export function toWorkspaceSummary(workspace: CodevalancheWorkspaceManifest, viewer?: { userId: string }): CodevalancheWorkspaceSummary {
  return {
    id: workspace.id,
    tenantId: workspace.tenantId,
    ownerId: workspace.ownerId,
    name: workspace.name,
    slug: workspace.slug,
    templateId: workspace.templateId,
    fidelityMode: workspace.fidelityMode,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    ...(workspace.coordinatorSummary && (!viewer || viewer.userId === workspace.ownerId) ? { coordinatorSummary: workspace.coordinatorSummary } : {}),
    gitInitialized: workspace.gitInitialized,
    gitManagement: workspace.gitManagement,
    latestCommitSha: workspace.latestCommitSha,
    projectContextId: workspace.projectContextId,
    rootDir: workspace.rootDir,
    // The sidebar decides "project or app-managed task storage" from this and
    // from nothing else, so it has to reach the client. `?? null` because the
    // field is absent on every manifest written before it existed.
    reservedRole: workspace.reservedRole ?? null,
    ...(isCodevalancheProjectsWorkspaceArchived(workspace.id, workspace.tenantId) ? { projectsArchived: true } : {}),
  }
}
