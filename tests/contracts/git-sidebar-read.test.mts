import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { gitReadMethod, gitViews } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import * as git from "../../lib/codevalanche/workspace/git/readGitViews.ts"
import { codevalancheExecutionPathKey } from "../../lib/codevalanche/workspace/workspaceExecutionContext.ts"

const tree = { path: " /main ", branch: "refs/heads/main", headOid: "abc" }
const linked = { path: "/copy", branch: "refs/heads/side", headOid: "abc" }
const local = { shortName: "side" }
const page = (extra = {}) => ({ ok: true, branches: { worktrees: [tree, linked], branches: [local], ...extra } })

async function read(payload: unknown, status = 200) {
  const component = readFileSync(new URL("../../app/studio/_components/codevalancheStudioSidebarCardData.ts", import.meta.url), "utf8")
  const source = component.slice(component.indexOf("const unavailableBranches"), component.indexOf("function createWorkspaceBranches"))
  const ports = {
    ...git, gitReadMethod, gitViews,
    CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS: 1,
    codevalancheRoutePath: (route: string) => route,
    isSameCheckout: (path: string, root: string) => codevalancheExecutionPathKey(path) === codevalancheExecutionPathKey(root),
    shortBranchName: (branch: string | null) => branch?.replace(/^refs\/heads\//u, "") ?? null,
    requestCodevalancheRoute: async (route: string, init: RequestInit) => {
      assert.equal(init.method, "GET")
      assert.ok(route.endsWith("?view=branches"))
      return Response.json(payload, { status })
    },
  }
  const run = Function(...Object.keys(ports), stripTypeScriptTypes(source) + "\nreturn requestWorkspaceBranches")(...Object.values(ports))
  return run("w", "/copy", new AbortController().signal)
}

test("sidebar accepts legacy branch labels, keeps main checkout first and preserves paths", async () => {
  const result = await read(page())
  assert.equal(result.cacheable, true)
  assert.equal(result.view.current, "side")
  assert.equal(result.view.worktrees[0].path, tree.path)
  assert.deepEqual(result.view.branches, [local])
})

test("sidebar preserves native checkout restrictions and detached state", async () => {
  const locked = { locked: true, reason: "held" }
  const prunable = { prunable: true, reason: null }
  const detached = { ...linked, branch: null, detached: true, locked, prunable, bare: false }
  const result = await read(page({ worktrees: [tree, detached] }))
  assert.equal(result.view.current, null)
  assert.deepEqual(result.view.worktrees[1], detached)
})

test("a missing or malformed checkout cannot promote a linked worktree to main", async () => {
  for (const change of [{ path: "" }, { headOid: 3 }, { bare: true }, { detached: true }, { prunable: {} },
    { locked: { locked: false, reason: null } }, { branch: " " }]) {
    const result = await read(page({ worktrees: [{ ...tree, ...change }, linked] }))
    assert.deepEqual(result, { view: null, cacheable: false })
  }
})

test("a conflicting or incomplete set of branch names cannot authorize a fresh name", async () => {
  for (const change of [{ branches: [local, local] }, { branches: [{}] }, { branches: undefined },
    { branches: [{ ...local, scope: "remote" }] }, { branches: [{ ...local, refName: "refs/heads/main" }] },
    { worktrees: [tree, { ...linked, path: "/main/" }] }]) {
    assert.deepEqual(await read(page(change)), { view: null, cacheable: false })
  }
})

test("only an explicit native refusal for a missing repository is cacheable", async () => {
  const code = "repository_not_initialized"
  assert.deepEqual(await read({ ok: false, code }, 409), { view: null, cacheable: true })
  for (const body of [{ code }, { ok: true, code }, { ok: false, code: "busy" }]) {
    assert.deepEqual(await read(body, 409), { view: null, cacheable: false })
  }
  assert.equal((await read({ ok: false, code }, 503)).cacheable, false)
  assert.equal((await read({ ...page(), error: "failed" })).cacheable, false)
})
