import { readGitPaths, readGitReview, readGitStage } from "../lib/codevalanche/workspace/git/readGitStatus.ts"
import { readGitConversation, readGitReviewBranches } from "../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readEffectiveGitSettings } from "../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { gitViews, gitReadMethod, readBranchPr, readBranchPrDetail, readPrCommit, readPrCreated, readPrMerge, readPrTemplateReply } from "../lib/generated/contracts/workspace-routes/git-reads.ts"
import { PR_TITLE_UTF16, PR_BODY_UTF16 } from "../lib/generated/contracts/wire-constants/wire-constants.ts"
import { localizedFiles, localizedTexts, textKeys } from "./helpers/localizedTexts.mts"
import assert from "node:assert/strict"
import { find, HookFixture, settle } from "./_helpers/codevalancheSettingsOwnershipHarness.mts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "../app/studio/_components/codevalancheStudioErrors.ts"
import test from "node:test"
import fs from "node:fs"
import path from "node:path"
import {
  COMMIT_AND_PR_REFUSAL_LOCALE_KEYS,
  COMMIT_AND_PR_STEP_LOCALE_KEYS,
  buildConversationPrCreateBranchBody,
  conversationPrCreateBranchFailure,
  projectConversationPullRequestBar,
  runCommitAndPrPipeline,
  type CommitAndPrStep,
  type ConversationGitSnapshot,
  type ConversationPrSnapshot,
} from "../app/studio/_components/codevalancheStudioConversationPullRequestBarModel.ts"

const BASE_GIT: ConversationGitSnapshot = {
  initialized: true,
  currentBranch: "feat/add-divide",
  defaultBranch: "main",
  upstream: "origin/feat/add-divide",
  ahead: 1,
  stagedCount: 0,
  unstagedCount: 2,
  untrackedCount: 0,
  hasRemote: true,
  isWorktree: true,
}

const OPEN_PR: ConversationPrSnapshot = {
  number: 7,
  title: "Add divide helper",
  url: "https://github.com/example-org/sample/pull/7",
  state: "open",
  draft: false,
  headBranch: "feat/add-divide",
  headSha: "a".repeat(40),
  baseBranch: "main",
  mergeable: true,
  reviewDecision: null,
  reviewCommentCount: 0,
  reviewComments: [],
  checks: { state: "passing", total: 2, failedNames: [] },
}

test("projectConversationPullRequestBar surfaces Commit & PR when changes exist and no PR is open", () => {
  const view = projectConversationPullRequestBar({ git: BASE_GIT, pr: null, mergedInfo: null })
  assert.equal(view.kind, "commit_and_pr")
  if (view.kind === "commit_and_pr") {
    assert.equal(view.changedCount, 2)
    assert.equal(view.branch, "feat/add-divide")
  }
})

test("projectConversationPullRequestBar surfaces Fix CI, Ask agent to resolve, and Merge on open PR", () => {
  const failingPr: ConversationPrSnapshot = {
    ...OPEN_PR,
    reviewDecision: "CHANGES_REQUESTED",
    reviewCommentCount: 1,
    reviewComments: [{ author: "maintainer", path: "calc.js", line: 12, body: "Handle division by zero" }],
    checks: { state: "failing", total: 2, failedNames: ["unit-tests"] },
  }
  const view = projectConversationPullRequestBar({ git: BASE_GIT, pr: failingPr, mergedInfo: null })
  assert.equal(view.kind, "open_pr")
  if (view.kind === "open_pr") {
    assert.equal(view.showFixCi, true)
    assert.equal(view.showResolveReview, true)
    assert.equal(view.showMerge, true)
  }
})

test("projectConversationPullRequestBar marks worktree completed and main synced after merge", () => {
  const view = projectConversationPullRequestBar({
    git: BASE_GIT,
    pr: OPEN_PR,
    mergedInfo: { number: 7, url: OPEN_PR.url, syncedDefaultBranch: "main" },
  })
  assert.equal(view.kind, "merged_pr")
  if (view.kind === "merged_pr") {
    assert.equal(view.prNumber, 7)
    assert.equal(view.syncedDefaultBranch, "main")
    assert.equal(view.worktreeCompleted, true)
  }
})

test("runCommitAndPrPipeline honors createDraft setting, branches off main, commits, and opens PR", async () => {
  const steps: CommitAndPrStep[] = []
  let createdBranch = ""
  let committedMessage = ""
  let createdPr: { title: string; body: string; base?: string; draft: boolean } | null = null

  const result = await runCommitAndPrPipeline({
    conversationTitle: "Add divide by zero guard",
    branchPrefix: "feat",
    createDraft: true,
    onStepStart: (step) => steps.push(step),
    readGitChanges: async () => ({
      currentBranch: "main",
      defaultBranch: "main",
      statusToken: "tok-1",
      stagedPaths: [],
      unstagedPaths: ["calc.js"],
      untrackedPaths: ["test.js"],
    }),
    stagePaths: async () => ({ statusToken: "tok-2" }),
    createAndSwitchBranch: async (name) => { createdBranch = name },
    suggestCommitMessage: async () => "Add divide by zero guard",
    commitStaged: async (msg) => { committedMessage = msg; return { sha: "abc1234" } },
    generatePrDetails: async () => ({ title: "Add divide by zero guard", body: "## Summary\n\n- Guard zero division" }),
    createPullRequest: async (input) => { createdPr = input; return { url: "https://github.com/example-org/sample/pull/12" } },
  })

  assert.equal(result.ok, true)
  assert.deepEqual(steps, ["stage", "branch", "commit_message", "commit", "pr_description", "create_pr"])
  assert.equal(createdBranch, "feat/add-divide-by-zero-guard")
  assert.equal(committedMessage, "Add divide by zero guard")
  assert.equal(createdPr?.title, "Add divide by zero guard")
  assert.equal(createdPr?.base, "main")
  assert.equal(createdPr?.draft, true)
})

test("runCommitAndPrPipeline reports exact failing step and resumes cleanly without repeating commit", async () => {
  let commitCalls = 0
  let createAttempts = 0

  const ports = {
    conversationTitle: "Fix rounding",
    createDraft: false,
    readGitChanges: async () => ({
      currentBranch: "feat/fix-rounding",
      defaultBranch: "main",
      statusToken: "tok-1",
      stagedPaths: ["calc.js"],
      unstagedPaths: [],
      untrackedPaths: [],
    }),
    stagePaths: async () => ({ statusToken: "tok-1" }),
    createAndSwitchBranch: async () => {},
    suggestCommitMessage: async () => "Fix rounding",
    commitStaged: async () => { commitCalls += 1; return { sha: "def5678" } },
    generatePrDetails: async () => ({ title: "Fix rounding", body: "Fixes rounding" }),
    createPullRequest: async () => {
      createAttempts += 1
      if (createAttempts === 1) throw new Error("GitHub timed out")
      return { url: "https://github.com/example-org/sample/pull/13" }
    },
  }

  const first = await runCommitAndPrPipeline(ports)
  assert.equal(first.ok, false)
  if (!first.ok) {
    assert.equal(first.failedStep, "create_pr")
    assert.match(first.reason, /GitHub timed out/)
    assert.equal(commitCalls, 1)

    const resumed = await runCommitAndPrPipeline(ports, {
      resumeFrom: first.failedStep,
      resumeState: first.resumeState,
    })
    assert.equal(resumed.ok, true)
    assert.equal(commitCalls, 1)
  }
})

const CODEVALANCHE_STUDIO_ACTIVITY_PULL_REQUEST_LOCALE_KEYS = textKeys("studio.git.")

test("all ActivityPullRequest locale bundles define every new PR bar and diff comment key", () => {
  const files = localizedFiles("Studio")
  assert.ok(files.length >= 18)
  for (const stepKey of Object.values(COMMIT_AND_PR_STEP_LOCALE_KEYS)) {
    assert.ok((CODEVALANCHE_STUDIO_ACTIVITY_PULL_REQUEST_LOCALE_KEYS as readonly string[]).includes(stepKey))
  }
  for (const file of files) {
    const content = localizedTexts(file)
    for (const key of CODEVALANCHE_STUDIO_ACTIVITY_PULL_REQUEST_LOCALE_KEYS) {
      assert.ok(content[key], `${file} is missing key ${key}`)
    }
  }
})

const confirmPorts = (changes: { staged: string[]; unstaged: string[]; untracked: string[] }, staged: string[][], committed: string[]) => ({
  conversationTitle: "Guard",
  branchPrefix: null,
  createDraft: false,
  readGitChanges: async () => ({
    currentBranch: "fix/guard",
    defaultBranch: "main",
    statusToken: "tok-1",
    stagedPaths: changes.staged,
    unstagedPaths: changes.unstaged,
    untrackedPaths: changes.untracked,
  }),
  stagePaths: async (paths: readonly string[]) => { staged.push([...paths]); return { statusToken: "tok-2" } },
  createAndSwitchBranch: async () => {},
  suggestCommitMessage: async () => "Guard",
  commitStaged: async (message: string) => { committed.push(message); return { sha: "abc1234" } },
  generatePrDetails: async () => null,
  createPullRequest: async () => ({ url: "https://github.com/example-org/sample/pull/13" }),
})

test("Commit & PR commits exactly the confirmed files: a file that appeared after confirming stops it before staging", async () => {
  const staged: string[][] = []
  const committed: string[] = []
  const result = await runCommitAndPrPipeline(
    confirmPorts({ staged: [], unstaged: ["calc.js"], untracked: ["test.js", "secret.env"] }, staged, committed),
    { confirmedPaths: ["calc.js", "test.js"] },
  )
  assert.equal(result.ok, false)
  assert.equal(result.ok ? null : result.failedStep, "stage")
  assert.equal(result.ok ? null : result.reasonCode, "files_changed_since_confirm")
  assert.deepEqual(staged, [])
  assert.deepEqual(committed, [])
})

test("Commit & PR stages every confirmed file, also the rest of one staged in part, then commits", async () => {
  const staged: string[][] = []
  const committed: string[] = []
  const result = await runCommitAndPrPipeline(
    confirmPorts({ staged: ["calc.js"], unstaged: ["calc.js", "readme.md"], untracked: ["test.js"] }, staged, committed),
    { confirmedPaths: ["calc.js", "readme.md", "test.js"] },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(staged, [["calc.js", "readme.md", "test.js"]])
  assert.deepEqual(committed, ["Guard"])
})

test("a refusal carries a code the bar words in every language, never an English sentence", async () => {
  const result = await runCommitAndPrPipeline({
    ...confirmPorts({ staged: [], unstaged: ["calc.js"], untracked: [] }, [], []),
    readGitChanges: async () => ({ currentBranch: "main", defaultBranch: "main", statusToken: "t", stagedPaths: [], unstagedPaths: ["calc.js"], untrackedPaths: [] }),
  }, { resumeFrom: "branch", resumeState: { branchName: "main" } })
  assert.equal(result.ok ? null : result.reasonCode, "protected_branch")
  for (const key of Object.values(COMMIT_AND_PR_REFUSAL_LOCALE_KEYS)) {
    assert.ok((CODEVALANCHE_STUDIO_ACTIVITY_PULL_REQUEST_LOCALE_KEYS as readonly string[]).includes(key), key)
  }
})

// Drum 11 on 1.1.74.6 (24 Nov 2026): every Commit & PR from main stopped at "Preparing branch" with
// "A Git request must name a supported action", because the step posted { action, branch } with no surface.
test("Commit & PR creates its branch on the Activity Git surface the native route serves", () => {
  const body = buildConversationPrCreateBranchBody("cv/proba-tura-1")
  assert.deepEqual(body, { surface: "activity_git", action: "create_branch", name: "cv/proba-tura-1", checkout: true, applyPrefix: false })
  const git = path.join(process.cwd(), "desktop/native/rust/codevalanche-projects/src/git")
  const native = fs.readFileSync(path.join(git, "routes.rs"), "utf8")
  assert.match(native, /body\["surface"\] == "activity_git"/u, "the native route still dispatches the Activity Git surface")
  const activity = fs.readFileSync(path.join(git, "activity.rs"), "utf8")
  const start = activity.indexOf('"create_branch" => {')
  const end = activity.indexOf('"checkout_branch" => {', start)
  assert.ok(start >= 0 && end > start, "the native create_branch handler is present and bounded")
  const handler = activity.slice(start, end)
  assert.match(handler, /body\["name"\]/u, "create_branch reads the branch from name")
  assert.match(handler, /body\["applyPrefix"\] == false/u, "the already prefixed name is not prefixed twice")
  assert.match(handler, /body\["checkout"\] == false/u)
})

test("a refused branch step shows the route's own reason", () => {
  assert.equal(conversationPrCreateBranchFailure({ ok: true, result: { ok: true } }), null)
  assert.equal(conversationPrCreateBranchFailure({ ok: false, result: { ok: false, message: "Branch x already exists." } }), "Branch x already exists.")
  assert.equal(conversationPrCreateBranchFailure({ ok: false, error: "older route" }), "older route")
  assert.equal(conversationPrCreateBranchFailure(null), "")
})

// DRUM-ZI 28 Nov 2026, treapta 2 "commit și PR": the agent changed more files
// after the pull request was opened. The row offered only Merge (merging the PR
// without them) or "PR #7"; the new work had to go through Commit, a typed
// message and Commit and push elsewhere. Like the reference app, the row now
// offers Commit and push to the open pull request, with the generated message.
test("an open PR with new local work offers Commit and push on its branch, not Merge", () => {
  const view = projectConversationPullRequestBar({ git: BASE_GIT, pr: OPEN_PR, mergedInfo: null })
  assert.equal(view.kind, "open_pr")
  assert.deepEqual(view.kind === "open_pr" ? view.publish : null, { changedCount: 2, aheadCount: 1, branch: "feat/add-divide" })
  const clean = projectConversationPullRequestBar({ git: { ...BASE_GIT, ahead: 0, unstagedCount: 0 }, pr: OPEN_PR, mergedInfo: null })
  assert.equal(clean.kind === "open_pr" ? clean.publish : "?", null, "nothing new: the PR row stays as it was")
  const elsewhere = projectConversationPullRequestBar({ git: { ...BASE_GIT, currentBranch: "other" }, pr: OPEN_PR, mergedInfo: null })
  assert.equal(elsewhere.kind === "open_pr" ? elsewhere.publish : "?", null, "another branch is never pushed to this PR")
})

test("Commit and push to the open PR commits the confirmed files and pushes, opening no second PR", async () => {
  const steps: CommitAndPrStep[] = []
  const committed: string[] = []
  let pushes = 0
  let created = 0
  const result = await runCommitAndPrPipeline({
    conversationTitle: "Guard",
    onStepStart: (step) => steps.push(step),
    readGitChanges: async () => ({ currentBranch: "feat/add-divide", defaultBranch: "main", statusToken: "t1",
      stagedPaths: [], unstagedPaths: ["calc.js"], untrackedPaths: [] }),
    stagePaths: async () => ({ statusToken: "t2" }),
    createAndSwitchBranch: async () => { throw new Error("no branch is created for an open PR") },
    suggestCommitMessage: async () => "Handle zero",
    commitStaged: async (message) => { committed.push(message); return { sha: "def5678" } },
    generatePrDetails: async () => { throw new Error("an open PR keeps its title") },
    createPullRequest: async () => { created += 1; return { url: "https://example.test/pull/8" } },
    pushBranch: async () => { pushes += 1 },
  }, { confirmedPaths: ["calc.js"], openPullRequest: { url: OPEN_PR.url } })
  assert.equal(result.ok, true)
  assert.equal(result.ok ? result.pullRequestUrl : null, OPEN_PR.url)
  assert.deepEqual(steps, ["stage", "branch", "commit_message", "commit", "push"])
  assert.deepEqual(committed, ["Handle zero"])
  assert.equal(pushes, 1)
  assert.equal(created, 0)
  assert.ok(COMMIT_AND_PR_STEP_LOCALE_KEYS.push, "the push step is worded in every language")
})

test("review generated PR body before publish, cancel or reject any change of the branch or token", async () => {
  for (const mode of ["approve","cancel","switch","change"]) {
    let reads = 0
    const sent:string[] = []
    const result = await runCommitAndPrPipeline({
      conversationTitle:"Test",branchPrefix:null,createDraft:true,
      readGitChanges:async () => ({currentBranch:++reads === 3 && mode === "switch" ? "elsewhere" : "work",
        defaultBranch:"main", statusToken:reads === 3 && mode === "change" ? "new" : "A",
        stagedPaths:[],unstagedPaths:[],untrackedPaths:[]}),
      stagePaths:async()=>assert.fail(),createAndSwitchBranch:async()=>assert.fail(),
      suggestCommitMessage:async()=>null,commitStaged:async()=>assert.fail(),
      generatePrDetails:async()=>({ title:"Subject",body:"## Summary" }),
      reviewPullRequest:async details=>{
        assert.equal(details.body,"## Summary")
        assert.equal(sent.length,0)
        return mode === "cancel" ? null : { title:"Reviewed", body:"## Summary — OK" }
      },
      createPullRequest:async details=>{sent.push(details.title,details.body);return {url:"fixture"}}
    })
    assert.equal(result.ok,mode==="approve")
    assert.deepEqual(sent,mode==="approve"?["Reviewed","## Summary — OK"]:[])
    if(!result.ok && mode==="cancel")assert.equal(result.cancelled,true)
  }
})

test("local template precedes staging, and neither an unreadable template nor cancellation publishes a PR", async () => {
  for (const mode of ["bad","cancel","approve","retry"] as const) {
    const staged:string[][] = [], committed:string[] = [], published:string[] = []
    const template = "\n## Review\n\n- [ ] Check this  \n"
    const edited = template + "  my notes  \n"
    let reads = 0, reviews = 0
    const ports = {
      ...confirmPorts({ staged:[], unstaged:["file.ts"], untracked:[] }, staged, committed),
      readPrTemplate: async () => {
        if (!reads++) assert.equal(staged.length,0)
        if (mode === "bad") throw new Error("unreadable")
        return template
      },
      generatePrDetails: async () => assert.fail("no implicit generation"),
      reviewPullRequest: async (draft:{body:string}) => {
        assert.equal(draft.body, reviews++ ? edited : template)
        return {title:"Edited",body:edited,cancelled:mode === "cancel" && reviews === 1}
      },
      createPullRequest: async ({body}:{body:string}) => {
        if (mode === "retry" && reviews === 1) throw new Error("create refused")
        published.push(body)
        return {url:"fixture"}
      },
    }
    const result = await runCommitAndPrPipeline(ports,{confirmedPaths:["file.ts"]})
    assert.equal(result.ok,mode==="approve",mode)
    if (!result.ok && mode === "bad") {
      assert.equal(result.reason,"unreadable")
      assert.equal(staged.length + committed.length + published.length + reviews,0)
      continue
    }
    if (!result.ok) {
      assert.equal(!!result.cancelled,mode === "cancel")
      assert.equal(result.resumeState.prBody,edited)
      assert.equal(result.resumeState.commitSha,"abc1234")
      assert.equal(published.length,0)
      const retried = await runCommitAndPrPipeline(ports,{resumeFrom:result.failedStep,resumeState:result.resumeState})
      assert.equal(retried.ok,true)
    }
    assert.equal(committed.length,1)
    assert.deepEqual(published,[edited])
    assert.equal(reads,mode==="approve"?1:2)
  }
})

test("activity PR form uses the local template, shows the retained commit and resumes the same edits", async () => {
  const calls:string[] = []
  const sent:unknown[] = []
  let invalid = true
  const git = { initialized:true,currentBranch:"work",defaultBranch:"main",staged:1,remotes:["origin"] }
  const shared = { snapshot:{workspaceId:"demo", git}, refresh() {} }
  const screen = new HookFixture().load(
    "app/studio/_components/CodevalancheStudioConversationPullRequestBar.tsx", ["CodevalancheStudioConversationPullRequestBar"], {
      readGitPaths, readGitReview, readGitStage, readGitConversation, readGitReviewBranches, readEffectiveGitSettings, gitViews, gitReadMethod,
      readBranchPr, readBranchPrDetail, readPrCommit, readPrCreated, readPrMerge, readPrTemplateReply,
      Button:"button",Input:"input",Textarea:"textarea",CodevalancheStudioActivityRow:"row",
      GitPullRequest:"icon",Warning:"warning",BusyIndicator:"busy",
      CODEVALANCHE_STUDIO_ERROR_CODE,CodevalancheStudioError,
      studioT:(key:string, args?:unknown) => key+JSON.stringify(args || {}),
      useOptionalCodevalancheStudioActivitySnapshot:() => shared,
      PR_TITLE_UTF16,PR_BODY_UTF16,
      COMMIT_AND_PR_REFUSAL_LOCALE_KEYS,COMMIT_AND_PR_STEP_LOCALE_KEYS,projectConversationPullRequestBar,
      runCommitAndPrPipeline,requestCodevalancheStudioChangedFileCountRead() {},showToast() {},
      async requestCodevalancheWorkspace(project:string,url:string,init?:RequestInit) {
        assert.equal(project,"demo")
        const body = init?.body && JSON.parse(String(init.body))
        if (url === "/git?view=settings") return Response.json({settings:{effective:{createDraftPullRequests:true}}})
        if (url.includes("?state=open")) return Response.json({ok:true,pullRequests:[]})
        if (url === "/git?view=activity-git") return Response.json({ok:true,state:git})
        if (url === "/git?view=changes") return Response.json({ok:true,changes:{
          statusToken:"token",staged:git.staged?[{path:"file.md"}]:[],unstaged:[],untracked:[],
        }})
        calls.push(body?.action || url)
        if (url === "/pull-requests?view=template") {
          if (invalid) return Response.json({ok:false,code:"pull_request_template_unreadable"},{status:409})
          return Response.json({ok:true,body:"\n## Verify\n",template:{relativePath:"docs/PULL_REQUEST_TEMPLATE.md"}})
        }
        if (body?.action === "commit") {
          git.staged = 0
          return Response.json({ok:true,commit:{sha:"ac07814".padEnd(40,"0")}})
        }
        if (url === "/pull-requests") {
          sent.push(body)
          return Response.json({ok:true,pullRequest:{url:"https://github.com/example-org/sample/pull/8"}})
        }
        throw new Error(url)
      },
    })
  const render = () => screen.render({workspaceId:"demo",conversationId:"demo-chat",conversationTitle:"Topic",enabled:true})
  const byId = (id:string) => find(render(), n => n.props["data-testid"] === id)
  const click = async (id:string) => { byId(id).props.onClick(); await new Promise<void>(resolve => setImmediate(resolve)) }
  const edit = () => find(byId("conversation-pr-review"), n => n.type === "textarea")
  const decide = async (id:string,action:string) => {
    find(byId(id), n => n.type === "button" && n.props.children.startsWith(action)).props.onClick()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  try {
    render(); await settle()
    await click("conversation-commit-and-pr-button")
    await click("conversation-pr-confirm-submit")
    assert.deepEqual(calls,["/pull-requests?view=template"])
    assert.match(find(byId("conversation-pr-error"),n=>n.type==="row").props.label,/prTemplate.unreadable/)
    invalid = false
    find(byId("conversation-pr-error"),n=>n.type==="row").props.action.props.onClick()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(edit().props.value,"\n## Verify\n")
    edit().props.onChange({target:{value:"  new details\n"}})
    await decide("conversation-pr-review","studio.core.cancel")
    assert.match(byId("conversation-pr-local-commit").props.children,/ac07814.*work/)
    assert.equal(sent.length,0)
    await decide("conversation-pr-cancelled","studio.git.convPr.resume")
    assert.equal(edit().props.value,"  new details\n")
    await decide("conversation-pr-review","studio.remaining.createPullRequest")
    assert.deepEqual(calls,["/pull-requests?view=template","/pull-requests?view=template","commit","/pull-requests?view=template","/pull-requests"])
    assert.deepEqual(sent,[{title:"Topic",body:"  new details\n",base:"main",draft:true}])
  } finally { screen.unmount() }
})
