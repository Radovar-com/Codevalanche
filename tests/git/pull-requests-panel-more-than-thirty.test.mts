import assert from "node:assert/strict"
import test from "node:test"
import { readCodevalancheStudioPullRequestListResponse } from "../../app/studio/_components/codevalancheStudioPullRequestReadClient.ts"
import { buildCodevalancheStudioPullRequestsView } from "../../app/studio/_components/codevalancheStudioGitPullRequestsModel.ts"

test("the pull request panel lists and counts more than thirty open pull requests", async t => {
  const open = Array.from({ length: 45 }, (_, i) => ({
    number: 100 - i, title: `Change ${i}`, url: `https://github.com/synthetic/project/pull/${100 - i}`, state: "OPEN", draft: false,
    authorLogin: "dev", headRefName: `branch-${i}`, baseRefName: "main",
  }))
  // The route's rule: 30 rows unless the request asks for more, at most 100.
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    const limit = Number(new URL(String(url), "http://localhost").searchParams.get("limit") ?? 30)
    assert.ok(limit >= 1 && limit <= 100)
    return Response.json({ ok: true, pullRequests: open.slice(0, limit) })
  })
  const response = await (await readCodevalancheStudioPullRequestListResponse("w1")).json()
  const view = buildCodevalancheStudioPullRequestsView({ response, loading: false })
  assert.equal(view.kind, "ready")
  assert.equal(view.kind === "ready" && view.rows.length, 45)
  assert.match(view.summary, /45/)
})
