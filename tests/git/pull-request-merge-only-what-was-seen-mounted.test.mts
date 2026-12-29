import assert from "node:assert/strict"
import test from "node:test"
import { preparePullRequestsPanel, type PullRequestsEngine } from "../_helpers/gitPullRequestsPanelFixture.mts"

// 23 Dec 2026: Merge named no commit, so one pushed after the person had read the pull request went into main too.
test("a merge is for the commit on screen; with a newer one it stops and shows the pull request again", async t => {
  const seen = "a".repeat(40)
  let head = seen
  const engine: PullRequestsEngine = { merged: false, watchActive: false, open: 7, special: async request => {
    // As GitHub does with --match-head-commit.
    if (request.method === "POST" && request.body?.action === "merge" && request.body.headSha !== head) return { status: 502, body: { ok: false, code: "provider_failed" } }
    if (request.method !== "GET" || !request.path.endsWith("/pull-requests/7")) return undefined
    return { body: { ok: true, pullRequest: { number: 7, title: "Change 7", state: engine.merged ? "merged" : "open", draft: false, url: "https://example.invalid/pull/7", authorLogin: "dev",
      headRefName: "feature-7", baseRefName: "main", createdAtIso: "2026-01-01T00:00:00Z", updatedAtIso: "2026-01-01T00:00:00Z", labels: [], baseSha: "b".repeat(40), headSha: head,
      body: "", mergeability: "mergeable", reviewDecision: "none", additions: 1, deletions: 0, changedFiles: 1, commitCount: 1,
      checks: { rollup: "passing", total: 1, passing: 1, failing: 0, pending: 0, skipped: 0, neutral: 0,
        checks: [{ name: "build", state: "success", bucket: "passing", detailsUrl: null, startedAtIso: null, completedAtIso: null, workflowName: null }] }, reviewComments: [] } } }
  } }
  const { page, calls, errors } = await (await preparePullRequestsPanel(t))(engine)
  await page.getByTestId("git-pull-request-7").getByRole("button").click()
  const merge = page.getByTestId("git-pull-request-merge-button")
  await merge.waitFor()
  head = "c".repeat(40)
  await merge.click()
  await page.getByText("Files changed since your review.").first().waitFor()
  assert.equal(engine.merged, false)
  const merges = () => calls.filter(call => call.body?.action === "merge").map(call => call.body!.headSha)
  assert.deepEqual(merges(), [seen])
  // The pull request was read again, so a second yes is for what it shows now.
  await merge.click()
  await merge.waitFor({ state: "detached" })
  assert.deepEqual(merges(), [seen, head])
  assert.deepEqual(errors, [])
})
