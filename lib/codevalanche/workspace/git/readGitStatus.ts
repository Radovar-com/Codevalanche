import { z } from "zod"
import {
  GitChangedCount, GitChangedPath, GitChanges, GitReadRefusal, GitStatus, GitWarning,
} from "../../../generated/contracts/workspace-routes/git-reads.ts"

const token = GitStatus.shape.statusToken.min(1)
const path = GitChangedPath.shape.path.min(1)
const changedRows = z.array(GitChangedPath.extend({ path }))
const changedPaths = z.array(GitChangedPath.pick({ path: true }).extend({ path }))
const groups = GitStatus.pick({ staged: true, unstaged: true, untracked: true })
  .extend({ staged: changedPaths, unstaged: changedPaths, untracked: changedPaths })
const statusSuccess = { ok: z.literal(true), error: z.never().optional(), code: z.never().optional() }
const countReply = GitChangedCount.extend(statusSuccess)
const remoteReply = GitChanges.extend({ ...statusSuccess, changes: groups })
const statusFailure = GitReadRefusal.partial().extend({
  ok: z.literal(false).optional(),
  code: z.string().optional(), repositoryRoot: z.string().optional(),
})

export function gitReadFailure(value: unknown, status?: number) {
  const reply = statusFailure.safeParse(value).data
  const kind: "unavailable" | "refused" | "invalid" = status === 405 || status === 501 || (status === 404 && !reply?.code && !reply?.error)
    ? "unavailable" : reply?.error || reply?.code ? "refused" : "invalid"
  return { ...reply, ok: false as const, kind } as const
}

const snapshot = GitStatus.partial({
  detached: true, upstream: true, ahead: true, behind: true, branch: true,
}).extend({
  statusToken: token, repositoryRoot: GitStatus.shape.repositoryRoot.min(1),
  trackedAppStateWarning: GitWarning.extend({ code: z.literal("app_state_already_tracked") }).nullish(),
  agentCopyReadOnly: z.boolean().optional(),
  staged: changedRows, unstaged: changedRows, untracked: changedRows,
})

function reader<T>(changes: z.ZodType<T>) {
  const valid = GitChanges.extend({ ...statusSuccess, changes: z.unknown() })
  return (value: unknown, status?: number): { ok: true; changes: T; error?: never; code?: never; repositoryRoot?: never } |
    { ok: false; kind: 'refused' | 'invalid' | 'unavailable'; changes?: never; code?: string; error?: string; repositoryRoot?: string } => {
    const reply = valid.safeParse(value)
    if (reply.success && (status === undefined || (status >= 200 && status < 300))) {
      const checked = changes.safeParse(reply.data.changes)
      if (checked.success) return { ok: true, changes: checked.data }
    }
    return gitReadFailure(value, status)
  }
}

export const readGitStatus = reader(snapshot)
export const readGitPaths = reader(groups)
export const readGitReview = reader(groups.extend({ statusToken: token }))
export const readGitStage = reader(GitStatus.pick({ statusToken: true }).extend({ statusToken: token }))

export function countChangedPaths(changes: {
  readonly staged: readonly { path: string }[]
  readonly unstaged: readonly { path: string }[]
  readonly untracked: readonly { path: string }[]
}): number {
  return new Set([...changes.staged, ...changes.unstaged, ...changes.untracked].map(change => change.path)).size
}

export function readGitChangedCount(value: unknown, remote: boolean): number | null {
  if (!remote) return countReply.safeParse(value).data?.changedFileCount ?? null
  const body = remoteReply.safeParse(value).data
  return body ? countChangedPaths(body.changes) : null
}
