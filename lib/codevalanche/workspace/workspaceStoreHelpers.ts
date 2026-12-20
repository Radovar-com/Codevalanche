import { getEnvironment } from '../../config/environment.ts'
import fs from "node:fs/promises"

import { initializeWorkspaceGitRepo } from "./workspaceGit.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "./workspaceInternalMetadataPath.ts"

const IGNORED_SCAFFOLD_ENTRIES = new Set([".creator", ".git", "node_modules", ".next"])
const MANIFEST_FILENAME = "workspace.json"

export function slugifyWorkspaceName(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "workspace"
}

export function normalizeWorkspaceBrief(value?: string) {
  return value ?? ""
}

export function normalizeWorkspaceProjectContextId(value?: string | null): string | null {
  if (value === null || value === undefined) {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

export async function tryInitializeWorkspaceGit(workspaceDir: string) {
  if (getEnvironment().CODEVALANCHE_WORKSPACE_GIT_INIT === "0") {
    return false
  }

  try {
    await initializeWorkspaceGitRepo(workspaceDir)
    return true
  } catch {
    return false
  }
}

export async function shouldScaffoldCodevalancheWorkspaceTemplate(workspaceDir: string) {
  try {
    const entries = await fs.readdir(/*turbopackIgnore: true*/ workspaceDir, { withFileTypes: true })
    return entries.every((entry) => IGNORED_SCAFFOLD_ENTRIES.has(entry.name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true
    throw error
  }
}

export function getWorkspaceManifestPath(workspaceRoot: string) {
  return resolveCodevalancheWorkspaceInternalMetadataPath(workspaceRoot, MANIFEST_FILENAME)
}

export async function workspaceManifestExists(workspaceRoot: string) {
  try {
    await fs.access(/*turbopackIgnore: true*/ getWorkspaceManifestPath(workspaceRoot))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false
    throw error
  }
}
