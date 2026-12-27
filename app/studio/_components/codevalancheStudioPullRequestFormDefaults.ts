/**
 * codevalancheStudioPullRequestFormDefaults.ts
 *
 * Pure defaults builder for the short PR form and one-click "Commit & PR"
 * flow: derives branch mode, branch name, commit message fallback, PR title,
 * and PR description automatically so the user only reviews and confirms.
 * Never targets the repository's default branch for pushing or PR creation.
 */

import { PR_TITLE_UTF16 } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { truncateCodevalancheText } from "../../../lib/codevalanche/text/codevalancheTextBoundary.ts"

export type PullRequestFormGitContext = {
  readonly currentBranch: string | null
  readonly defaultBranch: string | null
  readonly branchPrefix?: string | null
  readonly changedPaths: readonly string[]
  readonly lastCommitSubject?: string | null
  readonly conversationTitle?: string | null
  readonly suggestedCommitMessage?: string | null
  readonly generatedTitle?: string | null
  readonly generatedBody?: string | null
}

export type PullRequestFormDefaults = {
  readonly branchMode: "create" | "attach"
  readonly branchName: string
  readonly commitMessage: string
  readonly title: string
  readonly body: string
}

function slugifyBranchSegment(raw: string): string {
  const cleaned = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "")
  return cleaned || "changes"
}

export function buildFallbackCommitMessage(input: {
  readonly changedPaths: readonly string[]
  readonly conversationTitle?: string | null
}): string {
  const title = input.conversationTitle?.trim()
  if (title && title.length >= 4) {
    return truncateCodevalancheText(title, 72)
  }
  const files = input.changedPaths
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.split(/[\\/]/).at(-1) || p)
  if (files.length === 0) return "Update workspace changes"
  if (files.length === 1) return truncateCodevalancheText(`Update ${files[0]}`, 72)
  if (files.length === 2) return truncateCodevalancheText(`Update ${files[0]} and ${files[1]}`, 72)
  return truncateCodevalancheText(`Update ${files[0]} and ${files.length - 1} more files`, 72)
}

export function buildFallbackPullRequestBody(input: {
  readonly changedPaths: readonly string[]
  readonly commitMessage: string
}): string {
  const lines: string[] = ["## Summary", "", `- ${input.commitMessage.split("\n")[0]?.trim() || "Workspace changes"}`]
  const files = input.changedPaths.map((p) => p.trim()).filter(Boolean)
  if (files.length > 0) {
    lines.push("", "## Changed files", "")
    for (const file of files.slice(0, 12)) {
      lines.push(`- \`${file}\``)
    }
    if (files.length > 12) {
      lines.push(`- …and ${files.length - 12} more files`)
    }
  }
  return lines.join("\n")
}

export function buildShortPullRequestFormDefaults(
  input: PullRequestFormGitContext,
): PullRequestFormDefaults {
  const defaultBranch = (input.defaultBranch?.trim() || "main")
  const currentBranch = input.currentBranch?.trim() || ""
  const isOnDefaultBranch = !currentBranch || currentBranch === defaultBranch || currentBranch === "HEAD"

  const commitMessage = (
    input.suggestedCommitMessage?.trim()
    || input.lastCommitSubject?.trim()
    || buildFallbackCommitMessage({
      changedPaths: input.changedPaths,
      conversationTitle: input.conversationTitle,
    })
  )
  const commitSubject = commitMessage.split("\n")[0]?.trim() || commitMessage

  const prefix = (input.branchPrefix?.trim() || "feat").replace(/^\/+|\/+$/g, "")
  const slugSource = input.conversationTitle?.trim() || commitSubject || input.changedPaths[0] || "changes"
  const createdBranch = prefix ? `${prefix}/${slugifyBranchSegment(slugSource)}` : slugifyBranchSegment(slugSource)

  const branchMode: "create" | "attach" = isOnDefaultBranch ? "create" : "attach"
  const branchName = isOnDefaultBranch ? createdBranch : currentBranch

  const title = truncateCodevalancheText(
    input.generatedTitle?.trim()
    || input.lastCommitSubject?.trim()
    || commitSubject,
    PR_TITLE_UTF16,
  )

  const body = (
    input.generatedBody?.trim()
    || buildFallbackPullRequestBody({
      changedPaths: input.changedPaths,
      commitMessage,
    })
  )

  return {
    branchMode,
    branchName,
    commitMessage,
    title,
    body,
  }
}
