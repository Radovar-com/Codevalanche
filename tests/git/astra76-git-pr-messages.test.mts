import { gitReadMethod, gitViews, readPrItem, readPrPage, readPrReceipt, readPrSuggestionReply, readPrTemplateReply, readPrWatch } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { readGitReviewBranches } from "../../lib/codevalanche/workspace/git/readGitActivity.ts"
import { readEffectiveGitSettings } from "../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { readGitReview } from "../../lib/codevalanche/workspace/git/readGitStatus.ts"
import { PR_TITLE_UTF16, PR_BODY_UTF16 } from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
import "../_helpers/repair-r09/L2/_loader/register.mts"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { HookFixture, find, nodes, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import * as model from "../../app/studio/_components/codevalancheStudioGitPullRequestsModel.ts"
import { codevalanchePullRequestCheckBucket, summarizeCodevalanchePullRequestChecks, type CodevalanchePullRequestCheck } from "../../lib/codevalanche/workspace/git/prReadModel.ts"
import { requestCodevalancheWorkspace } from "../../app/studio/_components/codevalancheStudioWorkspaceRequest.ts"
import { canMergeCodevalancheStudioPullRequest } from "../../app/studio/_components/codevalancheStudioPullRequestActionsModel.ts"
import { clearPendingPullRequestFixes, deliverPullRequestFixToConversation, enqueuePendingPullRequestFix, peekPendingPullRequestFix } from "../../app/studio/_components/codevalancheStudioPullRequestFixDelivery.ts"
import { buildShortPullRequestFormDefaults } from "../../app/studio/_components/codevalancheStudioPullRequestFormDefaults.ts"
import { subscribeToCodevalancheWake } from "../../lib/ui/codevalancheWakeSignal.ts"
import { describeCodevalancheStudioPullRequestWatch } from "../../app/studio/_components/codevalancheStudioPullRequestWatch.ts"
import { prefillCodevalancheStudioPullRequestTitle } from "../../app/studio/_components/codevalancheStudioPullRequestTitlePrefill.ts"
import { buildCodevalancheStudioActivityPullRequestFixPrompt, codevalancheStudioIgnoredFilesNotice } from "../../app/studio/_components/codevalancheStudioActivityGitModel.ts"
import { pullRequestFormLeft } from "../../app/studio/_components/useCodevalancheStudioKeptGitText.ts"

const PANEL = "app/studio/_components/CodevalancheStudioGitPullRequestsPanel.tsx"
const ERRORS = "app/studio/_components/codevalancheStudioPullRequestError.ts"
const RAW = "fatal: failed /Users/Private/pr.txt token=sk-private-pr-secret\n at GitHub.request (provider.js:12:4)"
const summary = { number: 17, title: "Fix", state: "open", headRefName: "feature", baseRefName: "main",
  authorLogin: "fixture", draft: false, url: "https://example.invalid/pull/17", createdAtIso: "", updatedAtIso: "", labels: [] } as const
const detail = { ...summary, mergeability: "mergeable", reviewDecision: "none", body: "", baseSha: "a".repeat(40),
  headSha: "b".repeat(40), additions: 1, deletions: 1, changedFiles: 1, commitCount: 1, checks: rollup(["success"]) } as const
const receipt = {
  receiptVersion: 1, branch: { name: "feature" },
  authority: { scope: "workspace.edit", approved: true, workspaceId: "workspace", tenantId: "tenant", userId: "user",
    requestId: "request", reviewed: { statusToken: "review", stagedDigest: "staged" } },
  rollback: { status: "not_needed", localRestoration: "none", remoteDisposition: "none", errors: [] },
}
const watch = (overrides = {}) => ({ active: false, lastTickAt: null, lastPlan: null, pendingFix: null, conversationId: null, merged: null, lastError: null, ...overrides })
const textOf = (tree: any): string => typeof tree === "string" || typeof tree === "number" ? String(tree)
  : Array.isArray(tree) ? tree.map(textOf).join(" ") : tree?.props ? textOf([tree.props.message, tree.props.children]) : ""
// The shared screen states take `testId` and `message` (Astra 77).
const byId = (h: HookFixture, id: string) => find(h.tree, node => node.props["data-testid"] === id || node.props.testId === id)
const safe = (text: string, code?: string) => {
  assert.doesNotMatch(text, /Private|sk-private|fatal:|provider\.js|raw_unknown/u)
  assert.match(text, code ? new RegExp(code, "u") : /CV-PR-/u)
}

async function fixture(reply: (url: string, init?: RequestInit) => Response | Promise<Response> | null, options: { watch?: unknown; locale?: string; conversationId?: string } = {}) {
  const globals = globalThis as { window?: unknown; fetch: typeof fetch }
  const previousWindow = globals.window, previousFetch = globals.fetch
  const ticks: (() => Promise<void>)[] = [], posts: string[] = []
  globals.window = { setInterval: (fn: () => Promise<void>) => { ticks.push(fn); return ticks.length }, clearInterval() {}, setTimeout() {}, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} }
  globals.fetch = (async (url: string, init?: RequestInit) => {
    const override = await reply(String(url), init)
    if (override) return override
    if (String(url).includes("view=changes")) return Response.json({ ok: true, changes: {
      statusToken: "review", staged: [{ path: "file.ts" }], unstaged: [], untracked: [],
    } })
    if (String(url).includes("view=template")) return Response.json({ ok: true, template: null, body: "", canGenerate: false })
    if (String(url).includes("view=settings")) return Response.json({ settings: { effective: { watchAndFixPullRequests: true } } })
    if (String(url).includes("?state=open")) return Response.json({ ok: true, pullRequests: [summary] })
    if (String(url).endsWith("/pull-requests/17/watch")) {
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)).action)
      return Response.json({ ok: true, watch: options.watch ?? watch() })
    }
    if (String(url).endsWith("/pull-requests/17")) return Response.json({ ok: true, pullRequest: detail })
    throw new Error("Unexpected fixture request")
  }) as typeof fetch
  const ast = ts.createSourceFile(PANEL, readFileSync(PANEL, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declarations = ast.statements.flatMap(node => ts.isFunctionDeclaration(node) ? [node.name!.text]
    : ts.isVariableStatement(node) ? node.declarationList.declarations.flatMap(item => ts.isIdentifier(item.name) ? [item.name.text] : []) : [])
  const translator = createCodevalancheTranslator((options.locale ?? "en") as never)
  // 1.1.0 keys the panel's body by workspace (a remount per project); the fixture renders that body.
  const BODY = "CodevalancheStudioGitPullRequestsWorkspacePanel"
  // The form's typed text lives outside the panel; its own mounted suite is git-panel-kept-text.
  let typed: unknown
  const keptText = { get text() { return typed }, keep: (next: (current: unknown) => unknown) => { typed = next(typed) },
    sending: false, track: (request: Promise<unknown>) => request }
  // The error wording has its own file; it is read with the same words as the panel.
  const errorWords = (name: string) => (new HookFixture().load(ERRORS, [name, ...["PR_ERROR_KEYS", "describeCodevalancheStudioPrError"].filter(other => other !== name)],
    { codevalancheStudioIgnoredFilesNotice, studioT: translator.t.bind(translator) }) as unknown as { component: unknown }).component
  const h = new HookFixture().load(PANEL, [BODY, ...declarations.filter(name => name !== BODY)], {
    readGitReview, readGitReviewBranches, readEffectiveGitSettings, gitViews, gitReadMethod, readPrPage, readPrItem, readPrWatch, readPrReceipt, readPrTemplateReply, readPrSuggestionReply,
    PR_TITLE_UTF16, PR_BODY_UTF16,
    ...model, describeCodevalancheStudioPrError: errorWords("describeCodevalancheStudioPrError"), createCodevalancheStudioPrError: errorWords("createCodevalancheStudioPrError"),
    describeCodevalancheStudioPullRequestWatch, studioT: translator.t.bind(translator), useRouter: () => ({ push() {} }),
    PR_TITLE_UTF16, PR_BODY_UTF16,
    Input: "input", Button: "button", LoadingState: "LoadingState", EmptyState: "EmptyState", ErrorState: "ErrorState", Textarea: "textarea", Select: "select", SelectContent: "options", SelectItem: "option", SelectTrigger: "trigger", SelectValue: "value",
    buildCodevalancheStudioActivityPullRequestFixPrompt, buildStudioConversationHref: () => "/studio",
    CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT: "fix", CODEVALANCHE_STUDIO_WATCHER_FIX_PULL_REQUEST_EVENT: "watch-fix",
    formatCodevalancheStudioClockTime: () => "now",
    // SOL-24n 0010: project PR URLs carry the open agent conversation (none here).
    scopeCodevalancheAgentCopyUrl: (url: string) => url,
    // 27 Nov 2026: the panel asks its workspace routes through this one place (the real module, on the fetch above).
    requestCodevalancheWorkspace,
    useCodevalancheStudioKeptGitText: () => keptText, pullRequestFormLeft,
    // The new-PR form asks for the last commit subject; the fixture has no history, so the real reader leaves the title empty.
    prefillCodevalancheStudioPullRequestTitle,
    // 1.1.0: the draft toggle is the shared Checkbox, the list read goes through the PR read
    // client, and an open pull request shows its diff stats summary (not this suite's subject).
    Checkbox: "input",
    // 885e23572 moved the panel's notices onto the shared Banner (tone="danger" renders
    // role="alert", components/ui/banner.tsx) and the detail onto Card + StatusPill.
    Card: "Card", Banner: "Banner", StatusPill: "StatusPill",
    readCodevalancheStudioPullRequestListResponse: (workspaceId: string) => fetch(`/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}/pull-requests?state=open`, { method: "GET", cache: "no-store" }),
    CodevalancheStudioPullRequestDiffStatsSummary: () => null,
    // Merge and line-comment controls moved to their own file; their messages are not this suite's subject.
    CodevalancheStudioPullRequestLineComment: () => null, CodevalancheStudioPullRequestMergeAction: "CodevalancheStudioPullRequestMergeAction",
    CodevalancheStudioPullRequestReviewActions: () => null, CodevalancheStudioPullRequestCreatingStatus: () => null, CodevalancheStudioPullRequestFixRequestedStatus: () => null,
    // Pure helpers and ports the panel imports since 1.1.x, run for real.
    canMergeCodevalancheStudioPullRequest, deliverPullRequestFixToConversation, buildShortPullRequestFormDefaults, subscribeToCodevalancheWake,
    // The route door goes through the fixture's fetch, like the list read above.
    requestCodevalancheRoute: (path: string, init?: RequestInit) => fetch(path, init),
    CODEVALANCHE_PR_DIFF_STATS_CLIENT_READ_BUDGET_MS: 35_000,
  })
  h.render({ workspaceId: "workspace", conversationId: options.conversationId ?? "thread" }); await settle(); h.render()
  return { h, posts, ticks, async settle() { await settle(); h.render() },
    async open() {
      const row = byId(h, "git-pull-request-17")
      find(row, node => node.type === "button").props.onClick()
      await settle(); h.render(); await settle(); h.render()
    },
    cleanup() { h.unmount(); globals.fetch = previousFetch; globals.window = previousWindow },
  }
}

for (const conversationId of ["", "thread"]) {
  test("Fix stays available when the target is " + (conversationId ? "already waiting" : "missing"), async () => {
    const f = await fixture(url => url.endsWith("/pull-requests/17")
      ? Response.json({ ok: true, pullRequest: { ...detail, mergeability: "conflicting" } }) : null, { conversationId })
    try {
      await f.open()
      if (conversationId) enqueuePendingPullRequestFix({
        workspaceId: "workspace", conversationId, pullRequestNumber: 16, prompt: "original", preserveDraft: true,
      })
      byId(f.h, "git-pull-request-ask-agent").props.onClick()
      await f.settle()
      assert.ok(textOf(byId(f.h, "git-pull-request-watch-error")).trim())
      assert.ok(byId(f.h, "git-pull-request-ask-agent"))
      if (conversationId) assert.equal(peekPendingPullRequestFix("workspace", conversationId)?.prompt, "original")
    } finally { clearPendingPullRequestFixes(); f.cleanup() }
  })
}

for (const stage of ["review", "save", "receipt"] as const) {
  for (const refresh of ["a new head", "a new proposal", "unchanged details"]) {
    test("watch proposal awaiting " + stage + " across " + refresh, async () => {
      const changed = refresh !== "unchanged details"
      const gate = Promise.withResolvers<boolean>()
      const calls: string[] = [], pasted: string[] = []
      let head = "a"
      const status = (key: string, acknowledged = false) => watch({
        active: true, conversationId: "thread",
        pendingFix: { fixKey: key, prompt: "Fix " + key, acknowledgedAt: acknowledged ? "2026-01-01T00:00:00Z" : null },
      })
      const f = await fixture(async (url, init) => {
        if (url.endsWith("/pull-requests/17")) return Response.json({ ok: true, pullRequest: {
          ...detail, headSha: (refresh === "a new head" ? head : "a").repeat(40),
        } })
        if (!url.endsWith("/pull-requests/17/watch")) return null
        if (init?.method !== "POST") return Response.json({ ok: true, watch: status(head) })
        const { action, fixKey } = JSON.parse(String(init.body))
        calls.push(action + ":" + fixKey)
        const receipt = action === "acknowledge_fix"
        if (stage === (receipt ? "receipt" : "review")) await gate.promise
        return Response.json({ ok: true, watch: status(fixKey, receipt) })
      })
      try {
        await f.open()
        window.dispatchEvent = event => {
          const paste = (event as CustomEvent).detail
          pasted.push(paste.prompt)
          Object.assign(paste, { outcome: "accepted", saved: stage === "save" ? gate.promise : Promise.resolve(true) })
          return true
        }
        const take = () => byId(f.h, "git-pull-request-watch-open-conversation").props.onClick()
        take()
        await f.settle()
        assert.deepEqual(calls, stage === "receipt" ? ["review_fix:a", "acknowledge_fix:a"] : ["review_fix:a"])
        if (changed) head = "b"
        await find(f.h.tree, node => typeof node.props.onRefreshDetail === "function").props.onRefreshDetail()
        await f.settle()
        await f.settle()
        gate.resolve(true)
        await f.settle()
        assert.deepEqual(pasted, changed && stage === "review" ? [] : ["Fix a"])
        assert.deepEqual(calls, changed && stage !== "receipt" ? ["review_fix:a"] : ["review_fix:a", "acknowledge_fix:a"])
        if (changed) {
          take()
          await f.settle()
          assert.deepEqual(calls.slice(-2), ["review_fix:b", "acknowledge_fix:b"])
        }
      } finally { gate.resolve(true); f.cleanup() }
    })
  }
}

for (const state of ["accepted", "failed", "stopped"] as const) {
  test("the Fix panel follows the submitted revision and receipt: " + state, async () => {
    let headSha = "b".repeat(40)
    const f = await fixture(url => url.endsWith("/pull-requests/17")
      ? Response.json({ ok: true, pullRequest: { ...detail, headSha, mergeability: "conflicting" } }) : null)
    try {
      await f.open()
      const receipt = Promise.withResolvers<string>()
      window.dispatchEvent = event => {
        Object.assign((event as CustomEvent).detail, { outcome: "accepted", submission: receipt.promise })
        return true
      }
      const button = () => byId(f.h, "git-pull-request-ask-agent")
      button().props.onClick()
      await f.settle()
      assert.equal(button().props.disabled, true)
      receipt.resolve(state)
      await f.settle()
      if (state === "accepted") {
        assert.ok(!nodes(f.h.tree).some(node => node.props["data-testid"] === "git-pull-request-ask-agent"))
        headSha = "c".repeat(40)
        await find(f.h.tree, node => typeof node.props.onRefreshDetail === "function").props.onRefreshDetail()
        await f.settle()
      }
      assert.equal(button().props.disabled, false)
      const banners = nodes(byId(f.h, "git-pull-request-detail")).filter(node => node.type === "Banner" && node.props.tone === "danger")
      assert.equal(banners.length, state === "failed" ? 1 : 0)
    } finally { clearPendingPullRequestFixes(); f.cleanup() }
  })
}

for (const timing of ["before", "after"]) {
  test("a new review comment " + timing + " submission confirmation needs its own Fix", async () => {
    let reviewComments: unknown[] = []
    const f = await fixture(url => url.endsWith("/pull-requests/17")
      ? Response.json({ ok: true, pullRequest: { ...detail, reviewComments, mergeability: "conflicting" } }) : null)
    try {
      await f.open()
      const receipt = Promise.withResolvers<string>()
      window.dispatchEvent = event => {
        Object.assign((event as CustomEvent).detail, { outcome: "accepted", submission: receipt.promise })
        return true
      }
      const refresh = async () => {
        await find(f.h.tree, node => typeof node.props.onRefreshDetail === "function").props.onRefreshDetail()
        await f.settle()
      }
      byId(f.h, "git-pull-request-ask-agent").props.onClick()
      await f.settle()
      await refresh()
      assert.equal(byId(f.h, "git-pull-request-ask-agent").props.disabled, true)
      if (timing === "after") { receipt.resolve("accepted"); await f.settle() }
      reviewComments = [{ id: 8, authorLogin: "fixture", body: "Also handle the empty state", path: null, line: null, createdAt: "2026-01-02T00:00:00Z" }]
      await refresh()
      if (timing === "before") { receipt.resolve("accepted"); await f.settle() }
      assert.equal(byId(f.h, "git-pull-request-ask-agent").props.disabled, false)
    } finally { clearPendingPullRequestFixes(); f.cleanup() }
  })
}

function rollup(states: CodevalanchePullRequestCheck["state"][]) {
  return summarizeCodevalanchePullRequestChecks(states.map((state, index) => ({
    name: `check-${index}`, state, bucket: codevalanchePullRequestCheckBucket(state),
    detailsUrl: null, startedAtIso: null, completedAtIso: null, workflowName: null,
  })))
}

test("the rollup counts only success and keeps incomplete, failed and skipped results distinct", () => {
  for (const state of ["neutral", "skipped", "stale"] as const) {
    const checks = rollup([state])
    assert.equal(checks.rollup, "none")
    assert.equal(checks.passing, 0)
    assert.equal(checks.checks[0].state, state)
    const mixed = rollup([state, "success"])
    assert.equal(mixed.rollup, "passing")
    assert.equal(mixed.passing, 1)
  }
  assert.equal(rollup(["success", "expected"]).rollup, "pending")
  assert.equal(rollup(["success", "not_reported" as CodevalanchePullRequestCheck["state"]]).rollup, "pending")
  assert.equal(rollup(["cancelled", "queued", "success"]).rollup, "failing")
})

test("the rollup pill stays neutral until a check passes, even with an older green summary", async () => {
  const cases = [
    [rollup([]), "neutral", "No checks"],
    [rollup(["skipped", "stale"]), "neutral", "Skipped 1 · Stale 1"],
    [rollup(["neutral"]), "neutral", "Neutral 1"],
    [{ ...rollup(["skipped", "neutral"]), rollup: "passing", passing: 1 }, "neutral", "Skipped 1 · Neutral 1", true],
    [{ ...rollup(["success", "failure"]), rollup: "passing", failing: 0 }, "danger", "1 failing / 2", true],
    [{ ...rollup(["success", "queued"]), rollup: "passing", pending: 0 }, "warning", "1 pending / 2", true],
    [{ ...rollup(["success"]), total: 2 }, "warning", "1 pending / 2", true],
    [rollup(["skipped", "in_progress"]), "warning", "1 pending / 2"],
    [rollup(["success", "cancelled"]), "danger", "1 failing / 2"],
    [rollup(["success", "neutral", "skipped"]), "success", "1 passing / 3"],
  ] as const
  for (const [checks, tone, label, contradictory] of cases) {
    const f = await fixture(url => url.endsWith("/pull-requests/17") ? Response.json({ ok: true, pullRequest: { ...detail, checks } }) : null)
    try {
      await f.open()
      const state = { warning: "pending", neutral: "neutral", success: "passing", danger: "failing" }[tone]
      // The display model still handles old summaries. A contradictory wire reply
      // now fails before rendering and must never unlock merge controls.
      assert.deepEqual(model.describeCodevalancheStudioPullRequestChecks({ ...detail, checks }), { label, tone: state })
      if (contradictory) {
        safe(textOf(byId(f.h, "git-pull-request-detail-error")), "CV-PR-002")
        assert.equal(nodes(f.h.tree).some(node => node.props["data-testid"] === "git-pull-request-checks"
          || node.type === "CodevalancheStudioPullRequestMergeAction"), false)
        continue
      }
      assert.ok(nodes(f.h.tree).some(node => node.type === "CodevalancheStudioPullRequestMergeAction"))
      const pill = byId(f.h, "git-pull-request-checks")
      assert.equal(pill.props.tone, tone, label)
      assert.equal(pill.props["data-tone"], state, label)
      assert.equal(textOf(pill).trim(), label)
    } finally { f.cleanup() }
  }
})

test("list refusal never renders the provider's arbitrary error or detail", async () => {
  const f = await fixture(url => url.includes("?state=open") ? Response.json({ ok: false, code: "raw_unknown", error: RAW, detail: RAW }, { status: 502 }) : null)
  try { safe(textOf(byId(f.h, "git-pull-requests-refusal")), "CV-PR-001") } finally { f.cleanup() }
})

test("detail request refusal and transport failure use the detail recovery message", async () => {
  for (const disconnected of [false, true]) {
    const f = await fixture(url => {
      if (!url.endsWith("/pull-requests/17")) return null
      if (disconnected) throw new TypeError(RAW)
      return Response.json({ ok: false, code: "raw_unknown", error: RAW }, { status: 500 })
    })
    try { await f.open(); safe(textOf(byId(f.h, "git-pull-request-detail-error")), "CV-PR-002") } finally { f.cleanup() }
  }
})

for (const failure of ["contradiction", "network"] as const) {
  test("a failed refresh withdraws obsolete checks and merge until a successful read: " + failure, async () => {
    let count = 0
    const f = await fixture(url => {
      if (!url.endsWith("/pull-requests/17") || ++count !== 2) return null
      if (failure === "network") throw new Error(RAW)
      return Response.json({ ok: true, pullRequest: { ...detail, checks: { ...detail.checks, total: 2 } } })
    })
    try {
      await f.open()
      find(f.h.tree, node => node.type === "CodevalancheStudioPullRequestMergeAction").props.onRefused()
      await f.settle(); await f.settle()
      assert.equal(count, 2)
      safe(textOf(byId(f.h, "git-pull-request-detail-error")), "CV-PR-002")
      assert.equal(nodes(f.h.tree).some(node => node.props["data-testid"] === "git-pull-request-checks"
        || node.type === "CodevalancheStudioPullRequestMergeAction"), false)
      await f.open()
      assert.equal(count, 3)
      assert.equal(byId(f.h, "git-pull-request-checks").props.tone, "success")
      assert.ok(nodes(f.h.tree).some(node => node.type === "CodevalancheStudioPullRequestMergeAction"))
      assert.equal(nodes(f.h.tree).some(node => node.props["data-testid"] === "git-pull-request-detail-error"), false)
    } finally { f.cleanup() }
  })
}

test("a late failed refresh cannot clear a newer selection", async () => {
  let count = 0
  let release!: (response: Response) => void
  const late = new Promise<Response>(resolve => { release = resolve })
  const f = await fixture(url => url.endsWith("/pull-requests/17") && ++count === 2 ? late : null)
  try {
    await f.open()
    find(f.h.tree, node => node.type === "CodevalancheStudioPullRequestMergeAction").props.onRefused()
    await f.settle()
    assert.equal(count, 2)
    await f.open()
    release(Response.json({ ok: false }, { status: 500 }))
    await f.settle(); await f.settle()
    assert.equal(count, 3)
    assert.equal(byId(f.h, "git-pull-request-checks").props.tone, "success")
    assert.equal(nodes(f.h.tree).some(node => node.props["data-testid"] === "git-pull-request-detail-error"), false)
  } finally { f.cleanup() }
})

async function reviewAndSubmit(f: Awaited<ReturnType<typeof fixture>>) {
  byId(f.h, "git-pull-request-create-open").props.onClick(); f.h.render(); await f.settle()
  byId(f.h, "git-pull-request-publish-staged").props.onChange({ target: { checked: true } }); f.h.render()
  const inputs = nodes(byId(f.h, "git-pull-request-lifecycle")).filter(node => node.type === "input")
  inputs[0].props.onChange({ target: { value: "feature" } })
  inputs[1].props.onChange({ target: { value: "Commit" } })
  f.h.render()
  byId(f.h, "git-pull-request-review-staged").props.onClick(); await f.settle()
  byId(f.h, "git-pull-request-create").props.onSubmit({ preventDefault() {} }); await f.settle()
}

test("a pull request stopped by ignored files names them and says what to do", async () => {
  const f = await fixture((url, init) => init?.method === "POST" && url.endsWith("/pull-requests")
    ? Response.json({ ok: false, code: "ignored_files_in_the_way", error: RAW, files: ["local.env"] }, { status: 409 }) : null)
  try {
    byId(f.h, "git-pull-request-create-open").props.onClick(); f.h.render(); await f.settle()
    byId(f.h, "git-pull-request-create").props.onSubmit({ preventDefault() {} }); await f.settle()
    assert.equal(textOf(byId(f.h, "git-pull-request-create-error")).trim(), codevalancheStudioIgnoredFilesNotice(["local.env"]))
    assert.match(textOf(byId(f.h, "git-pull-request-create-error")), /local\.env/u)
  } finally { f.cleanup() }
})

test("create refusal keeps the publication receipt but hides raw warnings and rollback errors", async () => {
  const f = await fixture((url, init) => init?.method === "POST" && url.endsWith("/pull-requests")
    ? Response.json({ ok: false, code: "raw_unknown", error: RAW, receipt: { ...receipt, warnings: [RAW], rollback: { ...receipt.rollback, status: "partial", errors: [RAW] } } }, { status: 502 }) : null)
  try {
    await reviewAndSubmit(f)
    safe(textOf(byId(f.h, "git-pull-request-create-error")), "CV-PR-003")
    safe(textOf(byId(f.h, "git-pull-request-lifecycle-receipt")))
    assert.ok(textOf(byId(f.h, "git-pull-request-lifecycle-receipt")).includes("CV-PR-011"))
  } finally { f.cleanup() }
})

test("staged-review refusal uses safe copy without changing the required review", async () => {
  const f = await fixture(url => url.includes("view=changes") ? Response.json({ ok: false, code: "raw_unknown", error: RAW }, { status: 500 }) : null)
  try {
    byId(f.h, "git-pull-request-create-open").props.onClick(); f.h.render(); await f.settle()
    byId(f.h, "git-pull-request-publish-staged").props.onChange({ target: { checked: true } }); f.h.render()
    byId(f.h, "git-pull-request-review-staged").props.onClick(); await f.settle()
    const alert = nodes(byId(f.h, "git-pull-request-reviewed-staged")).find(node => node.props.role === "alert" || (node.type === "Banner" && node.props.tone === "danger"))
    safe(textOf(alert), "CV-PR-004")
    // 885e23572: an unavailable submit is withdrawn instead of rendered disabled.
    assert.equal(nodes(byId(f.h, "git-pull-request-create")).some(node => node.props.type === "submit"), false)
  } finally { f.cleanup() }
})

test("an unsaved Stop states restart risk and the next click still retries Stop", async () => {
  const actions: string[] = []
  const f = await fixture((url, init) => {
    if (!url.endsWith("/watch") || init?.method !== "POST") return null
    actions.push(JSON.parse(String(init.body)).action)
    return actions.length === 1 ? Response.json({ ok: false, code: "watch_stop_not_saved", error: RAW }, { status: 500 }) : Response.json({ ok: true, watch: watch() })
  }, { watch: watch({ active: true }) })
  try {
    await f.open(); byId(f.h, "git-pull-request-watch-toggle").props.onClick(); await f.settle()
    const message = textOf(byId(f.h, "git-pull-request-watch-error")); safe(message, "CV-PR-007")
    assert.match(message, /restart/u); assert.match(message, /Stop/u)
    byId(f.h, "git-pull-request-watch-toggle").props.onClick(); await f.settle()
    assert.deepEqual(actions, ["stop", "stop"])
  } finally { f.cleanup() }
})

test("a failed watch read blocks the old proposal and never exposes raw provider text", async () => {
  const f = await fixture(() => null, { watch: watch({ active: true, pendingFix: { fixKey: "fix", prompt: "fix", acknowledgedAt: null }, lastError: RAW, lastPlan: { action: "wait", reason: RAW } }) })
  try {
    await f.open()
    safe(textOf(byId(f.h, "git-pull-request-watch")))
    assert.equal(nodes(byId(f.h, "git-pull-request-watch")).some(n => n.props?.["data-testid"] === "git-pull-request-watch-open-conversation"), false)
  } finally { f.cleanup() }
})

test("a refused watch proposal never exposes raw provider text", async () => {
  const f = await fixture((url, init) => {
    if (url.endsWith("/watch") && init?.method === "POST") return Response.json({ ok: false, code: "raw_unknown", error: RAW }, { status: 500 })
    return null
  }, { watch: watch({ active: true, pendingFix: { fixKey: "fix", prompt: "fix", acknowledgedAt: null }, lastError: null, lastPlan: { action: "wait", reason: RAW } }) })
  try {
    await f.open()
    safe(textOf(byId(f.h, "git-pull-request-watch")))
    byId(f.h, "git-pull-request-watch-open-conversation").props.onClick(); await f.settle(); await f.settle()
    safe(textOf(byId(f.h, "git-pull-request-watch-error")), "CV-PR-005")
  } finally { f.cleanup() }
})

for (const [code, support] of [["provider_unauthenticated", "101"], ["provider_unavailable", "008"], ["repository_not_on_forge", "102"], ["git_not_installed", "103"], ["repository_not_initialized", "104"], ["inside_another_repository", "107"], ["watch_disabled", "105"], ["watch_not_found", "009"], ["status_stale", "014"]]) {
  test(`known ${code} is chosen from the structured code, never arbitrary provider text`, async () => {
    const f = await fixture(url => url.includes("?state=open") ? Response.json({ ok: false, code, error: RAW }, { status: 409 }) : null)
    try { safe(textOf(byId(f.h, "git-pull-requests-refusal")), `CV-PR-${support}`) } finally { f.cleanup() }
  })
}

test("a description that could not be written says which step is missing, in the person's language", () => {
  const t = createCodevalancheTranslator("en").t
  const words = new HookFixture().load(ERRORS, ["describeCodevalancheStudioPrError", "PR_ERROR_KEYS"],
    { codevalancheStudioIgnoredFilesNotice, studioT: t }).component as unknown as (operation: string, payload: unknown, status: number) => string
  const say = (code: string) => words("generate", { ok: false, code, error: RAW }, 409)
  assert.equal(say("head_unready"), t("studio.git.pr.checkoutBranch"))
  for (const code of ["model_not_configured", "model_empty_answer", "no_commits_ahead"]) assert.equal(say(code), t("studio.git.prTemplate.generationFailed"), code)
})

test("transport failures keep the specific create, review and watch operation without inventing a GitHub installation failure", async () => {
  for (const operation of ["create", "review", "watch"] as const) {
    const f = await fixture((url, init) => {
      const matches = operation === "create" ? init?.method === "POST" && url.endsWith("/pull-requests")
        : operation === "review" ? url.includes("view=changes") : url.endsWith("/watch") && init?.method === "POST"
      if (matches) throw new TypeError(RAW)
      return null
    })
    try {
      if (operation === "watch") {
        await f.open(); byId(f.h, "git-pull-request-watch-toggle").props.onClick()
      } else {
        byId(f.h, "git-pull-request-create-open").props.onClick(); f.h.render(); await f.settle()
        if (operation === "review") {
          byId(f.h, "git-pull-request-publish-staged").props.onChange({ target: { checked: true } }); f.h.render()
          byId(f.h, "git-pull-request-review-staged").props.onClick()
        } else byId(f.h, "git-pull-request-create").props.onSubmit({ preventDefault() {} })
      }
      await f.settle()
      const area = operation === "review" ? byId(f.h, "git-pull-request-reviewed-staged") : byId(f.h, `git-pull-request-${operation === "create" ? "create" : "watch"}-error`)
      const message = textOf(area)
      safe(message, `CV-PR-${operation === "create" ? "003" : operation === "review" ? "004" : "005"}`)
      assert.doesNotMatch(message, /isn't installed|CLI installation/u)
    } finally { f.cleanup() }
  }
})

test("known cleanup warnings keep their cause without the disposal error text", async () => {
  const f = await fixture((url, init) => init?.method === "POST" && url.endsWith("/pull-requests")
    ? Response.json({ ok: true, pullRequest: { url: "https://example.invalid/pr/17" }, receipt: { ...receipt,
      commit: { sha: detail.headSha }, push: { oid: detail.headSha, confirmation: "confirmed" },
      pullRequest: { url: "https://example.invalid/pr/17" }, warnings: [`github_credential_disposal_failed:${RAW}`] } }, { status: 201 }) : null)
  try {
    await reviewAndSubmit(f)
    safe(textOf(byId(f.h, "git-pull-request-lifecycle-receipt")), "CV-PR-013")
    assert.ok(byId(f.h, "git-pull-request-created"))
  } finally { f.cleanup() }
})

test("all new PR remedies are present in every real language bundle", () => {
  const english = createCodevalancheTranslator("en")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const translator = createCodevalancheTranslator(locale)
    for (const suffix of ["list", "detail", "create", "review", "watch", "conversation", "stopNotSaved", "providerUnavailable", "missing", "warning", "restorePartial", "waiting", "cleanup", "reviewChanged"]) {
      const key = `studio.git.prError.${suffix}`
      const value = translator.t(key as never)
      assert.notEqual(value, key, `${locale}: missing ${key}`)
      assert.match(value, /CV-PR-/u)
      if (locale !== "en") assert.notEqual(value, english.t(key as never), `${locale}: English fallback ${key}`)
      assert.doesNotMatch(value, /\{\w+\}/u)
    }
  }
})

test("PR editor, watch and preference text cover each language without falling back to English", () => {
  const keys = ["studio.git.prTemplate.unreadable", "studio.git.prTemplate.generate", "studio.git.prTemplate.generationFailed",
    "studio.git.prTemplate.localCommit", "studio.git.prTemplate.closed", "studio.git.prTemplate.restored", "settings.git.watchAndFixDescriptionKept", "settings.git.watchInstructionsDescription",
    "studio.git.watchFixPending", "studio.git.watchFixWaitingConversation", "studio.git.openFixConversation",
    "studio.git.watchFixBlockedByDraft", "studio.git.watchConversationOpenFailed", "studio.git.watchReason.fix_already_requested"]
  const english = createCodevalancheTranslator("en")
  assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.length >= 18)
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const translator = createCodevalancheTranslator(locale)
    for (const key of keys) {
      const phrase = translator.t(key as never)
      assert.notEqual(phrase, key)
      assert.ok(phrase.trim())
      if (locale !== "en") assert.notEqual(phrase, english.t(key as never), locale + " " + key)
    }
  }
})
