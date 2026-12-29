import { gitReadMethod, gitViews, readBranchPr, readBranchPrDetail, readPrCommit, readPrCreated, readPrMerge, readPrTemplateReply } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { readGitConversation, readGitReviewBranches } from "../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readEffectiveGitSettings } from "../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { readGitPaths, readGitReview, readGitStage } from "../../lib/codevalanche/workspace/git/readGitStatus.ts"
import { PR_TITLE_UTF16, PR_BODY_UTF16 } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
import assert from "node:assert/strict"
import test from "node:test"
import {
  COMMIT_AND_PR_REFUSAL_LOCALE_KEYS, COMMIT_AND_PR_STEP_LOCALE_KEYS, projectConversationPullRequestBar,
} from "../../app/studio/_components/codevalancheStudioConversationPullRequestBarModel.ts"
import {
  buildCodevalancheStudioPullRequestMergeRequest, readCodevalancheStudioPullRequestMergeRefusal, resolveCodevalancheStudioPullRequestMergeMethod,
} from "../../app/studio/_components/codevalancheStudioPullRequestActionsModel.ts"
import { setImmediate as settle } from "node:timers/promises"
import { deferred, find, HookFixture, nodes } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"

const byId = (tree: unknown, id: string) => find(tree, node => node.props["data-testid"] === id)
const hasId = (tree: unknown, id: string) => nodes(tree).some(node => node.props["data-testid"] === id)
const detail = (number: number, branch: string) => ({ ok: true, pullRequest: {
  number, title: `PR ${number}`, headRefName: branch, baseRefName: "main", state: "open", draft: false,
  headSha: String(number % 10).repeat(40), mergeability: "mergeable", url: `https://example.invalid/pr/${number}`,
} })

/** The production bar in one project; each agent conversation has its own copy and branch. */
function mount(answer: (url: string) => unknown) {
  const merges: string[] = [], bodies: unknown[] = []
  const merge = deferred<unknown>()
  let branch = "agent-a"
  let conversationId = "conversation-a"
  let shared = snapshot(branch)
  function snapshot(currentBranch: string) {
    return { snapshot: { workspaceId: "project", git: {
      initialized: true, currentBranch, defaultBranch: "main", remotes: ["origin"],
    } }, refresh: async () => undefined }
  }
  const screen = new HookFixture().load(
    "app/studio/_components/CodevalancheStudioConversationPullRequestBar.tsx", ["CodevalancheStudioConversationPullRequestBar"],
    {
      PR_TITLE_UTF16, PR_BODY_UTF16,
      Button: "button", CodevalancheStudioActivityRow: "row", GitPullRequest: "icon", GitMerge: "icon", Warning: "icon", Check: "icon",
      BusyIndicator: "busy", studioT: (key: string, values?: { number?: number }) => `${key}${values?.number ? `:${values.number}` : ""}`,
      useOptionalCodevalancheStudioActivitySnapshot: () => shared,
      COMMIT_AND_PR_REFUSAL_LOCALE_KEYS, COMMIT_AND_PR_STEP_LOCALE_KEYS, projectConversationPullRequestBar,
      buildCodevalancheStudioPullRequestMergeRequest, readCodevalancheStudioPullRequestMergeRefusal, resolveCodevalancheStudioPullRequestMergeMethod,
      gitReadMethod, gitViews, readGitConversation, readGitReviewBranches, readEffectiveGitSettings, readGitPaths, readGitReview, readGitStage,
      readPrCommit, readPrCreated, readPrMerge, readBranchPr, readBranchPrDetail, readPrTemplateReply,
      showToast() {}, requestCodevalancheStudioChangedFileCountRead() {},
      requestCodevalancheRoute(url: string, init: { body: string }) { merges.push(url); bodies.push(JSON.parse(init.body)); return merge.promise.then(body => ({ ok: true, json: async () => body })) },
      async requestCodevalancheWorkspace(_workspaceId: string, url: string) {
        const body = url === "/git?view=settings" ? { settings: { effective: { pullRequestMergeMethod: "squash" } } } : await answer(url)
        return { ok: (body as { ok?: boolean }).ok !== false, json: async () => body }
      },
    },
  )
  const render = () => screen.render({ workspaceId: "project", conversationId, conversationTitle: "Fixture", enabled: true })
  return {
    render, merges, bodies, merge,
    git(currentBranch: string) { branch = currentBranch; shared = snapshot(branch); return render() },
    openSame(next: string) { conversationId = next; return render() },
    open(nextConversation: string, nextBranch: string) { conversationId = nextConversation; return this.git(nextBranch) },
  }
}

test("a late pull request answer never offers to merge another conversation's pull request", async () => {
  const late = deferred<unknown>()
  const f = mount(url => url.includes("headRefName=agent-a") ? { ok: true, pullRequests: [{ number: 11 }] }
    : url === "/pull-requests/11" ? late.promise
    : { ok: true, pullRequests: [] })
  f.render()
  await settle()
  f.open("conversation-b", "agent-b")
  await settle()
  late.resolve(detail(11, "agent-a"))
  await settle()
  assert.equal(hasId(f.render(), "conversation-pr-merge"), false)
})

test("a finished merge is reported only in the conversation that asked for it", async () => {
  const f = mount(url => url.includes("headRefName=agent-a") ? { ok: true, pullRequests: [{ number: 11 }] }
    : url.includes("headRefName=agent-b") ? { ok: true, pullRequests: [{ number: 22 }] }
    : detail(url.endsWith("/11") ? 11 : 22, url.endsWith("/11") ? "agent-a" : "agent-b"))
  f.render()
  await settle()
  byId(f.render(), "conversation-pr-merge").props.onClick()
  await settle() // The saved merge method is read again first.
  assert.match(f.merges[0]!, /pull-requests\/11/u)
  assert.deepEqual(f.bodies[0], { action: "merge", method: "squash", headSha: "1".repeat(40) }, "only the commit this row was read at")
  f.open("conversation-b", "agent-b")
  await settle()
  f.merge.resolve({ ok: true })
  await settle()
  const tree = f.render()
  assert.equal(hasId(tree, "conversation-pr-merged"), false)
  assert.equal(byId(tree, "conversation-pr-merge").props.label, "studio.git.merge.button:22")
})

test("a failed read keeps the open pull request of the branch and never one of another branch", async () => {
  let failing = ""
  const refused = { ok: false, code: "provider_failed", error: "GitHub refused the request." }
  const f = mount(url => failing && url.includes(failing) ? refused
    : url.includes("headRefName=agent-a") ? { ok: true, pullRequests: [{ number: 11 }] }
    : url.endsWith("/11") ? detail(11, "agent-a") : { ok: true, pullRequests: [] })
  f.render()
  await settle()
  assert.equal(hasId(f.render(), "conversation-pr-merge"), true)
  for (failing of ["state=open", "/pull-requests/11"]) {
    f.git("agent-a")
    await settle()
    assert.equal(hasId(f.render(), "conversation-pr-merge"), true, `${failing} failed`)
  }
  failing = "state=open"
  f.git("other-branch")
  await settle()
  assert.equal(hasId(f.render(), "conversation-pr-merge"), false)
  failing = ""
  f.git("agent-a")
  await settle()
  assert.equal(hasId(f.render(), "conversation-pr-merge"), true)
})

test("two conversations in the same project folder keep the open pull request on screen", async () => {
  const f = mount(url => url.includes("headRefName=agent-a") ? { ok: true, pullRequests: [{ number: 11 }] } : detail(11, "agent-a"))
  f.render()
  await settle()
  assert.equal(hasId(f.render(), "conversation-pr-merge"), true)
  f.openSame("conversation-b")
  await settle()
  assert.equal(hasId(f.render(), "conversation-pr-merge"), true)
})

test("merge rereads the branch pull request and refuses a different commit", async () => {
  let moved = false
  let details = 0
  const f = mount(url => {
    if (url.includes("headRefName=agent-a")) return { ok: true, pullRequests: [{ number: 11 }] }
    const result = detail(11, "agent-a")
    if (moved) result.pullRequest.headSha = "2".repeat(40)
    details++
    return result
  })
  f.render()
  await settle()
  moved = true
  byId(f.render(), "conversation-pr-merge").props.onClick()
  await settle()
  assert.equal(details, 2)
  assert.deepEqual(f.merges, [])
})
