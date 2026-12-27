import type { CodevalancheWorkspaceInventorySkipReason } from "../workspaceInventory.ts"

export type WorkspaceIgnoreLayerName =
  | "built_in"
  | "gitignore"
  | "codevalancheignore"
  | "codevalancheindexingignore"

export type WorkspaceIgnoreLayerContract = {
  name: WorkspaceIgnoreLayerName
  fileName: string | null
  scope: "context_and_index" | "index_only"
  enforcement: "enforced_by_current_provider" | "honored_where_current_provider_supports_it" | "future_contract"
  note: string
}

export type WorkspaceIgnoreStackContract = {
  version: 1
  layers: readonly WorkspaceIgnoreLayerContract[]
  broadBehaviorChangeRequiresTests: true
}

export const WORKSPACE_IGNORE_STACK_CONTRACT: WorkspaceIgnoreStackContract = Object.freeze({
  version: 1,
  broadBehaviorChangeRequiresTests: true,
  layers: Object.freeze([
    Object.freeze({
      name: "built_in",
      fileName: null,
      scope: "context_and_index",
      enforcement: "enforced_by_current_provider",
      note: "Current inventory provider excludes built-in runtime/cache folders such as .creator, .git, node_modules, and .next.",
    }),
    Object.freeze({
      name: "gitignore",
      fileName: ".gitignore",
      scope: "context_and_index",
      enforcement: "honored_where_current_provider_supports_it",
      note: "R11 defines .gitignore as part of the ignore stack; this facade does not broaden behavior beyond the delegated provider without dedicated tests.",
    }),
    Object.freeze({
      name: "codevalancheignore",
      fileName: ".creatorignore",
      scope: "context_and_index",
      enforcement: "future_contract",
      note: "Future contract for files that must not be bulk-read or sent as AI context.",
    }),
    Object.freeze({
      name: "codevalancheindexingignore",
      fileName: ".creatorindexingignore",
      scope: "index_only",
      enforcement: "future_contract",
      note: "Future contract for files that may be read on demand but must be omitted from bulk indexing.",
    }),
  ]),
})

export type WorkspaceIndexedFile = {
  path: string
  content: string | null
  contentHash: string | null
  sizeBytes: number
  skipReason?: CodevalancheWorkspaceInventorySkipReason
}

type WorkspaceIndexSnapshot = {
  workspaceRoot: string
  rootHash: string
  files: WorkspaceIndexedFile[]
  ignoreStack: WorkspaceIgnoreStackContract
  generatedAt: string
  implementation: "inventory_facade"
}

export type WorkspaceIndexService = {
  indexWorkspace(input: { workspaceRoot: string }): Promise<WorkspaceIndexSnapshot>
}
