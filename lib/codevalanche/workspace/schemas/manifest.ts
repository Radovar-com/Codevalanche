import type { ProjectsCoordinatorSummary } from "../../../projects/codevalancheProjectsCoordinatorSummary.ts"
import type { StudioUiModelPreference } from "../../studio/studioUiStateDocument.ts"
import type { CodevalancheWorkspaceReservedRole } from "../workspaceReservedRole.ts"
import type { CodevalancheWorkspaceFidelityMode, CodevalancheWorkspaceTemplateId } from "./shared.ts"

type CodevalancheWorkspacePrimarySource =
  | "src_prompt"
  | "src_template"
  | "src_demo"
  | "src_image"
  | "src_figma"
  | "src_github"

/** A project's own record, as the engine reads it (codevalanche-projects/src/manifest_validation.rs). */
export type CodevalancheWorkspaceManifest = {
  id: string
  tenantId: string
  ownerId: string
  name: string
  slug: string
  templateId: CodevalancheWorkspaceTemplateId
  brief: string | null
  fidelityMode: CodevalancheWorkspaceFidelityMode
  intakeCreatedAt: string | null
  createdAt: string
  updatedAt: string
  coordinatorSummary?: ProjectsCoordinatorSummary
  rootDir: string
  gitInitialized: boolean
  gitManagement?: "codevalanche" | "external_read_only"
  latestCommitSha: string | null
  projectContextId: string | null
  primarySource?: CodevalancheWorkspacePrimarySource | null
  selectedDemoReference?: string | null
  imageReference?: string | null
  figmaReference?: string | null
  // Original file name of a specification document supplied at project start.
  // Set only when the document was actually written into the workspace, so it
  // can never claim evidence the project does not contain.
  specReference?: string | null
  // Identity of the start attempt that created this workspace: a retried start
  // finds its own workspace instead of creating a second one.
  startRequestId?: string | null
  /** `creating` until the required first files are durable. Absent means published. */
  lifecycle?: "creating" | "ready"
  // Whether Codevalanche created this workspace for ITSELF, and for what — see
  // workspaceReservedRole.ts for why that must not be inferred from the
  // conversations inside it. Absent and null both mean "the user's project".
  reservedRole?: CodevalancheWorkspaceReservedRole | null
}

export type CodevalancheWorkspaceSummary = Pick<CodevalancheWorkspaceManifest,
  | "id" | "tenantId" | "ownerId" | "name" | "slug" | "templateId" | "fidelityMode" | "createdAt" | "updatedAt"
  | "coordinatorSummary" | "gitInitialized" | "gitManagement" | "latestCommitSha" | "projectContextId" | "rootDir"
  | "reservedRole"
> & {
  projectsArchived?: boolean
  // Only on a project whose folder was moved, removed or replaced: it is listed, and cannot be opened until its folder is found.
  folderProblem?: "folder_unavailable" | "folder_replaced"
}

export type { CodevalancheWorkspaceTreeEntry } from "./workspaceTree.ts"

export type CodevalancheWorkspaceStudioModelPreference = StudioUiModelPreference

export type CodevalancheWorkspaceNewFileChoice = "route_page" | "component" | "contract"

export type CodevalancheWorkspaceFileTemplateOption = {
  id: CodevalancheWorkspaceNewFileChoice
  label: string
  description: string
  defaultPath: string
}
