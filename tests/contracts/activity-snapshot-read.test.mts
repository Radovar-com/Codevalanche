import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { composeCodevalancheStudioNativeActivitySnapshot } from "../../app/studio/_components/codevalancheStudioNativeActivitySnapshot.ts"
import { readActivitySnapshot, readSnapshotGit } from "../../lib/codevalanche/workspace/git/readActivitySnapshot.ts"
import { z } from "zod"
import { keepExtras } from "../../lib/core/keepExtras.ts"
import { ForgeAnswer, GitActivitySummary, gitReadMethod, gitViews } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"

const activity = { generatedAt: "now", isGitRepo: true, repositoryRoot: "/one", branch: "main", detached: false, upstream: null,
  ahead: null, behind: null, additions: null, deletions: null, repository: null, changedFileCount: 1 }
const git = { initialized: true, repositoryRoot: "/one", headSha: null, currentBranch: "main", detached: false,
  defaultBranch: "main", upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: 1, untracked: 0, conflicted: 0,
  dirty: true, remotes: ["origin"], branches: [], agentCopyReadOnly: true }
const snapshot = { status: "ready", workspaceId: "w", generatedAt: "now", activity, git,
  pullRequest: { available: false, reason: null, repository: null, pullRequest: null },
  counts: { changedFileCount: 1, completeness: "exact" } }

async function read(first: unknown, second: unknown = { ok: true, state: git }, failed = 0) {
  const component = readFileSync(new URL("../../app/studio/_components/codevalancheStudioActivitySnapshot.tsx", import.meta.url), "utf8")
  const source = component.slice(component.indexOf("const read = async () =>"), component.indexOf("const deadline ="))
  let calls = 0
  const ports = {
    composeCodevalancheStudioNativeActivitySnapshot, readActivitySnapshot, readSnapshotGit, gitReadMethod, gitViews,
    input: { workspaceId: "w" }, refreshPullRequest: false, controller: new AbortController(), CodevalancheStudioError: Error,
    requestCodevalancheWorkspace: async (id: string, route: string) => {
      calls++
      assert.equal(id, "w")
      assert.equal(route, calls === 1 ? "/git?view=activity" : "/git?view=activity-git")
      return Response.json(calls === 1 ? first : second, { status: calls === failed ? 503 : 200 })
    },
  }
  return Function(...Object.keys(ports), "let nativePullRequest = false\n" + stripTypeScriptTypes(source)
    + "\nreturn read()")(...Object.values(ports))
}

test("the summary and the open request carry exactly the names the engine serializes", () => {
  assert.deepEqual(Object.keys(GitActivitySummary.shape).sort(), Object.keys(activity).sort())
  const source = stripRustComments(readFileSync(new URL("../../desktop/native/rust/codevalanche-projects/src/git_summary.rs", import.meta.url), "utf8"))
  const summary = source.slice(source.indexOf("fn activity("))
  // Without a repository every field keeps its empty value; with one the answer names them all.
  assert.equal(summary.split("super::wire::ActivitySummary {").length, 3)
  assert.equal(summary.split("..Default::default()").length, 2)
  assert.deepEqual(Object.keys(ForgeAnswer.shape), ["available", "reason", "repository", "pullRequest"])
})

test("a renamed field of the summary or of the open request stops the generator", async () => {
  const { renderGitReads } = await import("../../scripts/contracts/generate-git-reads.mjs")
  const read = (path: string) => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  const current = renderGitReads(read)
  assert.equal(current, read("lib/generated/contracts/workspace-routes/git-reads.ts"))
  for (const [file, before, after] of [
    ["codevalanche-projects/src/git/wire.rs", "pub changed_file_count: usize,\n    pub repository:", "pub changed_files: usize,\n    pub repository:"],
    ["codevalanche-projects/src/git/wire.rs", "pub name_with_owner:", "pub full_name:"],
    ["codevalanche-github/src/activity/wire.rs", "pub merge_blocked:", "pub blocked:"],
    ["codevalanche-github/src/activity/wire.rs", "pub conflict_state:", "pub conflicts:"],
    ["codevalanche-github/src/activity/wire.rs", "    #[serde(skip_serializing_if = \"Option::is_none\")]\n    pub app_name", "    pub app_name"],
  ]) {
    const path = "desktop/native/rust/" + file
    assert.ok(read(path).includes(before), before)
    assert.notEqual(renderGitReads((name: string) => name === path ? read(name).replace(before, after) : read(name)), current, before)
  }
})

test("a field that a newer engine adds stays on the reply", () => {
  assert.deepEqual(keepExtras(z.object({ known: z.string() })).parse({ known: "a", later: 1 }), { known: "a", later: 1 })
})

test("desktop and combined activity reads agree and retain the copy marker", async () => {
  assert.deepEqual(await read({ ok: true, activity }), snapshot)
  assert.deepEqual(await read({ ok: true, snapshot }), snapshot)
})

test("a legacy missing count is a lower bound and named remotes are normalized", async () => {
  const short = { generatedAt: "now", isGitRepo: true }
  const answer = await read({ ok: true, activity: short }, { ok: true, state: { ...git, headSha: undefined, remotes: [{ name: "origin" }] } })
  assert.deepEqual(answer.counts, { changedFileCount: 0, completeness: "lower_bound" })
  assert.deepEqual(answer.git.remotes, ["origin"])
  assert.equal(answer.git.headSha, null)
})

test("invalid native fields cannot be promoted to a fresh activity read", async () => {
  for (const patch of [{ changedFileCount: -1 }, { changedFileCount: "1" }, { additions: 1.25 },
    { repository: {} }, { repositoryRoot: 3 }, { diffStats: {} }, { detached: 0 }]) {
    await assert.rejects(read({ ok: true, activity: { ...activity, ...patch } }), /git_unavailable/u)
  }
  for (const patch of [{ dirty: false }, { remotes: [null] }, { branches: [{}] }, { upstream: 3 }, { conflicted: -1 }]) {
    await assert.rejects(read({ ok: true, activity }, { ok: true, state: { ...git, ...patch } }), /git_unavailable/u)
  }
})

test("HTTP failures, explicit errors and another workspace invalidate either half", async () => {
  for (const patch of [{ ok: false }, { error: "busy" }, { workspaceId: "other" }]) {
    await assert.rejects(read({ ok: true, activity, ...patch }), /git_unavailable/u)
    await assert.rejects(read({ ok: true, activity }, { ok: true, state: git, ...patch }), /git_unavailable/u)
  }
  for (const failed of [1, 2]) await assert.rejects(read({ ok: true, activity }, undefined, failed), /git_unavailable/u)
})

test("combined activity keeps an explicit unavailability and checks nested data", async () => {
  const unavailable = { status: "unavailable", workspaceId: "w", reason: "output_limit" }
  assert.deepEqual(await read({ ok: true, snapshot: unavailable }), unavailable)
  for (const patch of [{ status: "other" }, { counts: null }, { workspaceId: "other" },
    { pullRequest: { ...snapshot.pullRequest, pullRequest: {} } }, { pullRequestRead: { freshness: 7 } }, { git: { initialized: true } }]) {
    await assert.rejects(read({ ok: true, snapshot: { ...snapshot, ...patch } }), /git_unavailable/u)
  }
})

test("the separate forge read checks ownership, HTTP status and the native availability shape", async () => {
  const { readActivityPullRequest } = await import("../../lib/codevalanche/workspace/git/readActivitySnapshot.ts")
  const repository = { owner: "org", repository: "repo", remote: "origin" }
  const pullRequest = { number: 2, title: "Work", url: "https://example.test/2", state: "open", draft: true,
    author: "author", baseBranch: "main", headBranch: "work", headSha: "abc", conflictState: "unknown",
    commentCount: 0, reviewCommentCount: 0, comments: [], checks: [] }
  const ready = { available: true, reason: null, repository, pullRequest }
  const reply = (patch = {}) => ({ ok: true, workspaceId: "w", pullRequest: { ...ready, ...patch } })
  assert.equal(readActivityPullRequest(reply({ pullRequest: null }), "w", true)?.available, true)
  assert.deepEqual(readActivityPullRequest(reply(), "w", true), ready)
  assert.deepEqual(readActivityPullRequest(reply(snapshot.pullRequest), "w", true), snapshot.pullRequest)
  assert.equal(readActivityPullRequest(reply(), "w", false), null)
  for (const body of [reply({ available: false }), reply({ reason: 'failed' }), reply({ repository: null }),
    reply({ pullRequest: { ...pullRequest, checks: [null] } }), { ...reply(), error: "busy" },
    { ...reply(), workspaceId: "other" }, { ...reply(), ok: false }]) {
    assert.equal(readActivityPullRequest(body, "w", true), null)
  }
  await assert.rejects(read({ ok: true, snapshot: { ...snapshot, counts: { changedFileCount: 7, completeness: "exact" } } }), /git_unavailable/u)
  const source = readFileSync(new URL("../../app/studio/_components/useCodevalancheStudioNativeActivityPullRequest.ts", import.meta.url), "utf8")
  assert.ok(source.includes("gitViews.pullRequest"))
  assert.ok(source.includes("readActivityPullRequest(await response.json(), workspaceId, response.ok)"))
})

test("refresh distinguishes separate forge reads and refuses a mixed checkout", async () => {
  const component = readFileSync(new URL("../../app/studio/_components/codevalancheStudioActivitySnapshot.tsx", import.meta.url), "utf8")
  const start = component.indexOf("const refresh = useCallback(")
  const source = component.slice(start, component.indexOf("  useEffect(() => {", start))
  const refresh = async (first: unknown, second = git) => {
    let state: { workspaceKey: string; freshness: string; nativePullRequest?: boolean } = { workspaceKey: "w", freshness: "loading" }
    const ports = {
      workspaceKey: "w", input: { workspaceId: "w", enabled: true }, activeScope: { current: { workspaceKey: "w", enabled: true } },
      sequence: { current: 0 }, inFlight: { current: null }, useCallback: (f: unknown) => f,
      readActivitySnapshot, readSnapshotGit, gitReadMethod, gitViews, composeCodevalancheStudioNativeActivitySnapshot,
      setTimeout: () => 0, clearTimeout: () => {}, CODEVALANCHE_ACTIVITY_CLIENT_READ_BUDGET_MS: 1, CODEVALANCHE_ACTIVITY_PR_POLL_MS: 1,
      setState: (value: typeof state | ((previous: typeof state) => typeof state)) => {
        state = typeof value === "function" ? value(state) : value
      },
      CodevalancheStudioError: Error,
      requestCodevalancheWorkspace: async (_id: string, route: string) =>
        Response.json(route.includes("activity-git") ? { ok: true, state: second } : first),
    }
    await Function(...Object.keys(ports), stripTypeScriptTypes(source) + ";return refresh()")(...Object.values(ports))
    return state
  }
  const native = await refresh({ ok: true, activity })
  assert.equal(native.freshness, "fresh")
  assert.equal(native.nativePullRequest, true)
  const combined = await refresh({ ok: true, snapshot })
  assert.equal(combined.freshness, "fresh")
  assert.equal(combined.nativePullRequest, false)
  for (const mismatch of [{ currentBranch: "side" }, { repositoryRoot: "/two" }]) {
    const changed = { ...git, ...mismatch }
    assert.notEqual((await refresh({ ok: true, activity }, changed)).freshness, "fresh")
    assert.notEqual((await refresh({ ok: true, snapshot: { ...snapshot, git: changed } })).freshness, "fresh")
  }
})
