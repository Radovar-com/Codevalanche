import assert from "node:assert/strict"
import test from "node:test"
import * as git from "../../lib/codevalanche/workspace/git/readGitViews.ts"

const local = { refName: "refs/heads/topic", shortName: "topic", isHead: false, subject: "text", upstream: null,
  committerDateIso: null, checkedOutInWorktree: " /folder " }
const remote = { refName: "refs/remotes/origin/other", shortName: "origin/other", subject: "", upstream: null, committerDateIso: null }
const tree = { path: " /folder ", branch: "refs/heads/topic", headOid: null, bare: false, detached: false,
  locked: { locked: true, reason: null }, prunable: null }
const body = extra => ({ ok: true, branches: { branches: [local], remoteBranches: [remote], worktrees: [tree], tags: [], ...extra } })

test("branch picker accepts older rows without unneeded object details", () => {
  const page = git.readGitPicker(body(), true)
  assert.equal(page.ok, true)
  assert.equal(page.incomplete, false)
  assert.deepEqual(page.branches.worktrees, [tree])
  assert.deepEqual(page.branches.branches, [local])
  assert.deepEqual(page.branches.remoteBranches, [remote])
})

test("branch picker keeps neighbours without claiming a complete checkout list", () => {
  for (const bad of [null, { ...local, refName: "refs/heads/another" }, { ...local, checkedOutInWorktree: 1 },
    { ...local, committerDateIso: 4 }, { ...local, scope: "remote" }]) {
    const page = git.readGitPicker(body({ branches: [bad, local], worktrees: [tree, { ...tree, path: 0 }] }), true)
    assert.equal(page.ok, true)
    assert.equal(page.incomplete, true)
    assert.deepEqual(page.branches.worktrees, [tree])
    assert.deepEqual(page.branches.branches, [local])
  }
})

test("branch picker refuses a false success, keeps a refusal and distinguishes empty lists", () => {
  assert.equal(git.readGitPicker(body(), false).ok, false)
  const denied = { ok: false, code: "not_a_repository", error: "read failed" }
  assert.deepEqual(git.readGitPicker(denied, false), denied)
  for (const value of [null, [], { ...body(), error: "broken" }, body({ branches: {} }), body({ worktrees: null }),
    body({ branches: [null], remoteBranches: [], worktrees: [] })]) assert.equal(git.readGitPicker(value, true).ok, false)
  const blank = git.readGitPicker(body({ branches: [], remoteBranches: [], worktrees: [] }), true)
  assert.equal(blank.ok, true)
  assert.equal(blank.incomplete, false)
})

test("an inconsistent branch holder can never authorize a checkout", () => {
  for (const checkedOutInWorktree of [null, "/another"]) {
    const page = git.readGitPicker(body({ branches: [{ ...local, checkedOutInWorktree }] }), true)
    assert.equal(page.ok, true)
    assert.equal(page.incomplete, true)
  }
  assert.equal(git.readGitPicker(body({ worktrees: [] }), true).incomplete, false)
  assert.equal(git.readGitPicker(body({ worktrees: [tree, { ...tree, path: "other" }] }), true).incomplete, false)
})

test("repeated refs and worktree paths keep the first row visible without duplicate actions", () => {
  for (const patch of [{ branches: [local, local] }, { remoteBranches: [remote, remote] }, { worktrees: [tree, tree] }]) {
    const page = git.readGitPicker(body(patch), true)
    assert.equal(page.ok, true)
    assert.equal(page.incomplete, true)
    assert.deepEqual(page.branches, { branches: [local], remoteBranches: [remote], worktrees: [tree] })
  }
})

test("conflicting branch claims on a known path and two active local heads keep checkout unavailable", () => {
  for (const worktree of [{ ...tree, branch: "refs/heads/elsewhere" }, { ...tree, branch: null, detached: true }]) {
    const page = git.readGitPicker(body({ worktrees: [worktree] }), true)
    assert.equal(page.ok, true)
    assert.equal(page.incomplete, true)
    assert.deepEqual(page.branches.worktrees, [worktree])
  }
  const main = { ...local, refName: "refs/heads/main", shortName: "main", isHead: true, checkedOutInWorktree: null }
  assert.equal(git.readGitPicker(body({ branches: [{ ...local, isHead: true }, main] }), true).incomplete, true)
})

const settlePicker = () => new Promise(resolve => setImmediate(resolve))

test("a previous read cannot replace the newer branch page even when the transport ignores cancellation", async () => {
  for (const next of ["/same", "/other"]) {
    const calls = []
    const pages = []
    const request = (route, init) => new Promise(resolve => calls.push({ route, init, resolve }))
    const stop = git.watchGitPicker(request, "/same", page => pages.push(page))
    assert.equal(calls[0].init.method, "GET")
    assert.equal(calls[0].init.cache, "no-store")
    stop()
    assert.equal(calls[0].init.signal.aborted, true)
    const close = git.watchGitPicker(request, next, page => pages.push(page))
    calls[1].resolve(Response.json(body()))
    await settlePicker()
    calls[0].resolve(Response.json({ ok: false, code: "stale" }))
    await settlePicker()
    assert.equal(pages.length, 1)
    assert.equal(pages[0].ok, true)
    close()
  }
})

test("late JSON, late transport failures and late parsing failures cannot publish to a retired picker", async () => {
  for (const stage of ["json", "transport", "parse"]) {
    const pages = []
    let finish
    const pending = new Promise((resolve, reject) => {
      finish = () => stage === "json" ? resolve(body()) : reject(new Error("retired"))
    })
    const close = git.watchGitPicker(async () =>
      stage === "transport" ? pending : { ok: true, json: () => pending }, "/old", page => pages.push(page))
    await settlePicker()
    close()
    finish()
    await settlePicker()
    assert.deepEqual(pages, [])
  }
})

test("active transport failures and active refusals remain visible", async () => {
  const pages = []
  const denied = { ok: false, code: "not_a_repository" }
  for (const response of [async () => { throw Error("offline") }, async () => Response.json(denied, { status: 409 })]) {
    const close = git.watchGitPicker(response, "/current", page => pages.push(page))
    await settlePicker()
    close()
  }
  assert.deepEqual(pages, [null, denied])
})
