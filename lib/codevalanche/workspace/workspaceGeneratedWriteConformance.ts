import { createWorkspaceIndexService } from "./codeIntelligence/workspaceIndexService.ts"
import {
  collectWorkspaceBlockingConformanceIssues,
  normalizeConformancePath,
} from "./workspaceConformanceBlockingIssues.ts"
import type { CodevalancheWorkspaceInventoryFile } from "./workspaceInventory.ts"

export async function assertWorkspaceGeneratedWritesConformAtRoot(input: {
  workspaceId: string
  workspaceRoot: string
  files: Array<{ relativePath: string; content: string | null }>
  sourceLabel?: string
  allowExistingBlockingIssues?: boolean
}) {
  const inventory = await collectInventory(input.workspaceRoot)
  const beforeIssues = input.allowExistingBlockingIssues
    ? collectWorkspaceBlockingConformanceIssues(inventory)
    : []
  const mergedFiles = new Map(inventory.map((file) => [normalizeConformancePath(file.path), file.content]))
  const changedPaths = new Set<string>()
  for (const file of input.files) {
    const relativePath = normalizeConformancePath(file.relativePath)
    changedPaths.add(relativePath)
    if (file.content === null) mergedFiles.delete(relativePath)
    else mergedFiles.set(relativePath, file.content)
  }
  const issues = collectWorkspaceBlockingConformanceIssues(
    [...mergedFiles.entries()].map(([filePath, content]) => ({
      path: filePath,
      content,
      sizeBytes: content === null ? 0 : Buffer.byteLength(content, "utf8"),
    })),
  )
  const blockingIssues = issues.filter((issue) =>
    changedPaths.has(issue.sourceFile)
    && !beforeIssues.some((existing) => existing.id === issue.id && existing.message === issue.message),
  )
  if (blockingIssues.length > 0) {
    const label = input.sourceLabel?.trim() || "generated write"
    const summary = blockingIssues.slice(0, 4)
      .map((issue) => `${issue.sourceFile}: ${issue.message}`)
      .join(" ")
    throw new Error(`Conformance hard gate blocked ${label}: ${blockingIssues.length} blocking issue(s). ${summary}`)
  }
}

async function collectInventory(workspaceRoot: string): Promise<CodevalancheWorkspaceInventoryFile[]> {
  const index = await createWorkspaceIndexService().indexWorkspace({ workspaceRoot })
  return index.files.map((file) => ({
    path: file.path,
    content: file.content,
    sizeBytes: file.sizeBytes,
    skipReason: file.skipReason,
  }))
}
