import path from "node:path"

import { runCodevalancheSterileGit } from "./codevalancheSterileGit.ts"
import { CodevalancheGitReadModelError } from "./gitStatusPorcelainV2.ts"
import { CodevalancheWorkspaceGitError } from "../workspaceGitModel.ts"

/**
 * Branch and worktree read model (V-222).
 *
 * The parsers here are pure and the fixtures behind them were captured from
 * this repository's real `git worktree list --porcelain` and `git for-each-ref`
 * output, not invented from the manual page.
 *
 * SEAM NOW CLOSED (lane W): `codevalancheSterileGit.ts` allow-lists `worktree` and
 * `for-each-ref`, admitting only `worktree list` and only the pinned
 * `for-each-ref` pattern/format vocabulary — every mutating `worktree` nested
 * subcommand is refused BY NAME before a process exists. This module still
 * refuses to grow its own `spawn`: the default capture port below is a binding
 * to that one door, and nothing here reaches `node:child_process`.
 */

type CodevalancheGitWorktreeLock = {
  readonly locked: true
  readonly reason: string | null
}

type CodevalancheGitWorktreePrunable = {
  readonly prunable: true
  readonly reason: string | null
}

export type CodevalancheGitWorktreeEntry = {
  /** Absolute, exactly as Git reported it (Git uses forward slashes here). */
  readonly path: string
  /** `null` for a bare worktree, which has no checked-out commit. */
  readonly headOid: string | null
  /** Full ref name, e.g. `refs/heads/main`. `null` when detached or bare. */
  readonly branch: string | null
  readonly detached: boolean
  readonly bare: boolean
  readonly locked: CodevalancheGitWorktreeLock | null
  readonly prunable: CodevalancheGitWorktreePrunable | null
}

export type CodevalancheGitRefScope = "local" | "remote" | "tag" | "other"

export type CodevalancheGitRefEntry = {
  readonly refName: string
  /** `refs/heads/x` → `x`; `refs/remotes/origin/x` → `origin/x`. */
  readonly shortName: string
  readonly scope: CodevalancheGitRefScope
  readonly objectName: string
  readonly objectType: string
  readonly upstream: string | null
  /** True for the ref HEAD points at in the worktree Git was asked from. */
  readonly isHead: boolean
  readonly committerDateIso: string | null
  readonly subject: string
}

type CodevalancheGitBranchEntry = CodevalancheGitRefEntry & {
  /** Absolute path of the worktree that has this branch checked out. */
  readonly checkedOutInWorktree: string | null
}

export type CodevalancheGitBranchReadModel = {
  readonly branches: readonly CodevalancheGitBranchEntry[]
  readonly remoteBranches: readonly CodevalancheGitRefEntry[]
  readonly tags: readonly CodevalancheGitRefEntry[]
  readonly worktrees: readonly CodevalancheGitWorktreeEntry[]
}

/**
 * Pinned so the parser and the command can never disagree. Field separator is
 * TAB and the record separator is LF: a ref name cannot contain either (Git's
 * own `check-ref-format` forbids control characters), and `%(subject)` — the
 * only field that may contain a TAB — is last and consumes the remainder.
 */
export const CODEVALANCHE_GIT_FOR_EACH_REF_FORMAT =
  "%(refname)%09%(objectname)%09%(objecttype)%09%(upstream:short)%09%(HEAD)%09%(committerdate:iso-strict)%09%(subject)"

export const CODEVALANCHE_GIT_WORKTREE_LIST_ARGS: readonly string[] = Object.freeze([
  "worktree",
  "list",
  "--porcelain",
  "-z",
])

export const CODEVALANCHE_GIT_FOR_EACH_REF_ARGS: readonly string[] = Object.freeze([
  "for-each-ref",
  `--format=${CODEVALANCHE_GIT_FOR_EACH_REF_FORMAT}`,
  "refs/heads",
  "refs/remotes",
  "refs/tags",
])

/** The seam an integrator binds to the sterile door once it allows these two. */
export type CodevalancheGitRefCapturePort = {
  captureWorktreeList(repositoryPath: string): Promise<string>
  captureForEachRef(repositoryPath: string): Promise<string>
}

/**
 * The default binding: both captures go through `runCodevalancheSterileGit` with the
 * frozen argument arrays above, copied (not passed by reference) so a callee
 * cannot mutate the pin. A non-zero exit is a typed refusal, never an empty
 * model — "no worktrees" and "the command failed" must not be the same answer.
 */
export function createCodevalancheGitRefCapturePort(options: {
  readonly timeoutMs?: number
} = {}): CodevalancheGitRefCapturePort {
  const capture = async (args: readonly string[], repositoryPath: string, what: string) => {
    const result = await runCodevalancheSterileGit([...args], {
      cwd: repositoryPath,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    if (result.exitCode !== 0 && isCodevalancheGitNotARepositoryOutput(result.stderr)) {
      // A project folder that is not a Git repository is the ordinary
      // "Initialize Git" state every other Git view answers with (409), not a
      // failed capture (502): the client stops asking and offers to initialize.
      throw new CodevalancheWorkspaceGitError(
        "repository_not_initialized",
        "This workspace is not the top level of a Git repository.",
      )
    }
    if (result.exitCode !== 0) {
      throw new CodevalancheGitReadModelError(
        "ref_capture_failed",
        `git ${what} exited ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim() || "no output"}`,
      )
    }
    return result.stdout
  }
  return {
    captureWorktreeList: (repositoryPath) =>
      capture(CODEVALANCHE_GIT_WORKTREE_LIST_ARGS, repositoryPath, "worktree list"),
    captureForEachRef: (repositoryPath) =>
      capture(CODEVALANCHE_GIT_FOR_EACH_REF_ARGS, repositoryPath, "for-each-ref"),
  }
}

/**
 * Git's own words for a folder outside every repository, as captured from
 * `git worktree list --porcelain` run in a plain folder:
 * `fatal: not a git repository (or any of the parent directories): .git`.
 */
export function isCodevalancheGitNotARepositoryOutput(stderr: string): boolean {
  return /^fatal: not a git repository\b/imu.test(stderr)
}

/**
 * End-to-end read: capture both, parse both, join them.
 *
 * The two captures are sequential on purpose. Running them concurrently would
 * let a checkout land between them and produce a model where a branch is bound
 * to a worktree that no longer holds it — a join is only as honest as the
 * consistency of its two sides, and sequential-then-joined is the cheapest
 * ordering whose staleness is bounded and in one direction.
 */
export async function readCodevalancheGitBranchReadModel(input: {
  readonly repositoryPath: string
  readonly port?: CodevalancheGitRefCapturePort
  readonly timeoutMs?: number
}): Promise<CodevalancheGitBranchReadModel> {
  const port = input.port ?? createCodevalancheGitRefCapturePort(
    input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs },
  )
  const worktrees = parseCodevalancheGitWorktreeListPorcelain(
    await port.captureWorktreeList(input.repositoryPath),
  )
  const refs = parseCodevalancheGitForEachRefRecords(
    await port.captureForEachRef(input.repositoryPath),
  )
  return buildCodevalancheGitBranchReadModel({ refs, worktrees })
}

const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export function parseCodevalancheGitWorktreeListPorcelain(
  raw: string,
): readonly CodevalancheGitWorktreeEntry[] {
  const entries: CodevalancheGitWorktreeEntry[] = []
  // NUL framing preserves newlines in worktree paths and lock reasons. Keep
  // line framing for historical captures and injected read ports.
  const lines = raw.includes("\0") ? raw.split("\0") : raw.split(/\r?\n/)

  let current: {
    path: string
    headOid: string | null
    branch: string | null
    detached: boolean
    bare: boolean
    locked: CodevalancheGitWorktreeLock | null
    prunable: CodevalancheGitWorktreePrunable | null
  } | null = null

  const flush = () => {
    if (!current) return
    entries.push({
      path: current.path,
      headOid: current.headOid,
      branch: current.branch,
      detached: current.detached,
      bare: current.bare,
      locked: current.locked,
      prunable: current.prunable,
    })
    current = null
  }

  for (const line of lines) {
    if (line === "") {
      flush()
      continue
    }
    const separator = line.indexOf(" ")
    const attribute = separator < 0 ? line : line.slice(0, separator)
    const value = separator < 0 ? "" : line.slice(separator + 1)

    if (attribute === "worktree") {
      // A second `worktree` line without the blank separator means the blocks
      // ran together; flushing silently would attribute the previous block's
      // HEAD to nothing at all.
      flush()
      if (!value) throw new CodevalancheGitReadModelError("worktree_entry_invalid", line)
      current = {
        path: value,
        headOid: null,
        branch: null,
        detached: false,
        bare: false,
        locked: null,
        prunable: null,
      }
      continue
    }
    if (!current) throw new CodevalancheGitReadModelError("worktree_entry_orphaned", line)

    switch (attribute) {
      case "HEAD":
        if (!OID_RE.test(value)) throw new CodevalancheGitReadModelError("worktree_entry_invalid", line)
        current.headOid = value
        break
      case "branch":
        if (!value.startsWith("refs/")) {
          throw new CodevalancheGitReadModelError("worktree_entry_invalid", line)
        }
        current.branch = value
        break
      case "bare":
        if (value) throw new CodevalancheGitReadModelError("worktree_entry_invalid", line)
        current.bare = true
        break
      case "detached":
        if (value) throw new CodevalancheGitReadModelError("worktree_entry_invalid", line)
        current.detached = true
        break
      case "locked":
        current.locked = { locked: true, reason: value || null }
        break
      case "prunable":
        current.prunable = { prunable: true, reason: value || null }
        break
      default:
        // Refusing keeps a future Git attribute from being read as "absent".
        throw new CodevalancheGitReadModelError("worktree_attribute_unrecognized", line)
    }
  }
  flush()

  for (const entry of entries) {
    if (entry.bare) continue
    if (entry.detached === (entry.branch !== null)) {
      // Exactly one of the two must hold for a non-bare worktree. Both or
      // neither means the block was truncated or spliced.
      throw new CodevalancheGitReadModelError("worktree_entry_invalid", entry.path)
    }
  }
  return entries
}

export function parseCodevalancheGitForEachRefRecords(raw: string): readonly CodevalancheGitRefEntry[] {
  const entries: CodevalancheGitRefEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line === "") continue
    const fields = splitRefRecord(line, 7)
    const refName = fields[0] as string
    if (!refName.startsWith("refs/")) {
      throw new CodevalancheGitReadModelError("ref_record_invalid", line)
    }
    const objectName = fields[1] as string
    if (!OID_RE.test(objectName)) {
      throw new CodevalancheGitReadModelError("ref_record_invalid", line)
    }
    const objectType = fields[2] as string
    if (!objectType) throw new CodevalancheGitReadModelError("ref_record_invalid", line)
    const headMarker = fields[4] as string
    if (headMarker !== "*" && headMarker !== " " && headMarker !== "") {
      throw new CodevalancheGitReadModelError("ref_record_invalid", line)
    }
    entries.push({
      refName,
      shortName: shortenCodevalancheGitRefName(refName),
      scope: classifyCodevalancheGitRefScope(refName),
      objectName,
      objectType,
      upstream: (fields[3] as string) || null,
      isHead: headMarker === "*",
      committerDateIso: (fields[5] as string) || null,
      subject: fields[6] as string,
    })
  }
  return entries
}

export function buildCodevalancheGitBranchReadModel(input: {
  readonly refs: readonly CodevalancheGitRefEntry[]
  readonly worktrees: readonly CodevalancheGitWorktreeEntry[]
}): CodevalancheGitBranchReadModel {
  const checkouts = new Map<string, string>()
  for (const worktree of input.worktrees) {
    if (worktree.branch) checkouts.set(worktree.branch, worktree.path)
  }
  const branches: CodevalancheGitBranchEntry[] = []
  const remoteBranches: CodevalancheGitRefEntry[] = []
  const tags: CodevalancheGitRefEntry[] = []
  for (const ref of input.refs) {
    if (ref.scope === "local") {
      branches.push({ ...ref, checkedOutInWorktree: checkouts.get(ref.refName) ?? null })
      continue
    }
    if (ref.scope === "remote") remoteBranches.push(ref)
    else if (ref.scope === "tag") tags.push(ref)
  }
  return {
    branches,
    remoteBranches,
    tags,
    worktrees: input.worktrees,
  }
}

export function classifyCodevalancheGitRefScope(refName: string): CodevalancheGitRefScope {
  if (refName.startsWith("refs/heads/")) return "local"
  if (refName.startsWith("refs/remotes/")) return "remote"
  if (refName.startsWith("refs/tags/")) return "tag"
  return "other"
}

export function shortenCodevalancheGitRefName(refName: string): string {
  for (const prefix of ["refs/heads/", "refs/remotes/", "refs/tags/"]) {
    if (refName.startsWith(prefix)) return refName.slice(prefix.length)
  }
  return refName
}

/**
 * Worktree paths come back from Git with forward slashes even on Windows, and
 * `path.resolve` is what makes them comparable to a caller's native path.
 */
export function normalizeCodevalancheGitWorktreePath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function splitRefRecord(line: string, count: number): string[] {
  const fields: string[] = []
  let cursor = 0
  for (let index = 0; index < count - 1; index += 1) {
    const separator = line.indexOf("\t", cursor)
    if (separator < 0) throw new CodevalancheGitReadModelError("ref_record_invalid", line)
    fields.push(line.slice(cursor, separator))
    cursor = separator + 1
  }
  // Last field keeps every remaining TAB: `%(subject)` may legally contain one.
  fields.push(line.slice(cursor))
  return fields
}

