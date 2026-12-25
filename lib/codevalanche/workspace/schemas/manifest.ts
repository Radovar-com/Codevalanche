import { z } from "zod"
import { CODEVALANCHE_LOCAL_TENANT_ID, CODEVALANCHE_LOCAL_USER_ID } from "../workspaceTenantContext.ts"
import {
  CodevalancheWorkspaceFidelityModeSchema,
  CodevalancheWorkspaceTemplateIdSchema,
} from "./shared.ts"
import {
  CodevalancheWorkspaceStartRequestIdSchema,
  CodevalancheWorkspaceStartScreenshotSchema,
  CodevalancheWorkspaceStartSpecDocumentSchema,
} from "./start-spec.ts"
import { CodevalancheWorkspaceNameSchema } from "../workspaceNamePolicy.ts"
import { CODEVALANCHE_WORKSPACE_RESERVED_ROLES } from "../workspaceReservedRole.ts"
import { CodevalancheWorkspaceAgentReasoningEffortSchema } from "./reasoning-effort.ts"
import { ProjectsCoordinatorSummarySchema } from "../../../projects/codevalancheProjectsCoordinatorSummarySchema.ts"

/**
 * Publication state of a workspace.
 *
 * `creating` is a workspace whose required initial artifacts are not all
 * durable yet: it is excluded from listing and refused by reads, so no surface
 * can show a project that would claim evidence it does not hold. `ready` is the
 * publish point. Manifests written before this field existed parse as `ready`,
 * because every one of them was already published.
 */
const CodevalancheWorkspaceLifecycleSchema = z.enum(["creating", "ready"])
export type CodevalancheWorkspaceLifecycle = z.infer<typeof CodevalancheWorkspaceLifecycleSchema>

/** Absent means published: only an in-flight start ever writes `creating`. */
export function isCodevalancheWorkspacePublished(workspace: {
  lifecycle?: CodevalancheWorkspaceLifecycle | null
}) {
  return (workspace.lifecycle ?? "ready") === "ready"
}

const CodevalancheWorkspacePrimarySourceSchema = z.enum([
  "src_prompt",
  "src_template",
  "src_demo",
  "src_image",
  "src_figma",
  "src_github",
])
export type CodevalancheWorkspacePrimarySource = z.infer<typeof CodevalancheWorkspacePrimarySourceSchema>

// Workspace manifest and file request schemas.
export const CodevalancheWorkspaceManifestSchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1).prefault(CODEVALANCHE_LOCAL_TENANT_ID),
  ownerId: z.string().min(1).prefault(CODEVALANCHE_LOCAL_USER_ID),
  name: CodevalancheWorkspaceNameSchema,
  slug: z.string().min(1),
  // Old manifests may contain a former template identifier. Existing files are
  // preserved, while Codevalanche now treats every workspace as a neutral code project.
  templateId: z.preprocess(() => "general_code_project", CodevalancheWorkspaceTemplateIdSchema),
  brief: z.string().nullable().prefault(null),
  fidelityMode: CodevalancheWorkspaceFidelityModeSchema,
  intakeCreatedAt: z.string().datetime().nullable().prefault(null),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  coordinatorSummary: ProjectsCoordinatorSummarySchema.optional(),
  rootDir: z.string().min(1),
  gitInitialized: z.boolean(),
  // Renamed value, not a renamed field. Manifests written before the rename
  // carry `"creator"` where this now says `"codevalanche"`, and they are on
  // disk in every existing profile. Without this the enum REJECTS them, the
  // store logs "Skipped unreadable workspace registry entry while listing", and
  // the workspace disappears from the sidebar — measured on the reference profile
  // 2026-08-30: 9 of 37 workspaces silently vanished this way.
  //
  // Same `z.preprocess` shape `templateId` above uses for the same reason: the
  // file on disk is preserved and read, and only the value is brought forward.
  gitManagement: z
    .preprocess(
      (value) => (value === "creator" ? "codevalanche" : value),
      z.enum(["codevalanche", "external_read_only"]),
    )
    .optional(),
  latestCommitSha: z.string().min(7).nullable().prefault(null),
  projectContextId: z.string().min(1).nullable().prefault(null),
  primarySource: CodevalancheWorkspacePrimarySourceSchema.nullable().optional(),
  selectedDemoReference: z.string().trim().max(1000).nullable().optional(),
  imageReference: z.string().trim().max(1000).nullable().optional(),
  figmaReference: z.string().trim().max(2000).nullable().optional(),
  // Original file name of a specification document supplied at project start.
  // Set only when the document was actually written into the workspace at
  // `CODEVALANCHE_WORKSPACE_START_SPEC_PATH`, so it can never claim evidence the
  // project does not contain.
  specReference: z.string().trim().max(1000).nullable().optional(),
  // Identity of the start attempt that created this workspace. The registry is
  // the ledger: a retried start finds its own workspace here instead of
  // creating a second one.
  startRequestId: CodevalancheWorkspaceStartRequestIdSchema.nullable().optional(),
  // Absent means published. The field is optional rather than defaulted so a
  // manifest written before it existed stays byte-identical when rewritten, and
  // `isCodevalancheWorkspacePublished` is the single reader of that absence.
  lifecycle: CodevalancheWorkspaceLifecycleSchema.optional(),
  // Whether Codevalanche created this workspace for ITSELF, and for what. This
  // is the whole answer to "is this the user's project, or the app's own task
  // storage" — see workspaceReservedRole.ts for why that answer must not be
  // inferred from the conversations inside it. Optional and nullable so a
  // manifest written before the field existed keeps reading and rewriting
  // unchanged; absent and null both mean "the user's project", which is the
  // direction a wrong guess has to fail in.
  reservedRole: z.enum(CODEVALANCHE_WORKSPACE_RESERVED_ROLES).nullable().optional(),
})



export type CodevalancheWorkspaceManifest = z.infer<typeof CodevalancheWorkspaceManifestSchema>



const CodevalancheWorkspaceSummarySchema = CodevalancheWorkspaceManifestSchema.pick({
  id: true,
  tenantId: true,
  ownerId: true,
  name: true,
  slug: true,
  templateId: true,
  fidelityMode: true,
  createdAt: true,
  updatedAt: true,
  coordinatorSummary: true,
  gitInitialized: true,
  gitManagement: true,
  latestCommitSha: true,
  projectContextId: true,
  rootDir: true,
  reservedRole: true,
}).extend({
  projectsArchived: z.boolean().optional(),
  // Only on a project whose folder was moved, removed or replaced: it is listed, and cannot be opened until its folder is found.
  folderProblem: z.enum(["folder_unavailable", "folder_replaced"]).optional(),
})



export type CodevalancheWorkspaceSummary = z.infer<typeof CodevalancheWorkspaceSummarySchema>



export type CodevalancheWorkspaceTreeEntry = {
  path: string
  name: string
  kind: "file" | "directory"
  size?: number
  children?: CodevalancheWorkspaceTreeEntry[]
  /**
   * True on a directory whose listing was cut short by the tree budget: the
   * project has more entries under it than the walk was allowed to read. The
   * files that ARE listed are real; only completeness is lost.
   */
  truncated?: boolean
  /**
   * Q44 (lot C): git ignores this entry (the project's `.gitignore` or
   * `.git/info/exclude`). Set only when git answered for the project. The
   * Files panel dims it; a folder with it set was listed but not walked, so
   * its `children` are empty until the folder is opened.
   */
  ignored?: boolean
}



const CodevalancheWorkspaceTreeEntrySchema: z.ZodType<CodevalancheWorkspaceTreeEntry> = z.lazy(() =>
  z.object({
    path: z.string().min(0),
    name: z.string().min(1),
    kind: z.enum(["file", "directory"]),
    size: z.number().int().nonnegative().optional(),
    children: z.array(CodevalancheWorkspaceTreeEntrySchema).optional(),
    truncated: z.boolean().optional(),
    ignored: z.boolean().optional(),
  }),
)



export const CreateCodevalancheWorkspaceRequestSchema = z.object({
  name: CodevalancheWorkspaceNameSchema,
  templateId: CodevalancheWorkspaceTemplateIdSchema.prefault("general_code_project"),
  brief: z.string().optional().prefault(""),
  fidelityMode: CodevalancheWorkspaceFidelityModeSchema,
  rootDir: z.string().trim().min(1).optional(),
  primarySource: CodevalancheWorkspacePrimarySourceSchema.optional(),
  selectedDemoReference: z.string().trim().max(1000).optional(),
  imageReference: z.string().trim().max(1000).optional(),
  figmaReference: z.string().trim().max(2000).optional(),
  specDocument: CodevalancheWorkspaceStartSpecDocumentSchema.optional(),
  // Start evidence travels with creation so the workspace and its sources land
  // together: a rejected screenshot leaves no project behind.
  startScreenshot: CodevalancheWorkspaceStartScreenshotSchema.optional(),
  startRequestId: CodevalancheWorkspaceStartRequestIdSchema.optional(),
  // A caller may ASK for a reserved workspace. The route decides whether the
  // ask is honoured and serialises it, so a first-run race cannot mint two.
  reservedRole: z.enum(CODEVALANCHE_WORKSPACE_RESERVED_ROLES).optional(),
})

export const CodevalancheWorkspaceStudioModelPreferenceSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  reasoningEffort: CodevalancheWorkspaceAgentReasoningEffortSchema.nullable(),
})

export type CodevalancheWorkspaceStudioModelPreference = z.infer<
  typeof CodevalancheWorkspaceStudioModelPreferenceSchema
>




export const CodevalancheWorkspaceFileWriteRequestSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  // Lowercase sha256 of the exact prior file bytes, or the literal "absent"
  // for a file the editor knows was deleted/never existed (recreate flow).
  // Always required: the human editor lane never writes without a CAS check.
  expectedPreviousContentSha256: z.union([
    z.string().regex(/^[a-f0-9]{64}$/),
    z.literal("absent"),
  ]),
  // Present only when the write claims to be a reviewed selective hunk apply.
  // The server verifies and consumes it before the writer; shape and
  // signature truth live in workspaceSelectiveApplyReceipt.ts, fail-closed.
  selectiveApplyReceipt: z.record(z.string(), z.unknown().optional()).optional(),
})


const CodevalancheWorkspaceFileTemplateIdSchema = z.enum([
  "route_page",
  "component",
  "contract",
])



export type CodevalancheWorkspaceFileTemplateId = z.infer<typeof CodevalancheWorkspaceFileTemplateIdSchema>



const CodevalancheWorkspaceFileTemplateOptionSchema = z.object({
  id: CodevalancheWorkspaceFileTemplateIdSchema,
  label: z.string().min(1),
  description: z.string().min(1),
  defaultPath: z.string().min(1),
})



export type CodevalancheWorkspaceFileTemplateOption = z.infer<
  typeof CodevalancheWorkspaceFileTemplateOptionSchema
>
