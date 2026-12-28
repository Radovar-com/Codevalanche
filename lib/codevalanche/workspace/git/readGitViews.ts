import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, type CodevalancheRouteRequestInit } from "../../../client-runtime/codevalancheRouteRequest.ts"
import { z } from "zod"
import { codevalancheExecutionPathKey } from "../workspaceExecutionContext.ts"
import { unknownRows } from "../../../core/replyRows.ts"
import {
  gitReadMethod, GitChangedFiles, GitFileLineTotals, GitLoggedCommit, GitPatchText, GitListedReference, GitWorktree, GitWorktreeHold, GitWorktreePrune,
} from "../../../generated/contracts/workspace-routes/git-reads.ts"

const granted = z.literal(true)
const historyPage = z.object({ ok: granted, history: unknownRows, more: z.boolean().optional() })
export const gitObjectId = GitLoggedCommit.shape.sha.unwrap().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/u)
const row = GitLoggedCommit.extend({
  sha: gitObjectId,
  createdAt: GitLoggedCommit.shape.createdAt.unwrap().catch(""),
  author: GitLoggedCommit.shape.author.unwrap().catch(""),
  subject: GitLoggedCommit.shape.subject.unwrap().catch(""),
})
const file = GitFileLineTotals.extend({ path: GitFileLineTotals.shape.path.min(1) })
const summary = GitChangedFiles.partial({ binaryFiles: true, renamedFiles: true }).extend({ files: unknownRows })
const comparison = z.object({ ok: granted, compare: summary.extend({ base: z.string().min(1), mergeBase: gitObjectId }) })
const commit = z.object({ ok: granted, commit: summary.extend({ sha: gitObjectId }) })
const diff = z.object({ ok: granted, diff: GitPatchText.partial({ binary: true }) })
const reference = GitListedReference.pick({ shortName: true, objectName: true, isHead: true })
  .extend({ shortName: GitListedReference.shape.shortName.min(1) })
const refs = z.object({ ok: granted, branches: z.object({ branches: unknownRows, remoteBranches: unknownRows }) })

function readable<T>(values: unknown[], schema: z.ZodType<T>) {
  const valid: T[] = []
  for (const value of values) {
    const parsed = schema.safeParse(value)
    if (parsed.success) valid.push(parsed.data)
  }
  return valid
}

function requireReadable(total: number, valid: number) {
  if (total && !valid) throw Error("git_read_invalid")
  return total !== valid
}

export function readGitPage(value: unknown) {
  const parsed = historyPage.parse(value)
  const history = readable(parsed.history, row)
  // Pagination skips the rows actually consumed, including any unreadable rows.
  const consumed = parsed.history.length
  return { history, more: parsed.more === true && consumed > 0, consumed,
    incomplete: requireReadable(consumed, history.length) }
}

function readSummary<T extends z.infer<typeof summary>>(value: T) {
  const { files: raw, ...rest } = value
  const files = readable(raw, file)
  return { ...rest, files, incomplete: requireReadable(raw.length, files.length) || files.length !== value.filesChanged }
}

export function readGitComparison(value: unknown) {
  return readSummary(comparison.parse(value).compare)
}

export function readGitCommit(value: unknown) {
  return readSummary(commit.parse(value).commit)
}

export function readGitPatch(value: unknown) {
  return diff.parse(value).diff.patch
}

export function readGitBranches(value: unknown) {
  const raw = refs.parse(value).branches
  const branches = readable(raw.branches, reference)
  const remoteBranches = readable(raw.remoteBranches, reference)
  return { branches, remoteBranches, incomplete: requireReadable(
    raw.branches.length + raw.remoteBranches.length, branches.length + remoteBranches.length) }
}

export async function requestGitView<T>(
  request: (route: string, init?: CodevalancheRouteRequestInit) => Promise<Response>,
  route: string, parse: (value: unknown) => T,
) {
  const response = await request(route, {
    method: gitReadMethod, cache: "no-store", timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS,
  })
  if (!response.ok) throw Error("git_read_failed")
  const value: unknown = await response.json()
  return parse(value)
}

const refText = GitListedReference.shape.refName.min(1)
const pickerFields = GitListedReference.pick({
  isHead: true, upstream: true, subject: true, committerDateIso: true,
  refName: true, shortName: true, scope: true,
}).extend({ shortName: refText })
const localRef = pickerFields.extend({
  scope: z.literal("local").optional(), checkedOutInWorktree: refText.nullable(),
}).refine(row => row.refName === "refs/heads/" + row.shortName)
const remoteRef = pickerFields.extend({
  scope: z.literal("remote").optional(), isHead: GitListedReference.shape.isHead.optional(),
}).refine(row => row.refName === "refs/remotes/" + row.shortName)
const worktree = GitWorktree.extend({
  path: GitWorktree.shape.path.min(1),
  locked: GitWorktreeHold.extend({ locked: z.literal(true) }).nullable(),
  prunable: GitWorktreePrune.extend({ prunable: z.literal(true) }).nullable(),
})
const checkout = z.object({
  ok: granted, branches: refs.shape.branches.extend({ worktrees: unknownRows }), error: z.never().optional(),
})
const gitRefusal = z.object({ ok: z.literal(false), code: z.string().optional(), error: z.string().optional() })

function uniqueRows<T>(rows: T[], key: (row: T) => string) {
  const seen = new Set<string>()
  return rows.filter(row => {
    const id = key(row)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

export function readGitPicker(value: unknown, httpOk: boolean) {
  const page = httpOk && checkout.safeParse(value).data
  if (!page) return gitRefusal.safeParse(value).data ?? { ok: false as const, code: "branches_unavailable", error: undefined }
  const raw = page.branches
  const branches = uniqueRows(readable(raw.branches, localRef), row => row.refName)
  const remoteBranches = uniqueRows(readable(raw.remoteBranches, remoteRef), row => row.refName)
  const worktrees = uniqueRows(readable(raw.worktrees, worktree), row => row.path)
  // The host chooses the first worktree holding the ref. Older replies may
  // provide only the explicit holder without a corresponding worktree row.
  const holders = new Map<string, string>()
  for (const row of worktrees) {
    if (row.branch && !holders.has(row.branch)) holders.set(row.branch, row.path)
  }
  const listed = new Map(worktrees.map(tree => [tree.path, tree.branch]))
  const disputed = branches.filter(row => row.isHead).length > 1 || branches.some(row => {
    const path = row.checkedOutInWorktree
    if (holders.has(row.refName)) return holders.get(row.refName) !== path
    return path !== null && listed.has(path) && listed.get(path) !== row.refName
  })
  const before = raw.branches.length + raw.remoteBranches.length + raw.worktrees.length
  const after = branches.length + remoteBranches.length + worktrees.length
  if (before && !after) return { ok: false as const, code: "branches_unavailable", error: undefined }
  return { ok: true as const, branches: { branches, remoteBranches, worktrees }, incomplete: disputed || before !== after }
}

export function watchGitPicker(
  request: typeof fetch,
  route: string,
  publish: (page: ReturnType<typeof readGitPicker> | null) => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  async function load() {
    let page: ReturnType<typeof readGitPicker> | null = null
    try {
      const response = await request(route, { method: gitReadMethod, cache: "no-store", signal })
      if (signal.aborted) return
      const value: unknown = await response.json()
      if (signal.aborted) return
      page = readGitPicker(value, response.ok)
    } catch {
      if (signal.aborted) return
    }
    publish(page)
  }
  void load()
  return () => controller.abort()
}

const sidebarName = GitListedReference.shape.shortName.refine(name => name.length > 0 && name.trim() === name)
const sidebarRef = GitListedReference.pick({ shortName: true }).extend({
  shortName: sidebarName, refName: refText.optional(), scope: z.literal("local").optional(),
}).refine(row => row.refName === undefined || row.refName === "refs/heads/" + row.shortName)
const sidebarTree = worktree.extend({
  path: worktree.shape.path.refine(path => Boolean(path.trim())),
  branch: sidebarName.nullable(),
  detached: worktree.shape.detached.default(false), bare: worktree.shape.bare.default(false),
  locked: worktree.shape.locked.default(null), prunable: worktree.shape.prunable.default(null),
}).refine(row => !row.branch || (!row.detached && !row.bare))
const sidebarPage = checkout.extend({
  branches: z.object({ branches: z.array(sidebarRef), worktrees: z.array(sidebarTree) }),
})
const notInitialized = gitRefusal.extend({ code: z.literal("repository_not_initialized") })

export function readGitSidebarBranches(value: unknown, httpOk: boolean, status: number) {
  if (!httpOk) return { view: null, cacheable: status === 409 && notInitialized.safeParse(value).success }
  const page = sidebarPage.safeParse(value).data
  if (!page) return { view: null, cacheable: false }
  // The first checkout is the main one. Skipping a bad row can change the target.
  const { branches, worktrees } = page.branches
  if (new Set(worktrees.map(row => codevalancheExecutionPathKey(row.path))).size !== worktrees.length
    || new Set(branches.map(row => row.shortName)).size !== branches.length) return { view: null, cacheable: false }
  return { view: page.branches, cacheable: true }
}
