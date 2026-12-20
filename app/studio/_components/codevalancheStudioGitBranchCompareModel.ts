// f29 (pas 2, lot 5, 20 Nov 2026): "what did this branch change since it left
// <branch>". Pure: the branches the person can compare with, the
// one picked first, and the two requests the Compare tab makes.
import type { CodevalancheGitBranchReadModel } from "@/lib/codevalanche/workspace/git/gitStatusWorktrees"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { scopeCodevalancheAgentCopyUrl } from "./codevalancheStudioAgentCopyScope.ts"

export type CodevalancheStudioGitCompareFile = {
  readonly path: string
  readonly originPath: string | null
  readonly added: number | null
  readonly deleted: number | null
  readonly binary: boolean
}

export type CodevalancheStudioGitCompareResult = {
  readonly base: string
  readonly mergeBase: string
  readonly files: readonly CodevalancheStudioGitCompareFile[]
  readonly filesChanged: number
  readonly linesAdded: number
  readonly linesDeleted: number
}

/**
 * Every branch other than the one checked out here: local ones first, then the
 * remote ones (`origin/HEAD` is only an alias, so it is left out).
 */
export function listCodevalancheStudioGitCompareBases(model: CodevalancheGitBranchReadModel | null): readonly string[] {
  if (!model) return []
  const local = model.branches.filter((branch) => !branch.isHead).map((branch) => branch.shortName)
  const remote = model.remoteBranches.map((branch) => branch.shortName).filter((name) => !/\/HEAD$/u.test(name))
  return [...new Set([...local, ...remote])]
}

/**
 * The branch picked before the person chooses: the remote's default branch
 * (where a pull request would most likely go), else a usual trunk name, else the first.
 */
export function pickCodevalancheStudioGitCompareBase(model: CodevalancheGitBranchReadModel | null): string | null {
  const bases = listCodevalancheStudioGitCompareBases(model)
  if (!bases.length || !model) return null
  // `origin/HEAD` points at the remote's default branch: the one at the same commit.
  const remoteDefault = model.remoteBranches.find((branch) => /\/HEAD$/u.test(branch.shortName))
  const defaultName = remoteDefault
    ? model.remoteBranches.find((branch) => branch !== remoteDefault && branch.objectName === remoteDefault.objectName)?.shortName ?? null
    : null
  if (defaultName) {
    const local = defaultName.replace(/^[^/]+\//u, "")
    if (bases.includes(local)) return local
    if (bases.includes(defaultName)) return defaultName
  }
  for (const usual of ["main", "master", "trunk", "develop"]) if (bases.includes(usual)) return usual
  return bases[0] ?? null
}

export function buildCodevalancheStudioGitCompareUrl(workspaceId: string, base: string, path?: string): string {
  const query = new URLSearchParams(path === undefined ? { view: "branch-compare", base } : { view: "branch-diff", base, path })
  return buildCodevalancheStudioGitReadUrl(workspaceId, query)
}

export function buildCodevalancheStudioGitReadUrl(workspaceId: string, query: URLSearchParams): string {
  const endpoint = codevalancheRoutePath("/api/codevalanche/workspaces/:param/git", workspaceId)
  return scopeCodevalancheAgentCopyUrl(`${endpoint}?${query.toString()}`)
}
