import path from "node:path"

import type {
  CodevalancheWorkspaceConformanceGate,
  CodevalancheWorkspaceConformanceIssue,
  CodevalancheWorkspaceConformanceReport,
} from "./workspaceSchemas.ts"
import { createWorkspaceIndexService } from "./codeIntelligence/workspaceIndexService.ts"
import type { CodevalancheWorkspaceInventoryFile } from "./workspaceInventory.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import { findLikelyUtf8MojibakeSnippet } from "./workspaceTextEncoding.ts"
import {
  collectWorkspaceBlockingConformanceIssues,
  normalizeConformancePath,
} from "./workspaceConformanceBlockingIssues.ts"

type InventoryFile = CodevalancheWorkspaceInventoryFile

function hasInventoryContent(file: InventoryFile): file is InventoryFile & { content: string } {
  return file.content !== null
}

export async function buildWorkspaceConformanceReport(
  workspaceId: string,
): Promise<CodevalancheWorkspaceConformanceReport> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const inventory = await collectWorkspaceInventoryFiles(workspace.rootDir)
  return buildWorkspaceConformanceReportFromInventory({ workspaceId: workspace.id, inventory })
}

export function buildWorkspaceConformanceReportFromInventory(input: {
  workspaceId: string
  inventory: InventoryFile[]
}): CodevalancheWorkspaceConformanceReport {
  const issues = collectConformanceIssues(input.inventory)
  issues.sort((left, right) => left.id.localeCompare(right.id))
  const errorCount = issues.filter((issue) => issue.severity === "error").length

  return {
    workspaceId: input.workspaceId,
    summary: {
      issueCount: issues.length,
      errorCount,
      warningCount: issues.length - errorCount,
    },
    gate: buildConformanceGate(issues),
    issues,
    generatedAt: new Date().toISOString(),
  }
}

function collectConformanceIssues(files: InventoryFile[]): CodevalancheWorkspaceConformanceIssue[] {
  const issues: CodevalancheWorkspaceConformanceIssue[] = [
    ...collectWorkspaceBlockingConformanceIssues(files),
    ...collectMissingStaticAssetIssues(
      files,
      new Set(files.filter(hasInventoryContent).map((file) => normalizeConformancePath(file.path))),
    ),
    ...collectTextEncodingIssues(files),
  ]

  for (const file of files) {
    if (file.content === null) continue
    const filePath = normalizeConformancePath(file.path)
    if (/@provenance\s+(?:fallback_generated|agent_loop_fallback|runtime_fix_placeholder)/.test(file.content)) {
      issues.push({
        id: `${filePath}:fallback`,
        category: "fallback",
        severity: "warning",
        sourceFile: filePath,
        message: "This file came from a fallback path and should be reviewed before handoff.",
      })
    }
  }
  return uniqueIssues(issues)
}

function collectTextEncodingIssues(files: InventoryFile[]): CodevalancheWorkspaceConformanceIssue[] {
  return files.filter(hasInventoryContent).flatMap((file) => {
    const snippet = findLikelyUtf8MojibakeSnippet(file.content)
    if (!snippet) return []
    const sourceFile = normalizeConformancePath(file.path)
    return [{
      id: `${sourceFile}:text-encoding-mojibake`,
      category: "product_quality" as const,
      severity: "warning" as const,
      sourceFile,
      message: `Text contains probable UTF-8 mojibake near "${snippet}". Rewrite the affected text as valid Unicode or plain ASCII.`,
    }]
  })
}

function collectMissingStaticAssetIssues(files: InventoryFile[], availablePaths: Set<string>) {
  const issues: CodevalancheWorkspaceConformanceIssue[] = []
  for (const file of files) {
    if (file.content === null) continue
    const htmlPath = normalizeConformancePath(file.path)
    if (!htmlPath.endsWith(".html")) continue
    const references: string[] = []
    for (const tag of file.content.matchAll(/<script\b[^>]*>/gi)) {
      const value = readHtmlAttribute(tag[0], "src")
      if (value) references.push(value)
    }
    for (const tag of file.content.matchAll(/<link\b[^>]*>/gi)) {
      if (!/\brel\s*=\s*(?:["'][^"']*stylesheet[^"']*["']|[^\s>]*stylesheet[^\s>]*)/i.test(tag[0])) continue
      const value = readHtmlAttribute(tag[0], "href")
      if (value) references.push(value)
    }
    const missing = references
      .map((reference) => resolveLocalStaticAssetPath(htmlPath, reference))
      .filter((value): value is string => Boolean(value) && !availablePaths.has(value!))
    if (missing.length > 0) {
      issues.push({
        id: `${htmlPath}:missing-static-asset`,
        category: "product_quality",
        severity: "warning",
        sourceFile: htmlPath,
        message: `Static HTML references missing local asset(s): ${[...new Set(missing)].slice(0, 6).join(", ")}.`,
      })
    }
  }
  return issues
}

function readHtmlAttribute(tag: string, name: "href" | "src") {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)
  return (match?.[1] || match?.[2] || match?.[3] || "").trim()
}

function resolveLocalStaticAssetPath(htmlPath: string, reference: string) {
  const clean = reference.trim().split(/[?#]/)[0] || ""
  if (!clean || clean.startsWith("#") || clean.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null
  const joined = clean.startsWith("/") ? clean.slice(1) : path.posix.join(path.posix.dirname(htmlPath), clean)
  const normalized = normalizeConformancePath(path.posix.normalize(joined))
  return !normalized || normalized === "." || normalized.startsWith("../") ? null : normalized
}

function uniqueIssues(issues: CodevalancheWorkspaceConformanceIssue[]) {
  return [...new Map(issues.map((issue) => [issue.id, issue])).values()]
}

function buildConformanceGate(issues: CodevalancheWorkspaceConformanceIssue[]): CodevalancheWorkspaceConformanceGate {
  const blockers = issues.filter((issue) => issue.severity === "error").map((issue) => `${issue.sourceFile}: ${issue.message}`)
  const warnings = issues.filter((issue) => issue.severity === "warning").map((issue) => `${issue.sourceFile}: ${issue.message}`)
  return { status: blockers.length > 0 ? "blocked" : warnings.length > 0 ? "warn" : "pass", blockers, warnings }
}

async function collectWorkspaceInventoryFiles(workspaceRoot: string): Promise<CodevalancheWorkspaceInventoryFile[]> {
  const index = await createWorkspaceIndexService().indexWorkspace({ workspaceRoot })
  return index.files.map((file) => ({
    path: file.path,
    content: file.content,
    sizeBytes: file.sizeBytes,
    skipReason: file.skipReason,
  }))
}
