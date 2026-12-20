import { z } from "zod"

import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import {
  getCodevalancheWorkspaceProjectFileKind,
  getCodevalancheWorkspaceProjectFileKindLabel,
} from "./workspaceProjectIntelligence.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import { createWorkspaceIndexService, createWorkspaceSearchService } from "./codeIntelligence/workspaceIndexService.ts"

const CodevalancheWorkspaceCodeSearchInputSchema = z.object({
  query: z.string().min(1).max(160),
  maxResults: z.number().int().min(1).max(120).prefault(60),
  includePathMatches: z.boolean().prefault(true),
})

type CodevalancheWorkspaceCodeSearchResult = {
  path: string
  lineNumber: number
  linePreview: string
  matchType: "path" | "content"
  kind: ReturnType<typeof getCodevalancheWorkspaceProjectFileKind>
  kindLabel: string
}

export type CodevalancheWorkspaceCodeSearchReport = {
  workspaceId: string
  sourceOfTruth: "tier2_code"
  query: string
  resultCount: number
  results: CodevalancheWorkspaceCodeSearchResult[]
  generatedAt: string
}

export async function searchCodevalancheWorkspaceCodebase(input: {
  workspaceId: string
  query: string
  maxResults?: number
  includePathMatches?: boolean
}): Promise<CodevalancheWorkspaceCodeSearchReport> {
  const parsed = CodevalancheWorkspaceCodeSearchInputSchema.parse({
    query: input.query,
    maxResults: input.maxResults,
    includePathMatches: input.includePathMatches,
  })
  const workspace = await getCodevalancheWorkspace(input.workspaceId)
  const index = await createWorkspaceIndexService().indexWorkspace({ workspaceRoot: workspace.rootDir })
  const writableIndex = {
    ...index,
    files: index.files.filter((file) => isCodevalancheWorkspaceAgentReadablePath(file.path)),
  }
  const search = await createWorkspaceSearchService().search({
    index: writableIndex,
    query: parsed.query,
    maxResults: parsed.maxResults,
    includePathMatches: parsed.includePathMatches,
  })
  const results: CodevalancheWorkspaceCodeSearchResult[] = search.results.map((result) => {
    const kind = getCodevalancheWorkspaceProjectFileKind(result.path)
    return {
      path: result.path,
      lineNumber: result.lineNumber,
      linePreview: result.linePreview,
      matchType: result.matchType,
      kind,
      kindLabel: getCodevalancheWorkspaceProjectFileKindLabel(kind),
    }
  })

  return {
    workspaceId: workspace.id,
    sourceOfTruth: "tier2_code",
    query: parsed.query,
    resultCount: results.length,
    results,
    generatedAt: search.generatedAt,
  }
}
