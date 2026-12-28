import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { renderGitReads } from "../../scripts/contracts/generate-git-reads.mjs"
import { readGitChangedCount, readGitStatus, readGitReview, readGitStage } from "../../lib/codevalanche/workspace/git/readGitStatus.ts"

const file = { path: " x ", indexStatus: "M", worktreeStatus: " ", renamedFrom: null }
const changes = { staged: [file], unstaged: [], untracked: [], statusToken: "token", diffTotals: null,
  repositoryRoot: "root", headSha: null, branch: null, agentCopyReadOnly: true }
const ok = { ok: true, changes }

test("the changes pane retains the copy scope and requires a complete file list", () => {
  assert.deepEqual(readGitStatus(ok), ok)
  for (const bad of [{ headSha: 0 }, { staged: [{ ...file, worktreeStatus: 0 }] }, { agentCopyReadOnly: "yes" },
    { repositoryRoot: "" }, { statusToken: "" }, { diffTotals: {} }, { unstaged: null }, { untracked: undefined },
    { trackedAppStateWarning: { code: "other", cleanupCommand: "text" } }]) {
    assert.equal(readGitStatus({ ok: true, changes: { ...changes, ...bad } }).ok, false)
  }
  for (const value of [null, [], {}, { ok: "true", changes }, { ok: true, error: "bad", changes }]) {
    assert.equal(readGitStatus(value).ok, false)
  }
  const error = { ok: false, code: "not_a_repository", error: "denied", repositoryRoot: "r" }
  assert.deepEqual(readGitStatus(error), { ...error, kind: "refused" })
})

test("review requires all three lists and preserves the exact path and stage token", () => {
  const paths = { staged: [{ path: " x " }], unstaged: [], untracked: [], statusToken: "token" }
  assert.deepEqual(readGitReview(ok), { ok: true, changes: paths })
  assert.deepEqual(readGitReview({ ok: true, changes: paths }).changes, paths)
  for (const bad of [{ staged: [file, null] }, { untracked: [{ path: "" }] }, { unstaged: undefined }, { statusToken: "" }]) {
    assert.equal(readGitReview({ ok: true, changes: { ...changes, ...bad } }).ok, false)
  }
  assert.equal(readGitStage(ok).changes?.statusToken, "token")
  assert.equal(readGitStage({ ok: false, changes }).ok, false)
  assert.equal(readGitStage({ ok: true, changes: { statusToken: 1 } }).ok, false)
})

test("changed count distinguishes an unreadable reply from a confirmed zero", () => {
  for (const count of [0, 1, 150]) assert.equal(readGitChangedCount({ ok: true, changedFileCount: count }, false), count)
  for (const count of [-1, 1.5, 2 ** 53, "3", null]) assert.equal(readGitChangedCount({ ok: true, changedFileCount: count }, false), null)
  const path = { path: "same" }
  const body = { ok: true, changes: { staged: [path], unstaged: [path], untracked: [{ path: "new" }] } }
  assert.equal(readGitChangedCount(body, true), 2)
  assert.equal(readGitChangedCount(body, false), null)
  assert.equal(readGitChangedCount({ ok: true, changes: { staged: [], unstaged: [] } }, true), null)
  assert.equal(readGitChangedCount({ ok: true, changes: { staged: [], unstaged: [], untracked: [] } }, true), 0)
  assert.equal(readGitChangedCount({ ok: true, error: "bad", changedFileCount: 0 }, false), null)
  assert.equal(readGitChangedCount({ ...body, code: "bad" }, true), null)
  assert.equal(readGitChangedCount({ ok: false, changedFileCount: 0 }, false), null)
})

test("the changes responses follow the status and count commands", () => {
  const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const baseline = renderGitReads(read)
  for (const [name, before] of [["git/routes.rs", 'Some("changes-count")'], ["git/routes.rs", 'changes: status_read::snapshot(&root)?'],
    ["git/status_read.rs", "ChangedPath {"], ["git_validation.rs", 'view["agentCopyReadOnly"]'],
    ["git_summary.rs", 'Some(super::wire::StagedTotals { staged, unstaged })']]) {
    const file = "desktop/native/rust/codevalanche-projects/src/" + name
    assert.ok(read(file).includes(before), before)
    assert.throws(() => renderGitReads(path => path === file ? read(path).replaceAll(before, "other") : read(path)), /Git read/u)
  }
  assert.match(baseline, /GitStatus = z.object/)
  assert.match(baseline, /GitChangedCount = z.object/)
})

test("both pull request forms require validated changes and an accepted response", async () => {
  const { readGitPaths } = await import("../../lib/codevalanche/workspace/git/readGitStatus.ts")
  assert.equal(readGitPaths({ ok: true, changes: { staged: [], unstaged: [] } }).ok, false)
  assert.equal(readGitPaths(ok).changes.staged[0].path, " x ")
  const studio = file => readFileSync(new URL("../../app/studio/_components/CodevalancheStudio" + file + ".tsx", import.meta.url), "utf8")
  const bar = studio("ConversationPullRequestBar")
  const panel = studio("GitPullRequestsPanel")
  for (const source of [bar, panel]) {
    assert.match(source, /readGitReview\(await changesRes\.json/u)
    assert.match(source, /changesRes\.ok/u)
    assert.match(source, /gitViews\.changes/u)
    assert.doesNotMatch(source, /changesRes\.json\(\).* as /u)
  }
  assert.match(bar, /readGitPaths\(await res\.json/u)
  assert.match(bar, /readGitStage\(await res\.json/u)
  assert.doesNotMatch(panel, /\.path\??\.trim\(/u)
  assert.match(panel, /readGitReview\(await statusResponse\.json/u)
})
