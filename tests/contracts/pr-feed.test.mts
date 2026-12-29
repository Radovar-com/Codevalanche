import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import assert from "node:assert/strict"
import { reviewWire } from "../../lib/generated/contracts/workspace-routes/review-replies.ts"
import test from "node:test"
import { gitOutput, renderGitReads } from "../../scripts/contracts/generate-git-reads.mjs"
import { readPrPage, readPrItem, readPrWatch, readPrReceipt, gitPrListLimit } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const panel = read("app/studio/_components/CodevalancheStudioGitPullRequestsPanel.tsx")
function consumer(scope: string, start: string, end: string, ports: Record<string, unknown>) {
  const offset = panel.indexOf(scope)
  const from = panel.indexOf(start, offset)
  const to = panel.indexOf(end, from)
  assert.ok(offset >= 0 && from > offset && to > from)
  const body = stripTypeScriptTypes("async function execute(){\n" + panel.slice(from, to) + "\n}")
  return Function(...Object.keys(ports), body + "\nreturn execute()")(...Object.values(ports))
}
const row = { number: 17, title: "Fix", draft: false, state: "open", url: "https://example.test/17", headRefName: "topic", baseRefName: "main" }
const sha = "a".repeat(40)
const json = (value: unknown, status = 200) => Response.json(value, { status })

test("PR panel retains valid neighbours and signals incomplete reads", async () => {
  const pages: { pullRequests: unknown[] }[] = []
  const errors: unknown[] = []
  const list = (res: Response, seq = 1) => consumer("await readCodevalancheStudioPullRequestListResponse(workspaceId)", "const body =", "\n    } catch {", {
    res, seq, requestSeq: { current: 1 }, setResponse: pages.push.bind(pages), setReadError: errors.push.bind(errors), readPrPage,
  })
  await list(json({ ok: true, count: 4, pullRequests: [row, null, row, { ...row, number: 19, draft: 1 }] }))
  assert.equal(pages[0].pullRequests.length, 1)
  assert.equal(errors.length, 1)
  await list(json({ ok: true, pullRequests: [] }, 502))
  await list(json({ ok: true, pullRequests: [] }), 0)
  assert.equal(pages.length, 1)
  assert.equal(errors.length, 2)
  await list(json({ ok: true, pullRequests: [] }))
  assert.deepEqual(pages[1].pullRequests, [])
})

test("PR watch reads and writes reject the wrong workspace or request", async () => {
  const watch = { workspaceId: "w", number: 17, active: true, lastTickAt: null, pendingFix: null, merged: null, lastPlan: null, lastError: null }
  for (const action of ["readWatch", "postWatch"]) {
    const run = (res: Response) => consumer("const " + action + " = useCallback(", "const payload =", "\n  }, [workspaceId])", {
      res, workspaceId: "w", number: 17, readPrWatch, createCodevalancheStudioPrError: () => Error("watch"),
    })
    assert.deepEqual(await run(json({ ok: true, watch })), watch)
    assert.equal(await run(json({ ok: true, watch: null })), null)
    for (const change of [{ workspaceId: "other" }, { number: 18 }, { active: "false" }, { pendingFix: {} }]) {
      await assert.rejects(run(json({ ok: true, watch: { ...watch, ...change } })), /watch/u)
    }
    await assert.rejects(run(json({ ok: true })), /watch/u)
  }
  const stopped = await readPrWatch(json({ ok: false, code: "watch_stop_not_saved", watch }, 500), "w", 17)
  assert.equal(stopped.code, "watch_stop_not_saved")
})

test("PR publication matches the reviewed change and keeps failed rollback evidence", async () => {
  const lifecycle = { branchName: "topic", statusToken: "token" }
  const pullRequest = { url: row.url }
  const authority = { approved: true, scope: "workspace.edit", workspaceId: "w", tenantId: "t", userId: "u", requestId: "r", reviewed: { statusToken: "token", stagedDigest: "digest" } }
  const rollback = { status: "not_needed", localRestoration: "not_needed", remoteDisposition: "not_published", errors: [] }
  const receipt = { authority, branch: { name: "topic" }, receiptVersion: 1, warnings: [], commit: { sha }, push: { oid: sha, confirmation: "command" }, pullRequest, rollback }
  const received: unknown[] = []
  const create = (response: Response) => consumer("const createPullRequest = useCallback(", "const payload =", "formRead.current?.abort()", {
    response, workspaceId: "w", lifecycle, readPrReceipt, setLifecycleReceipt: received.push.bind(received), createCodevalancheStudioPrError: () => Error("create"),
  })
  await create(json({ ok: true, pullRequest, receipt }))
  assert.deepEqual(received, [receipt])
  for (const change of [{ authority: { ...authority, workspaceId: "other" } }, { authority: { ...authority, approved: false } },
    { authority: { ...authority, reviewed: { statusToken: "stale", stagedDigest: "digest" } } }, { branch: { name: "elsewhere" } },
    { push: { oid: "b".repeat(40), confirmation: "command" } }, { pullRequest: { url: "https://example.test/18" } }, { rollback: { ...rollback, status: "partial" } }]) {
    await assert.rejects(create(json({ ok: true, pullRequest, receipt: { ...receipt, ...change } })), /create/u)
  }
  await assert.rejects(create(json({ ok: true, pullRequest })), /create/u)
  assert.equal(received.length, 1)
  const failed = { ...receipt, pullRequest: null, rollback: { ...rollback, status: "partial", errors: ["failed"] } }
  await assert.rejects(create(json({ ok: false, receipt: failed }, 500)), /create/u)
  assert.deepEqual(received[1], failed)
  assert.equal((await readPrReceipt(json({ ok: true, pullRequest }), "w")).ok, true)
})

test("PR publication is recognised when the engine added the saved branch prefix", async () => {
  const pullRequest = { url: row.url }
  const answer = (name: string) => json({ ok: true, pullRequest, receipt: { receiptVersion: 1, warnings: [],
    authority: { approved: true, scope: "workspace.edit", workspaceId: "w", tenantId: "t", userId: "u", requestId: "r", reviewed: { statusToken: "token", stagedDigest: "digest" } },
    branch: { name }, commit: { sha }, push: { oid: sha, confirmation: "command" }, pullRequest,
    rollback: { status: "not_needed", localRestoration: "not_needed", remoteDisposition: "not_published", errors: [] } } })
  const read = async (name: string, branchName: string, branchMode: "create" | "attach") =>
    (await readPrReceipt(answer(name), "w", { statusToken: "token", branchName, branchMode })).ok
  assert.equal(await read("team/topic", "topic", "create"), true)
  assert.equal(await read("team/topic", "/topic", "create"), true)
  assert.equal(await read("team/topic", "team/topic", "create"), true)
  assert.equal(await read("team/topic", "topic", "attach"), false, "an existing branch keeps its exact name")
  assert.equal(await read("team/hot-topic", "topic", "create"), false)
})

test("PR detail verifies the native check summary without losing readable comments", async () => {
  const checks = { total: 0, passing: 0, failing: 0, pending: 0, skipped: 0, rollup: "none", checks: [] }
  const note = { path: null, line: null, body: "good" }
  const detail = { ...row, body: "", baseSha: "b".repeat(64), headSha: sha, mergeability: "mergeable", reviewDecision: "none", checks,
    additions: 1, deletions: 1, commitCount: 2, changedFiles: 1, reviewComments: [null, note] }
  const run = (changes: object) => readPrItem(json({ ok: true, pullRequest: { ...detail, ...changes } }), 17)
  const item = await run({})
  assert.ok(item.ok)
  assert.deepEqual(item.pullRequest.reviewComments, [note])
  assert.equal(item.pullRequest.reviewCommentsIncomplete, true)
  const check = { state: "success", name: "CI", bucket: "passing", detailsUrl: null, startedAtIso: null, completedAtIso: null, workflowName: null }
  const passing = { ...checks, checks: [check], total: 1, passing: 1, rollup: "passing" }
  assert.ok((await run({ checks: passing })).ok)
  for (const change of [{ number: 18 }, { headSha: "bad" }, { checks: { ...passing, rollup: "none" } },
    { checks: { ...passing, total: 2 } }, { checks: { ...passing, checks: [{ ...check, state: "failure" }] } }]) {
    assert.equal((await run(change)).ok, false)
  }
})

test("PR feed refuses invalid envelopes and contradictory counts", async () => {
  for (const payload of [null, {}, { ok: true, count: 1, pullRequests: [] }, { ok: true, code: "failed", pullRequests: [row] },
    { ok: true, pullRequests: [{ ...row, url: "file:///x" }] }]) assert.equal((await readPrPage(json(payload))).ok, false)
  assert.equal((await readPrPage(new Response("{"))).ok, false)
  const partial = await readPrPage(json({ ok: true, count: 2, pullRequests: [row] }))
  assert.ok(partial.ok && partial.incomplete)
  const valid = await readPrPage(json({ ok: true, count: 1, pullRequests: [row] }))
  assert.ok(valid.ok && !valid.incomplete)
})

test("PR refusals keep the ignored paths and retain the refusal code even if paths are damaged", async () => {
  const refusal = { ok: false, code: "ignored_files_in_the_way", error: "blocked" }
  const paths = ["images/sample.png", "out.txt"]
  for (const files of [paths, ["ok", null], ["", "bad"], 42]) {
    const reply = await readPrReceipt(json({ ...refusal, files }, 409), "w")
    assert.equal(reply.ok, false)
    if (!reply.ok) {
      assert.equal(reply.code, refusal.code)
      assert.deepEqual(reply.files, files === paths ? paths : undefined)
    }
  }
})

test("PR native field changes fail generation and enum or bound changes alter output", () => {
  const before = read(gitOutput)
  assert.equal(renderGitReads(read), before)
  assert.equal(gitPrListLimit, 100)
  const change = (key: string, replacement: string) => renderGitReads((file: string) => read(file).replaceAll(key, replacement))
  // The writer mutation tests now change these members at serialization time.
  for (const [schema, original, key] of [
    [reviewWire.Page, { ok: true, count: 1, state: "open", pullRequests: [row] }, "pullRequests"],
    [reviewWire.Item, { ok: true, pullRequest: row }, "pullRequest"],
    [reviewWire.Watched, { ok: true, watch: null }, "watch"],
    [reviewWire.NotSaved, { ok: false, code: "watch_stop_not_saved", error: "failed", watch: null }, "code"],
    [reviewWire.Blocked, { ok: false, code: "blocked", error: "failed", receipt: {}, files: ["a"] }, "files"],
    [reviewWire.Failed, { ok: false, code: "blocked", error: "failed", receipt: {} }, "receipt"],
  ] as const) {
    assert.ok(schema.safeParse(original).success)
    assert.equal(schema.safeParse({ ...original, [key]: undefined }).success, false, key)
  }
  for (const token of ['"draft":draft', '"headRefName":head', 'out["baseSha"]', 'out["commitCount"]',
    'out["checks"]', 'if pending > 0', '"rollup":rollup', '"completedAtIso":if context',
    'detail["reviewCommentsIncomplete"]', '"workspaceId":target["workspaceId"]', '"acknowledgedAt":null', 'status["merged"]',
    '"receiptVersion":1', '"approved":true', '"statusToken":initial["statusToken"]',
    '"confirmation":"command"', '"localRestoration":"not_needed"', 'receipt["pullRequest"] =']) {
    assert.throws(() => change(token, "missing"), /Git read contract/u, token)
  }
  for (const [key, replacement] of [['("OPEN", "open")', '("OPEN", "opened")'], ['"queued" | "in_progress"', '"failure" | "in_progress"'],
    ["if n > 100", "if n > 70"], ["digits(s, 10)", "digits(s, 8)"],
    ["pub body: String,", "pub text: String,"]]) {
    assert.notEqual(change(key, replacement), before, key)
  }
})
