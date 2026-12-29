import assert from "node:assert/strict"
import test from "node:test"
import { HookFixture, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { composeCodevalancheStudioNativeActivitySnapshot } from "../../app/studio/_components/codevalancheStudioNativeActivitySnapshot.ts"
import { readActivitySnapshot, readSnapshotGit } from "../../lib/codevalanche/workspace/git/readActivitySnapshot.ts"
import { readGitConversation } from "../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readEffectiveGitSettings } from "../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { gitReadMethod, gitViews, readBranchPr, readBranchPrDetail } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"

const dir = "app/studio/_components/"
const cycles = 12

// Only the clock, React scheduling and the workspace transport are synthetic.
// Each read returns fresh objects even when the branch is unchanged.
function mount(branch: string | null, hasPR: boolean, remote: boolean, paintAtStart: boolean) {
  let shared: any
  let tick!: () => Promise<void>
  const reads = { settings: 0, activity: 0, git: 0, list: 0, detail: 0, forced: 0 }
  const unexpected: string[] = []
  async function requestCodevalancheWorkspace(id: string, path: string, init?: RequestInit) {
    if (id !== "demo" || (init?.method ?? "GET") !== "GET") unexpected.push(id + " " + path)
    if (path === "/git?view=settings") {
      reads.settings++
      return Response.json({})
    }
    if (path === "/git?view=activity" || path === "/git?view=activity&refreshPullRequest=1") {
      reads.activity++
      if (path.includes("refreshPullRequest=1")) reads.forced++
      return Response.json({ ok: true, activity: {
        generatedAt: "2026-12-27T00:00:00Z", isGitRepo: true, repositoryRoot: "/demo", branch,
        detached: !branch, upstream: null, ahead: null, behind: null, additions: null, deletions: null,
        repository: null, changedFileCount: 0,
      } })
    }
    if (path === "/git?view=activity-git") {
      reads.git++
      return Response.json({ ok: true, state: {
        initialized: true, currentBranch: branch, defaultBranch: "main", remotes: remote ? ["origin"] : [],
        repositoryRoot: "/demo", headSha: null, detached: !branch, upstream: null, ahead: 0, behind: 0,
        staged: 0, unstaged: 0, untracked: 0, conflicted: 0, dirty: false, branches: [], agentCopyReadOnly: true,
      } })
    }
    const pr = { number: 33, headRefName: branch, state: "open", headSha: "a".repeat(40) }
    if (branch && path === "/pull-requests?state=open&headRefName=" + encodeURIComponent(branch) + "&limit=1") {
      reads.list++
      return Response.json({ ok: true, pullRequests: hasPR ? [pr] : [] })
    }
    if (hasPR && path === "/pull-requests/33") {
      reads.detail++
      return Response.json({ ok: true, pullRequest: {
        ...pr, title: "Changes", url: "https://example.test/33", mergeability: "mergeable", draft: false, baseRefName: "main",
      } })
    }
    unexpected.push(path)
    return Response.json({}, { status: 404 })
  }
  const activity = new HookFixture().load(dir + "codevalancheStudioActivitySnapshot.tsx",
    ["useCodevalancheStudioActivitySnapshot", "emptyState", "CODEVALANCHE_ACTIVITY_CLIENT_READ_BUDGET_MS"], {
      requestCodevalancheWorkspace, composeCodevalancheStudioNativeActivitySnapshot,
      readActivitySnapshot, readSnapshotGit, gitReadMethod, gitViews, CodevalancheStudioError: Error,
      useCodevalancheStudioAgentCopyConversation: () => null,
      startCodevalancheStudioActivityGitPoll: (cb: () => Promise<void>) => { tick = cb; return () => {} },
      startVisibleCompletionScheduledBrowserPoll: () => () => {},
      CODEVALANCHE_ACTIVITY_PR_POLL_MS: 360000,
    })
  const bar = new HookFixture().load(dir + "CodevalancheStudioConversationPullRequestBar.tsx",
    ["CodevalancheStudioConversationPullRequestBar"], {
      requestCodevalancheWorkspace, gitReadMethod, gitViews, readGitConversation, readEffectiveGitSettings,
      readBranchPr, readBranchPrDetail, projectConversationPullRequestBar: () => ({ kind: "hidden" }),
      useOptionalCodevalancheStudioActivitySnapshot: () => shared,
    })
  function draw() {
    shared = activity.render({ workspaceId: "demo", workspaceRoot: "/demo", enabled: true })
    bar.render({ workspaceId: "demo", conversationId: "conv", conversationTitle: "Title", enabled: true })
  }
  draw()
  return {
    reads,
    change(next: string) { branch = next },
    async cycle(force = false) {
      const done = force ? shared.refresh({ force: true, refreshPullRequest: true }) : tick()
      if (paintAtStart) draw()
      await done
      draw()
      await settle()
      // Drain both response bodies and the continuation that sets the next due time.
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(shared.freshness, "fresh")
      assert.equal(shared.snapshot.git.currentBranch, branch)
      assert.deepEqual(unexpected, [])
    },
    close() { activity.unmount(); bar.unmount() },
  }
}

for (const paint of [false, true]) {
  const mode = paint ? "start and completion" : "completion only"
  for (const [branch, exists, remote, list, detail] of [
    ["main", false, true, 0, 0],
    [null, false, true, 0, 0],
    ["local", false, false, 0, 0],
    ["topic", false, true, 1, 0],
    ["topic", true, true, 1, 1],
  ] as const) {
    test(`Activity Git 12 cycles, ${mode}, ${branch ?? "detached"}, PR=${exists}`, async t => {
      const f = mount(branch, exists, remote, paint)
      t.after(() => f.close())
      await settle()
      for (let i = 0; i < cycles; i++) await f.cycle()
      assert.deepEqual(f.reads, { settings: 1, activity: cycles, git: cycles, list, detail, forced: 1 })
    })
  }
  test(`Activity PR follows a branch change and an explicit refresh, ${mode}`, async t => {
    const f = mount("topic", true, true, paint)
    t.after(() => f.close())
    await settle()
    await f.cycle()
    f.change("other/topic")
    await f.cycle()
    assert.deepEqual(f.reads, { settings: 1, activity: 2, git: 2, list: 2, detail: 2, forced: 1 })
    await f.cycle(true)
    assert.deepEqual(f.reads, { settings: 1, activity: 3, git: 3, list: 3, detail: 3, forced: 2 })
  })
}

test("an unchanged native branch is checked on the first Git cycle after the dedicated interval", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const f = mount("topic", true, true, true)
  t.after(() => f.close())
  await settle()
  await f.cycle()
  t.mock.timers.tick(359_999)
  await f.cycle()
  assert.equal(f.reads.list, 1)
  t.mock.timers.tick(1)
  await f.cycle()
  assert.equal(f.reads.list, 2)
  assert.equal(f.reads.detail, 2)
})
