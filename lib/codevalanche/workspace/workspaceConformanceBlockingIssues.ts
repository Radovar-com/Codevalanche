import path from "node:path"

import type { CodevalancheWorkspaceConformanceIssue } from "./schemas/conformance.ts"
import type { CodevalancheWorkspaceInventoryFile } from "./workspaceInventory.ts"

type InventoryFile = CodevalancheWorkspaceInventoryFile

export function collectWorkspaceBlockingConformanceIssues(
  files: InventoryFile[],
): CodevalancheWorkspaceConformanceIssue[] {
  const availablePaths = new Set(
    files.filter((file) => file.content !== null).map((file) => normalizeConformancePath(file.path)),
  )
  return [
    ...collectLocalImportIssues(files, availablePaths),
    ...collectSecretIssues(files),
  ]
}

function collectLocalImportIssues(
  files: InventoryFile[],
  availablePaths: Set<string>,
): CodevalancheWorkspaceConformanceIssue[] {
  const issues: CodevalancheWorkspaceConformanceIssue[] = []
  for (const file of files) {
    if (file.content === null || !/\.[cm]?[jt]sx?$/.test(file.path)) continue
    const sourcePath = normalizeConformancePath(file.path)
    for (const specifier of collectModuleSpecifiers(file.content)) {
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) continue
      const unresolved = resolveLocalModulePath(sourcePath, specifier, availablePaths)
      if (unresolved === null) continue
      const escaped = unresolved.startsWith("../") || path.posix.isAbsolute(unresolved)
      issues.push({
        id: `${sourcePath}:${escaped ? "unsafe-import" : "missing-import"}:${specifier}`,
        category: escaped ? "path" : "imports",
        severity: "error",
        sourceFile: sourcePath,
        message: escaped
          ? `Local import escapes the workspace: ${specifier}.`
          : `Local import cannot be resolved: ${specifier}.`,
      })
    }
  }
  return issues
}

function collectModuleSpecifiers(content: string) {
  const values: string[] = []
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) if (match[1]) values.push(match[1])
  }
  return [...new Set(values)]
}

function resolveLocalModulePath(sourcePath: string, specifier: string, availablePaths: Set<string>) {
  const withoutQuery = specifier.split(/[?#]/)[0] || ""
  const base = withoutQuery.startsWith("@/")
    ? withoutQuery.slice(2)
    : path.posix.join(path.posix.dirname(sourcePath), withoutQuery)
  const normalized = normalizeConformancePath(path.posix.normalize(base))
  if (normalized.startsWith("../") || path.posix.isAbsolute(normalized)) return normalized
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".scss"]
  const candidates = extensions.flatMap((extension) => [
    `${normalized}${extension}`,
    `${normalized}/index${extension}`,
  ])
  return candidates.some((candidate) => availablePaths.has(candidate)) ? null : normalized
}

function collectSecretIssues(files: InventoryFile[]): CodevalancheWorkspaceConformanceIssue[] {
  const secretPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bghp_[A-Za-z0-9]{30,}\b|\bxox[baprs]-[A-Za-z0-9-]{20,}\b|\bsk-[A-Za-z0-9]{24,}\b/
  return files.filter((file) => file.content !== null && secretPattern.test(file.content)).map((file) => ({
    id: `${normalizeConformancePath(file.path)}:embedded-secret`,
    category: "security" as const,
    severity: "error" as const,
    sourceFile: normalizeConformancePath(file.path),
    message: "A credential-like value is embedded in source. Use runtime secret configuration instead.",
  }))
}

export function normalizeConformancePath(value: string) {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "")
}
