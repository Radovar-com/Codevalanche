/**
 * Git failures in plain words.
 *
 * Git's stderr is written for people who already know what happened. A user
 * who pressed "Push" and got `! [rejected] main -> main (fetch first)` has to
 * know that "fetch first" means someone else pushed. This module maps the
 * measured shapes of Git's messages onto one sentence that names what happened
 * and what to do next, and keeps Git's own words underneath as `detail` so a
 * report can still quote them.
 *
 * Pure: no I/O, no process. Unknown messages pass through unchanged rather
 * than being rewritten into something confident and wrong.
 */

export type CodevalancheGitPlainWordsCode =
  | "remote_moved"
  | "lease_stale"
  | "authentication_failed"
  | "remote_unreachable"
  | "remote_not_found"
  | "no_upstream"
  | "merge_conflict"
  | "not_fast_forward"
  | "uncommitted_changes"
  | "branch_exists"
  | "branch_not_found"
  | "nothing_to_commit"
  | "protected_branch"
  | "timed_out"
  | "unknown"

export type CodevalancheGitPlainWords = {
  readonly code: CodevalancheGitPlainWordsCode
  /** One sentence: what happened and what to do. */
  readonly message: string
  /** Git's own words, first line, for a report. */
  readonly detail: string
}

const RULES: ReadonlyArray<{
  readonly code: CodevalancheGitPlainWordsCode
  readonly test: RegExp
  readonly message: string
}> = [
  {
    // ONLY Git's own lease refusal, `(stale info)`. Git's hints for an
    // ordinary non-fast-forward rejection can mention `--force-with-lease`
    // as advice, and matching that word turned a plain "pull first" into a
    // stale-lease report (caught by the real-remote regression).
    code: "lease_stale",
    test: /stale info/i,
    message: "The remote branch moved since Codevalanche last saw it, so the push was refused to protect that work. Pull or rebase onto the new commits, then push again.",
  },
  {
    code: "remote_moved",
    test: /fetch first|\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)|Updates were rejected because the remote contains work/i,
    message: "The remote branch has commits you do not have yet. Pull first, then push again.",
  },
  {
    code: "authentication_failed",
    test: /authentication failed|could not read username|permission denied \(publickey\)|(?:returned error:\s*|http(?:\s+error)?(?:\s+|:\s*)|^)\b403\b|\b403 forbidden\b|invalid username or (?:password|token)|terminal prompts disabled/i,
    message: "GitHub did not accept Codevalanche's credentials for this repository. Sign in to GitHub (gh auth login) and try again.",
  },
  {
    code: "remote_unreachable",
    test: /could not resolve host|failed to connect|connection (?:refused|timed out|reset)|network is unreachable|unable to access/i,
    message: "The remote could not be reached. Check your connection and try again.",
  },
  {
    code: "remote_not_found",
    test: /repository not found|does not appear to be a git repository|remote: not found/i,
    message: "The remote repository was not found. Check the remote URL and that you still have access.",
  },
  {
    code: "no_upstream",
    test: /no upstream|has no upstream branch|no tracking information|set-upstream/i,
    message: "This branch is not linked to a remote branch yet. Push with upstream tracking to publish it.",
  },
  {
    code: "merge_conflict",
    test: /conflict/i,
    message: "The pull produced merge conflicts. Resolve them in Changes, or ask the agent to resolve them.",
  },
  {
    code: "not_fast_forward",
    test: /not possible to fast-forward|non-fast-forward|diverging|divergent branches/i,
    message: "The local and remote branches have diverged, so a fast-forward pull is not possible. Commit or discard local changes, then merge or rebase the remote branch.",
  },
  {
    code: "uncommitted_changes",
    test: /local changes to the following files would be overwritten|please commit your changes or stash them|uncommitted changes/i,
    message: "Local changes would be overwritten. Commit, stage, or discard them first.",
  },
  {
    code: "branch_exists",
    test: /already exists/i,
    message: "A branch with that name already exists. Choose another name or switch to it.",
  },
  {
    code: "branch_not_found",
    test: /invalid reference|did not match any|not a valid|unknown revision|no such ref/i,
    message: "That branch was not found. Refresh the branch list and try again.",
  },
  {
    code: "nothing_to_commit",
    test: /nothing to commit|no changes added to commit/i,
    message: "There is nothing to commit.",
  },
  {
    code: "protected_branch",
    test: /protected branch|GH006/i,
    message: "The remote branch is protected, so it cannot be pushed to directly. Open a pull request instead.",
  },
  {
    code: "timed_out",
    test: /git_timeout_after|timed out/i,
    message: "Git did not finish in time. Check the connection to the remote and try again.",
  },
]

export function describeCodevalancheGitFailure(raw: unknown, context: { localOperation?: boolean } = {}): CodevalancheGitPlainWords {
  const text = raw instanceof Error ? readErrorText(raw) : typeof raw === "string" ? raw : ""
  const detail = text.replace(/\r/g, "").split("\n").map((line) => line.trim()).filter(Boolean).join(" ").slice(0, 2_000)
  if (context.localOperation && /git_timeout_after|timed out/i.test(text)) {
    return { code: "timed_out", message: "The local Git operation did not finish in time. Refresh Changes to check the repository before retrying.", detail }
  }
  for (const rule of RULES) {
    if (rule.test.test(text)) return { code: rule.code, message: rule.message, detail }
  }
  return {
    code: "unknown",
    message: detail ? `Git reported: ${detail.slice(0, 300)}` : "Git command failed.",
    detail,
  }
}

function readErrorText(error: Error): string {
  const parts = [error.message]
  const record = error as Error & { stderr?: unknown; stdout?: unknown }
  if (typeof record.stderr === "string") parts.push(record.stderr)
  if (typeof record.stdout === "string") parts.push(record.stdout)
  return parts.filter(Boolean).join("\n")
}
