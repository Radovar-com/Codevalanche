import { readGitPaths } from "../../lib/codevalanche/workspace/git/readGitStatus.ts"
import { readGitConversation, readGitReviewBranches } from "../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readEffectiveGitSettings } from "../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { gitViews, gitReadMethod, readBranchPr, readBranchPrDetail, readPrTemplateReply } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import assert from "node:assert/strict"
import test from "node:test"
import {
  COMMIT_AND_PR_REFUSAL_LOCALE_KEYS,
  COMMIT_AND_PR_STEP_LOCALE_KEYS,
  projectConversationPullRequestBar,
  type CommitAndPrPipelinePorts,
  type CommitAndPrPipelineResult,
} from "../../app/studio/_components/codevalancheStudioConversationPullRequestBarModel.ts"
import { cn } from "../../lib/utils.ts"
import { deferred, find, HookFixture, nodes, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"

const actionId = "conversation-commit-and-pr-button"
const loadingId = "conversation-commit-and-pr-loading"
const confirmId = "conversation-pr-confirm"
const byId = (tree: unknown, id: string) => find(tree, node => node.props["data-testid"] === id)
const hasId = (tree: unknown, id: string) => nodes(tree).some(node => node.props["data-testid"] === id)
const label = (tree: unknown) => find(tree, node => node.props["data-slot"] === "activity-label").props.children

function assertHiddenSpinner(tree: unknown) {
  const icon = find(tree, node => node.type === "svg")
  assert.equal(icon.props["aria-hidden"], true)
  assert.equal(icon.props.role, undefined)
  assert.equal(icon.props["aria-label"], undefined)
  assert.deepEqual(icon.props.className.split(" ").sort(), ["animate-spin", "size-[var(--cv-icon)]"])
}

async function mount(openPr: boolean) {
  const changedFiles = deferred<unknown>()
  const pipeline = deferred<CommitAndPrPipelineResult>()
  const submitted: unknown[] = []
  const reads: string[] = []
  const unexpected: string[] = []
  let sharedUses = 0
  const sharedSpinner = new HookFixture().load("app/_components/Spinner.tsx", ["Spinner", "SIZE_CLASS"], {
    LoaderCircle: "svg",
    cn: (...classes: Parameters<typeof cn>) => { sharedUses++; return cn(...classes) },
  }).leaf()
  const BusyIndicator = new HookFixture().load("components/ui/screen-states.tsx", ["BusyIndicator"], {
    Spinner: sharedSpinner, cn,
  }).leaf()
  const CodevalancheStudioActivityRow = new HookFixture().load(
    "app/studio/_components/CodevalancheStudioActivityRow.tsx", ["CodevalancheStudioActivityRow"],
    { Button: "button", ChevronDown: "chevron", ExternalLink: "external-link", cn },
  ).leaf()
  const shared = {
    snapshot: { workspaceId: "fixture-workspace", git: { initialized: true, currentBranch: "fixture-branch",
      defaultBranch: "main", staged: 1, remotes: ["origin"] } },
    refresh() { assert.fail("fixture must not refresh external Git") },
  }
  const screen = new HookFixture().load(
    "app/studio/_components/CodevalancheStudioConversationPullRequestBar.tsx", ["CodevalancheStudioConversationPullRequestBar"],
    {
      readGitPaths, readGitConversation, readGitReviewBranches, readEffectiveGitSettings, gitViews, gitReadMethod, readBranchPr, readBranchPrDetail, readPrTemplateReply,
      Button: "button", CodevalancheStudioActivityRow, GitPullRequest: "pull-icon", Warning: "warning-icon",
      Loader2: "svg", BusyIndicator,
      studioT: (key: string) => key,
      useOptionalCodevalancheStudioActivitySnapshot: () => shared,
      COMMIT_AND_PR_REFUSAL_LOCALE_KEYS, COMMIT_AND_PR_STEP_LOCALE_KEYS, projectConversationPullRequestBar,
      runCommitAndPrPipeline(ports: CommitAndPrPipelinePorts, options: unknown) {
        submitted.push(options)
        ports.onStepStart?.("stage")
        return pipeline.promise
      },
      requestCodevalancheWorkspace(workspaceId: string, url: string, init?: RequestInit) {
        reads.push(url)
        if (workspaceId !== "fixture-workspace" || (init?.method ?? "GET") !== "GET") {
          unexpected.push(workspaceId + " " + url)
        }
        let body: unknown
        if (url === "/git?view=settings") body = { settings: { effective: { createDraftPullRequests: false } } }
        else if (url === "/pull-requests?state=open&headRefName=fixture-branch&limit=1") {
          body = { ok: true, pullRequests: openPr ? [{ number: 7 }] : [] }
        } else if (url === "/pull-requests/7" && openPr) {
          body = { ok: true, pullRequest: { number: 7, headRefName: "fixture-branch", state: "open",
            title: "Changes", baseRefName: "main", headSha: "1".repeat(40), draft: false, mergeability: "mergeable", url: "https://example.invalid/pr/7" } }
        } else if (url === "/git?view=changes") body = changedFiles.promise
        else unexpected.push(url)
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
      },
    },
  )
  const render = () => screen.render({ workspaceId: "fixture-workspace", conversationId: "fixture-conversation",
    conversationTitle: "Fixture", enabled: true })
  render()
  await new Promise<void>(resolve => setImmediate(resolve))
  render()
  async function openConfirmation() {
    byId(render(), actionId).props.onClick()
    const pending = render()
    assert.equal(hasId(pending, confirmId), false)
    const loading = byId(pending, loadingId)
    assertHiddenSpinner(loading)
    byId(pending, actionId).props.onClick()
    assert.equal(reads.filter(url => url === "/git?view=changes").length, 1)
    assert.deepEqual(submitted, [])
    changedFiles.resolve({ ok: true, changes: { staged: [{ path: "fixture.txt" }], unstaged: [{ path: "fixture.txt" }], untracked: [] } })
    await settle()
    const confirmation = byId(render(), confirmId)
    assert.equal(hasId(render(), loadingId), false)
    assert.deepEqual(nodes(confirmation).filter(node => node.type === "li").map(node => node.props.children), ["fixture.txt"])
    return confirmation
  }
  return { render, openConfirmation, pipeline, submitted, unexpected, sharedUses: () => sharedUses }
}

for (const [openPr, expectedLabel] of [
  [false, "studio.git.convPr.commitAndPr"],
  [true, "studio.controls.git.commitAndPush"],
] as const) {
  test(expectedLabel + " keeps its loading marker and asks for confirmation files once", async () => {
    const f = await mount(openPr)
    assert.equal(label(byId(f.render(), actionId)), expectedLabel)
    assert.equal(hasId(f.render(), loadingId), false)
    const confirmation = await f.openConfirmation()
    byId(confirmation, "conversation-pr-confirm-cancel").props.onClick()
    assert.equal(hasId(f.render(), confirmId), false)
    assert.equal(label(byId(f.render(), actionId)), expectedLabel)
    assert.deepEqual(f.submitted, [])
    assert.deepEqual(f.unexpected, [])
    assert.ok(f.sharedUses() > 0, "confirmation UI uses the shared decorative BusyIndicator")
  })
}

test("an active pipeline step keeps one live status and a failed step returns to its alert", async () => {
  const f = await mount(false)
  const confirmation = await f.openConfirmation()
  const usesBeforeStep = f.sharedUses()
  byId(confirmation, "conversation-pr-confirm-submit").props.onClick()
  const running = f.render()
  const active = byId(running, "conversation-pr-step")
  assert.equal(active.props.role, "status")
  assert.equal(nodes(active).filter(node => node.props.role === "status").length, 1)
  assert.equal(label(active), "studio.git.convPr.step.stage")
  assertHiddenSpinner(active)
  assert.equal(hasId(running, actionId), false)
  assert.equal(hasId(running, confirmId), false)
  assert.deepEqual(f.submitted, [{ confirmedPaths: ["fixture.txt"], openPullRequest: undefined }])
  f.pipeline.resolve({ ok: false, failedStep: "stage", reason: "Fixture refused", resumeState: {} })
  await settle()
  const failed = f.render()
  assert.equal(hasId(failed, "conversation-pr-step"), false)
  const error = byId(failed, "conversation-pr-error")
  assert.equal(error.props.role, "alert")
  assert.equal(label(error), "studio.git.convPr.failedAt")
  assert.equal(byId(error, "conversation-pr-resume").type, "button")
  assert.deepEqual(f.unexpected, [])
  assert.equal(f.sharedUses(), usesBeforeStep + 1, "pipeline status uses the shared decorative BusyIndicator")
})
