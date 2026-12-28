import { z } from "zod"
import { GitChangedPath, GitSavedCommit as commitWire, GitCommitReply, GitDiffControl, GitHunkSummary as hunkWire, GitFilePatchView, GitFileDiffReply } from "../../../generated/contracts/workspace-routes/git-reads.ts"
import { readGitActivityResult } from "./readGitActivity.ts"
import { gitReadFailure, readGitStatus } from "./readGitStatus.ts"
import { gitObjectId } from "./readGitViews.ts"

const paths = z.array(GitChangedPath.shape.path.min(1))
const commit = commitWire.extend({
  sha: gitObjectId, message: commitWire.shape.message.min(1), committedPaths: paths.min(1),
})
const mutation = GitCommitReply.pick({ commit: true }).extend({ commit: commit.optional() })
const hunk = hunkWire.extend({ header: hunkWire.shape.header.startsWith("@@ ") })
const control = GitDiffControl.extend({
  nextOverrideParam: z.enum(["1", "0"]),
}).refine(value => value.nextOverrideParam === (value.pressed ? "0" : "1"))
// Older hosts can report just the patch, without whitespace metadata or hunks.
const patch = GitFilePatchView.partial({ binary: true, hunksShown: true }).extend({
  whitespace: GitFilePatchView.shape.whitespace.partial().optional(),
  whitespaceControl: control.optional(), hunks: z.array(hunk).optional(),
})
const fileDiff = GitFileDiffReply.extend({
  ok: z.literal(true), error: z.never().optional(), code: z.never().optional(), diff: patch,
})
const legacyCheckout = z.object({
  ok: z.literal(true), result: z.object({ ok: z.literal(true), code: z.literal("complete") }).strict(),
}).strict()

export type GitCommitReceipt = z.infer<typeof commit>
export type ReviewedHunk = z.infer<typeof hunk>

type ReviewedChanges = {
  repositoryRoot: string
  headSha: string | null
  staged: readonly z.infer<typeof GitChangedPath>[]
  untracked: readonly { path: string }[]
}

function matchesCommitPaths(committed: string[], selection: unknown, reviewed: ReviewedChanges) {
  const request = paths.safeParse(selection ?? [])
  if (!request.success) return false
  const selected = new Set(request.data.map(path => path.replaceAll("\\", "/")))
  const expected = new Set(selected)
  const renamed = new Set<string>()
  for (const { path, indexStatus, renamedFrom } of reviewed.staged) {
    if (!selected.size) {
      expected.add(path)
      if (renamedFrom !== null) expected.add(renamedFrom)
    } else if (indexStatus === "R" && renamedFrom !== null) {
      renamed.add(renamedFrom)
      if (selected.has(path)) expected.add(renamedFrom)
    }
  }
  for (const path of committed) if (!expected.delete(path)) return false
  if (expected.size && selected.size) {
    for (const { path } of reviewed.untracked) {
      if (selected.has(path) && renamed.has(path)) expected.delete(path)
    }
  }
  return !expected.size
}

export function readGitChangesResult(value: unknown, request: Record<string, unknown>, reviewed: ReviewedChanges | null, status?: number) {
  const page = readGitStatus(value, status)
  if (!page.ok) return page
  const body = mutation.safeParse(value).data
  const invalid = { ok: false as const, kind: "invalid" as const, code: undefined, error: undefined }
  if (!body || (reviewed && page.changes.repositoryRoot !== reviewed.repositoryRoot)) return invalid
  if (request.action === "commit") {
    const message = typeof request.message === "string" ? request.message.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") : null
    if (!reviewed || !body.commit || body.commit.message !== message
      || body.commit.sha !== page.changes.headSha || body.commit.sha === reviewed.headSha
      || !matchesCommitPaths(body.commit.committedPaths, request.paths, reviewed)) return invalid
  } else if (body.commit) return invalid
  return { ...page, commit: body.commit }
}

function matchesHunks(diff: z.infer<typeof patch>) {
  const hunks = diff.hunks
  if (diff.hunksShown === false || !hunks?.length) return true
  let index = -1, added = 0, deleted = 0
  const complete = () => index < 0 || (hunks[index]?.added === added && hunks[index]?.deleted === deleted)
  for (const line of diff.patch.split("\n")) {
    if (line.startsWith("@@ ")) {
      if (!complete()) return false
      const part = hunks[++index]
      if (!part || part.index !== index || part.header !== line.replace(/\r+$/u, "")) return false
      added = deleted = 0
    } else if (index >= 0) {
      if (line.startsWith("+")) added++
      if (line.startsWith("-")) deleted++
    }
  }
  return index + 1 === hunks.length && complete()
}

export function readGitFileDiff(value: unknown, status?: number) {
  const page = fileDiff.safeParse(value).data
  if (page && (status === undefined || (status >= 200 && status < 300))) {
    const { whitespace, whitespaceControl } = page.diff
    if (matchesHunks(page.diff) && (whitespace?.ignoreWhitespace === undefined || !whitespaceControl
      || whitespaceControl.pressed === whitespace.ignoreWhitespace)) return page
  }
  return { ...gitReadFailure(value, status), diff: undefined }
}

export function readGitCheckout(value: unknown, httpOk: boolean, ref: string, root: string) {
  const page = readGitActivityResult(value, httpOk)
  if (!page.ok) return httpOk && legacyCheckout.safeParse(value).success ? { ok: true as const } : page
  const state = page.result.state
  const name = ref.replace(/^refs\/(?:heads|remotes)\//u, "")
  const current = state.currentBranch
  const tracked = ref.startsWith("refs/remotes/") && current && state.upstream === name && name.endsWith("/" + current)
  if (state.initialized && state.repositoryRoot === root && (current === name || tracked)) return { ok: true as const }
  return { ok: false as const, code: undefined, result: undefined, error: undefined }
}
