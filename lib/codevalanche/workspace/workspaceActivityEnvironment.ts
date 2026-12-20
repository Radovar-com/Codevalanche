import { execCodevalancheSterileGit } from "./git/codevalancheSterileGit.ts"
import type { CodevalancheWorkspaceActivityEnvironmentSnapshot } from "./workspaceActivityReadContract.ts"
import {
  inspectWorkspaceGitRepository,
  isOptionalCodevalancheGitInspectionFailure,
  readWorkspaceGitStatus,
} from "./workspaceGit.ts"

export type { CodevalancheWorkspaceActivityEnvironmentSnapshot } from "./workspaceActivityReadContract.ts"

/** Reads the live folder instead of the manifest's historical gitInitialized flag. */
export async function readCodevalancheWorkspaceActivityEnvironment(input: {
  workspaceRoot: string
}): Promise<CodevalancheWorkspaceActivityEnvironmentSnapshot> {
  try {
    const repository = await inspectWorkspaceGitRepository(input.workspaceRoot)
    if (!repository.initialized) return emptyActivityEnvironmentSnapshot()

    const status = await readWorkspaceGitStatus({ workspaceRoot: input.workspaceRoot })
    const repositoryRemote = await readCodevalancheWorkspaceRepositoryRemote(input.workspaceRoot)
    const changedPaths = new Set([
      ...status.staged.map((entry) => entry.path),
      ...status.unstaged.map((entry) => entry.path),
      ...status.untracked.map((entry) => entry.path),
    ])
    const totals = status.diffTotals
    return {
      generatedAt: new Date().toISOString(),
      isGitRepo: true,
      repositoryRoot: status.repositoryRoot,
      branch: status.branch,
      detached: status.detached,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
      additions: totals ? totals.staged.linesAdded + totals.unstaged.linesAdded : null,
      deletions: totals ? totals.staged.linesDeleted + totals.unstaged.linesDeleted : null,
      changedFileCount: changedPaths.size,
      repository: repositoryRemote,
    }
  } catch (error) {
    if (!isOptionalCodevalancheGitInspectionFailure(error)) throw error
    return emptyActivityEnvironmentSnapshot()
  }
}

function emptyActivityEnvironmentSnapshot(): CodevalancheWorkspaceActivityEnvironmentSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    isGitRepo: false,
    repositoryRoot: null,
    branch: null,
    detached: false,
    upstream: null,
    ahead: null,
    behind: null,
    additions: null,
    deletions: null,
    changedFileCount: 0,
    repository: null,
  }
}

async function readCodevalancheWorkspaceRepositoryRemote(workspaceRoot: string) {
  try {
    const { stdout } = await execCodevalancheSterileGit(["remote", "-v"], { cwd: workspaceRoot })
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim())
      if (!match) continue
      const normalized = normalizeCodevalancheGitRemote(match[2] as string)
      if (normalized) return normalized
    }
  } catch {
    // A missing or unsupported remote is an absent optional section, not a
    // reason to hide live local Git state.
  }
  return null
}

export function normalizeCodevalancheGitRemote(value: string): {
  nameWithOwner: string
  url: string
} | null {
  const trimmed = typeof value === "string" ? value.trim() : ""
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(trimmed)
  const https = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(trimmed)
  const match = ssh || https
  if (!match) return null
  const owner = match[1] as string
  const repository = match[2] as string
  return {
    nameWithOwner: `${owner}/${repository}`,
    url: `https://github.com/${owner}/${repository}`,
  }
}
