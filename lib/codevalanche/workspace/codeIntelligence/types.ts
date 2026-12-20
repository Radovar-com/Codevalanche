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

export type WorkspaceIndexSnapshot = {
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

export type WorkspaceSearchMatchType = "path" | "content"

export type WorkspaceSearchResult = {
  path: string
  lineNumber: number
  linePreview: string
  matchType: WorkspaceSearchMatchType
  score: number
  reason: "path_substring" | "content_substring"
}

export type WorkspaceSearchReport = {
  query: string
  resultCount: number
  results: WorkspaceSearchResult[]
  indexRootHash: string
  generatedAt: string
}

export type WorkspaceSearchService = {
  search(input: {
    index: WorkspaceIndexSnapshot
    query: string
    maxResults?: number
    includePathMatches?: boolean
  }): Promise<WorkspaceSearchReport>
}

export type WorkspaceDependencyGraphFile = {
  path: string
  content: string | null
}

export type WorkspaceDependencyGraph = {
  importsByFile: Map<string, Set<string>>
  importedByFile: Map<string, Set<string>>
  routeSegmentByFile: Map<string, string>
}

export type WorkspaceDependencyGraphService = {
  buildGraph(input: { files: WorkspaceDependencyGraphFile[] }): WorkspaceDependencyGraph
}

export type CodeOutlineItemType =
  | "class"
  | "function"
  | "method"
  | "property"
  | "interface"
  | "type"
  | "enum"
  | "const"

export type CodeOutlineItem = {
  nodePath: string
  name: string
  itemType: CodeOutlineItemType
  startLine: number
  endLine: number
  signature: string
  children: CodeOutlineItem[]
}

export type CodeOutlineReport = {
  path: string
  language: "ts" | "tsx" | "js" | "jsx" | "unsupported"
  items: CodeOutlineItem[]
  generatedAt: string
}

export type CodeOutlineService = {
  getOutline(input: { path: string; content: string }): Promise<CodeOutlineReport>
}

export type CodeItemResult =
  | {
      found: true
      path: string
      nodePath: string
      itemType: CodeOutlineItemType
      startLine: number
      endLine: number
      text: string
    }
  | {
      found: false
      path: string
      nodePath: string
      reason: "unsupported_language" | "not_found"
      text: ""
    }

export type CodeItemService = {
  getCodeItem(input: { path: string; content: string; nodePath: string }): Promise<CodeItemResult>
}

export const PATCH_PLAN_MATCH_REASONS = [
  "exact_unique",
  "exact_missing",
  "exact_ambiguous",
  "fuzzy_whitespace_unique",
  "fuzzy_whitespace_ambiguous",
] as const

export type PatchPlanMatchReason = (typeof PATCH_PLAN_MATCH_REASONS)[number]

export type PatchPlanMatchStatus = "ready" | "needs_review" | "blocked"

export type PatchPlanEdit = {
  path: string
  oldString: string
  newString: string
}

export type PatchPlanMatch = {
  path: string
  status: PatchPlanMatchStatus
  reason: PatchPlanMatchReason
  exactOccurrences: number
  fuzzyOccurrences: number
  confidence: "high" | "medium" | "low"
}

export type PatchPlanReport = {
  edits: PatchPlanEdit[]
  matches: PatchPlanMatch[]
  mutationAuthority: "advisory_only"
  generatedAt: string
}

export type PatchPlanService = {
  planPatch(input: {
    edits: PatchPlanEdit[]
    currentContentByPath: Readonly<Record<string, string>>
  }): Promise<PatchPlanReport>
}

export type ShadowDiagnosticSeverity = "error" | "warning" | "info"

export type ShadowDiagnosticRange = {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
}

export type ShadowQuickFixEdit = {
  path: string
  range: ShadowDiagnosticRange
  text: string
}

export type ShadowQuickFix = {
  message: string
  kind: string
  isPreferred: boolean
  edits: ShadowQuickFixEdit[]
}

export type ShadowDiagnostic = {
  path: string
  message: string
  severity: ShadowDiagnosticSeverity
  range: ShadowDiagnosticRange
  quickFixes: ShadowQuickFix[]
  source: "fake" | "tsc" | "eslint" | "build"
}

export type ShadowDiagnosticsResult = {
  ok: boolean
  diagnostics: ShadowDiagnostic[]
  implementation: "test_fake" | "delegated"
  durationMs: number
  generatedAt: string
}

export type ShadowDiagnosticsInput = {
  workspaceRoot: string
  files: Array<{ path: string; initialContent: string; finalContent: string }>
  includeQuickFixes?: boolean
}

export type ShadowDiagnosticsDelegateResult = {
  ok: boolean
  diagnostics: ShadowDiagnostic[]
  durationMs?: number
  generatedAt?: string
}

export type ShadowDiagnosticsDelegate = (
  input: ShadowDiagnosticsInput,
) => Promise<ShadowDiagnosticsDelegateResult>

export type ShadowDiagnosticsService = {
  getDiagnostics(input: ShadowDiagnosticsInput): Promise<ShadowDiagnosticsResult>
}

export type ChangeImpactRelationship =
  | "changed"
  | "same_directory"
  | "imports_changed_file"

export type ChangeImpactFile = {
  path: string
  relationship: ChangeImpactRelationship
  reason: string
}

export type ChangeImpactReport = {
  changedPaths: string[]
  impactedFiles: ChangeImpactFile[]
  likelyChecks: Array<"typecheck" | "lint" | "test" | "preview">
  confidence: "low" | "medium" | "high"
  generatedAt: string
}

export type ChangeImpactService = {
  analyzeImpact(input: {
    changedPaths: string[]
    index?: WorkspaceIndexSnapshot
  }): Promise<ChangeImpactReport>
}

export type CodeIntelligenceServices = {
  workspaceIndex: WorkspaceIndexService
  workspaceSearch: WorkspaceSearchService
  workspaceDependencyGraph: WorkspaceDependencyGraphService
  codeOutline: CodeOutlineService
  codeItem: CodeItemService
  patchPlan: PatchPlanService
  shadowDiagnostics: ShadowDiagnosticsService
  changeImpact: ChangeImpactService
}
