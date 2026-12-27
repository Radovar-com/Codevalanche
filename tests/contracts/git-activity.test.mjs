import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { renderGitReads } from "../../scripts/contracts/generate-git-reads.mjs"
import * as wire from "../../lib/generated/contracts/workspace-routes/git-reads.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const local = { name: "main", kind: "local", current: true, upstream: null, worktreePath: "tree" }
const state = {
  initialized: true, repositoryRoot: "tree", headSha: null, currentBranch: "main", detached: false,
  upstream: null, ahead: 0, behind: 0, staged: 1, unstaged: 0, untracked: 0, conflicted: 0,
  dirty: true, defaultBranch: "main", remotes: ["origin"], branches: [local],
}

test("the activity view serializes a typed branch, its worktree and every counter", () => {
  assert.equal(wire.gitViews.activity, "activity-git")
  assert.deepEqual(wire.GitRepositoryOverview.parse(state), state)
  const branch = wire.GitRepositoryOverview.shape.branches.element
  for (const [object, schema] of [[state, wire.GitRepositoryOverview], [local, branch]]) {
    for (const key of Object.keys(object)) assert.equal(schema.safeParse({ ...object, [key]: undefined }).success, false, key)
  }
  for (const kind of ["remote", "local"]) assert.equal(branch.safeParse({ ...local, kind }).success, true)
  assert.equal(branch.safeParse({ ...local, kind: "other" }).success, false)
})

test("activity reader changes or refuses drift in every field and both branch kinds", () => {
  const baseline = renderGitReads(read)
  const file = "desktop/native/rust/codevalanche-projects/src/git/wire.rs"
  const native = read(file)
  const start = native.indexOf("pub enum BranchOrigin {")
  assert.ok(start > 0)
  const activity = native.slice(start).matchAll(/^pub struct (?:ActivityBranch|RepositoryOverview) \{([^}]+)\}/gmu)
  const fields = [...activity].flatMap(([, body]) => [...body.matchAll(/^    pub (\w+):/gmu)].map(item => item[0]))
  assert.equal(fields.length, 21)
  for (const key of [...fields, "Local,", "Remote,"]) {
    const changed = native.slice(0, start) + native.slice(start).replace(key, key.replace(/\w+(?=[:,])/u, "Other"))
    assert.notEqual(changed, native)
    assert.notEqual(renderGitReads(path => path === file ? changed : read(path)), baseline)
  }
  for (const [file, word] of [["git/routes.rs", "activity-git"], ["git.rs", "wire::RepositoryOverview::default()"],
    ["git/activity.rs", "super::wire::RepositoryOverview {"], ["git/activity.rs", "super::wire::ActivityBranch {"]]) {
    assert.throws(() => renderGitReads(path => path.endsWith("/" + file) ? read(path).replaceAll(word, "other") : read(path)), /Git read/u)
  }
})

const load = () => import("../../lib/codevalanche/workspace/git/readGitActivity.ts")
test("activity reads accept a legitimate empty repository and reject incompatible summaries", async () => {
  const { readGitActivity } = await load()
  const read = delta => readGitActivity({ ok: true, state: { ...state, ...delta } }, true)
  assert.deepEqual(read({ agentCopyReadOnly: true }), { ...state, agentCopyReadOnly: true })
  assert.equal(read({ initialized: false, staged: 0, dirty: false, branches: [], remotes: [],
    repositoryRoot: null, currentBranch: null, defaultBranch: null }).initialized, false)
  assert.equal(readGitActivity({ ok: false, state }, true), null)
  assert.equal(readGitActivity({ ok: true, state }, false), null)
  for (const change of [{ dirty: false }, { detached: true }, { staged: -1 }, { agentCopyReadOnly: "yes" },
    { branches: [local, local] }, { branches: [null] }, { remotes: [true] }, { remotes: ["x", "x"] },
    { branches: [{ ...local, name: "other" }] }, { currentBranch: 1 }]) assert.equal(read(change), null)
})

test("activity commits require matching success signals and keep a partial transfer separate", async () => {
  const { readGitActivityResult } = await load()
  const result = { ok: true, code: "complete", state, message: "done", push: { remote: "origin", branch: "main", lease: null } }
  const parse = change => readGitActivityResult({ ok: true, result: { ...result, ...change } }, true)
  assert.deepEqual(parse({}).result, result)
  for (const change of [{ code: "other" }, { ok: false }, { state: {} }, { push: true },
    { push: { ...result.push, lease: 1 } }, { progress: [null] }]) assert.equal(parse(change).ok, false)
  for (const body of [null, { result }, { ok: false, result }, { ok: true, error: "busy", result }]) {
    assert.equal(readGitActivityResult(body, true).ok, false)
  }
  assert.equal(readGitActivityResult({ ok: true, result }, false).ok, false)
  const failed = { ok: false, result: { ok: false, code: "git_command_failed", message: "failed",
    progress: [{ phase: "committed" }], state, detail: "detail" } }
  assert.deepEqual(readGitActivityResult(failed, false), failed)
  const damaged = readGitActivityResult({ ...failed, result: { ...failed.result, state: {} } }, false)
  assert.equal(damaged.result.state, undefined)
  assert.deepEqual(damaged.result.progress, failed.result.progress)
  const partial = { ...failed, result: { ...failed.result, progress: [null, { phase: "committed" }, { phase: 3 }] } }
  assert.deepEqual(readGitActivityResult(partial, false).result.progress, failed.result.progress)
  assert.equal(parse({ progress: partial.result.progress }).ok, false)
})

test("pull request reads bind both branch names to a successful activity reply", async () => {
  const { readGitReviewBranches, readGitConversation } = await load()
  const names = { currentBranch: "topic", defaultBranch: "main" }
  const short = { ...names, initialized: true, staged: 1, remotes: ["origin"] }
  for (const body of [{ ok: true, state: names }, { state: names }, { ok: true, state: short }]) {
    assert.deepEqual(readGitReviewBranches(body, true), names)
    assert.equal(readGitReviewBranches(body, false), null)
  }
  assert.deepEqual(readGitReviewBranches({ state: { currentBranch: null, defaultBranch: null } }, true),
    { currentBranch: null, defaultBranch: null })
  assert.deepEqual(readGitConversation({ ok: true, state: short }, true), short)
  assert.equal(readGitConversation({ state: short }, false), null)
  assert.equal(readGitConversation({ state: names }, true), null)
  for (const body of [null, {}, { ok: false, state: short }, { ok: true, error: "busy", state: short },
    { state: { currentBranch: "topic" } }, { state: { ...short, defaultBranch: 5 } },
    { state: { ...short, currentBranch: "  " } }, { state: { ...short, detached: true } },
    { state: { ...short, initialized: false } }]) {
    assert.equal(readGitReviewBranches(body, true), null)
    assert.equal(readGitConversation(body, true), null)
  }
  for (const delta of [{ ahead: -1 }, { remotes: [0] }, { worktreePath: true }, { staged: 1.5 }]) {
    assert.equal(readGitConversation({ state: { ...short, ...delta } }, true), null)
  }
})

test("both review entry points use the generated activity view and refuse missing branch evidence", () => {
  const row = read("app/studio/_components/CodevalancheStudioConversationPullRequestBar.tsx")
  const panel = read("app/studio/_components/CodevalancheStudioGitPullRequestsPanel.tsx")
  for (const client of [row, panel]) {
    assert.ok(!client.includes("/git?view=activity-git"))
    assert.ok(client.includes("readGitReviewBranches(await gitRes.json().catch(() => null), gitRes.ok)"))
  }
  assert.ok(row.includes("if (!branches || !changesRes.ok"))
  assert.ok(panel.includes("if (signal.aborted || !activity) return"))
  assert.ok(row.includes("readGitConversation(await answer.json().catch(() => null), answer.ok)"))
})

test("the reply of a Git action is typed by the engine, and the screen waits for steps it really sends", () => {
  const baseline = renderGitReads(read)
  const file = "desktop/native/rust/codevalanche-projects/src/git/wire.rs"
  const native = read(file)
  const start = native.indexOf("pub enum TransferPhase {")
  assert.ok(start > 0)
  const names = [...native.slice(start).matchAll(/^    (?:pub (\w+):|(\w+),$)/gmu)].map(item => item[0])
  assert.equal(names.length, 27)
  for (const name of names) {
    const changed = native.slice(0, start) + native.slice(start).replace(name, name.replace(/\w+(?=[:,])/u, "Other"))
    let rendered
    try { rendered = renderGitReads(path => path === file ? changed : read(path)) } catch { continue }
    assert.notEqual(rendered, baseline, name)
  }
  const screen = read("app/studio/_components/useCodevalancheStudioActivityGit.ts")
  const awaited = [...screen.matchAll(/\bstep\.phase === "(\w+)"/gu)].map(item => item[1])
  assert.ok(awaited.length > 0)
  for (const phase of awaited) assert.ok(wire.GitTransferPhase.options.includes(phase), phase)
  assert.throws(() => renderGitReads(path => path.endsWith("/git_switching.rs")
    ? read(path).replace('answer["result"]["files"]', 'answer["result"]["paths"]') : read(path)), /Git read/u)
})
