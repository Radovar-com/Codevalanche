import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { classifyCodevalancheComposerSteerDelivery as classify,
  isCodevalancheComposerSessionCommand as session } from "../../lib/ai/codevalancheComposerFollowUpContract.ts"
import * as wire from "../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const runtime = "desktop/native/rust/codevalanche-agent-runtime/src/"
const rust = file => stripRustComments(read(file))

test("only definite actor refusals are safe to queue again", () => {
  const steer = rust("desktop/native/rust/codevalanche-agent-control/src/steer.rs")
  assert.match(steer, /fn definite_refusal\(error: &str\) -> bool \{\s*STEER_DEFINITE_REFUSALS\.contains\(&error\)\s*\}/u)
  // The native export checks the writer's actual 409 and 503 error strings.
  // Check its public error field and the policy's prefixed validation errors here.
  const { response, policy } = JSON.parse(read("contracts/agent-replies/runs.steer.json"))
  assert.deepEqual([response.properties.error, ...policy.errors.slice(0, 2)],
    [{ type: "string" }, "steer_message_required", "steer_message_identity_required"])
  for (const code of wire.STEER_DEFINITE_REFUSALS) {
    const error = "steer_" + code
    for (const status of [400, 409, 503]) {
      assert.equal(classify({ responseOk: false, error, status }), status === 503 ? "indeterminate" : "refused", error)
    }
  }
  assert.equal(classify({ responseOk: false, error: "steer_future", status: 409 }), "indeterminate")
})

test("queued commands use the composer's whitespace convention", () => {
  for (const command of ["/compact", "/clear"]) {
    assert.equal(session(command + "\ufefftext"), true)
    assert.equal(session(command + "\u0085text"), false)
    assert.equal(session(" " + command), false)
  }
  const route = rust(runtime + "runtime/queued_steer.rs")
  assert.match(route.match(/pub fn is_session_command[^]*?\n\}/u)?.[0] ?? "",
    /\.is_none_or\(crate::peers::text::js_space\)/u)
})

import { CodevalancheWorkspaceSnapshotDetailSchema as detail,
  CodevalancheWorkspaceSnapshotSummarySchema as summary } from "../../lib/codevalanche/workspace/schemas/history.ts"

// Compare the two projections separately. The index removes the actor metadata
// and files before adding its detail digest. Neither reader may require more
// than its writer emits. New writer fields need an explicit reader as well.
test("snapshot record and index keys agree with both Studio readers", () => {
  const source = rust("desktop/native/rust/codevalanche-projects/src/snapshots.rs")
  const record = source.match(/let mut detail\s*=\s*json!\(\{([^{}]+)\}\);([^]*?)let mut index\s*=\s*read_index/u)
  assert.ok(record, "cannot locate snapshot declaration")
  const keys = [...record[1].matchAll(/(?:^|,)\s*"(\w+)"\s*:/gu)].map(match => match[1])
  assert.equal(new Set(keys).size, keys.length, "duplicate wire key")
  const assignments = name => [...record[2].matchAll(new RegExp(name + '\\["(\\w+)"\\]\\s*=', "gu"))].map(m => m[1])
  const removed = record[2].match(/for key in \[([^\]]+)\]\s*\{\s*summary_value\.as_object_mut\(\)\.unwrap\(\)\.remove\(key\);/u)
  assert.ok(removed, "missing projection")
  const omitted = [...removed[1].matchAll(/"(\w+)"/gu)].map(match => match[1])
  const fields = [...keys, ...assignments("detail")]
  const index = [...fields.filter(key => !omitted.includes(key)), ...assignments("summary_value")]
  for (const [schema, actual] of [[detail, fields], [summary, index]]) {
    for (const field of actual) assert.ok(Object.hasOwn(schema.shape, field), "unread field " + field)
    for (const [name, reader] of Object.entries(schema.shape)) {
      if (!reader.isOptional()) assert.ok(actual.includes(name), "missing required field " + name)
    }
  }
})


test("browser handoff sends exactly the native hold and release actions", () => {
  const actions = [wire.BROWSER_TAB_HOLD, wire.BROWSER_TAB_RELEASE]
  assert.deepEqual(actions, ["hold", "release"], "preserve existing clients")
  const handler = rust(runtime + "workspace/http.rs").replace(/\s+/gu, "")
  assert.ok(handler.includes("action@(BROWSER_TAB_HOLD|BROWSER_TAB_RELEASE)=>{"))
  assert.ok(handler.includes("owner.hold(ctx,&m,client,tab,action==BROWSER_TAB_HOLD)?"))
  const client = read("app/studio/_components/useCodevalancheEmbeddedBrowserAgent.ts")
  assert.deepEqual([...client.matchAll(/postedHolds\.(add|delete)\(tabId\);\s*sendHold\((\w+), tabId\)/gu)]
    .map(([, verb, name]) => [verb, wire[name]]), [["add", actions[0]], ["delete", actions[1]]])
  assert.match(client, /void post\(\{ action, tabId \}\)/u)
})


// The equivalent JavaScript expressions use ASCII word boundaries. Check
// each boundary, including the streaming variants that withhold a partial match.
test("redaction patterns declare ASCII word boundaries explicitly", () => {
  const agent = "desktop/native/rust/codevalanche-agent-process/src/"
  for (const file of ["redaction.rs", "redaction/answer.rs", "redaction/answer_stream.rs",
    "redaction/forms_stream.rs"].map(name => agent + name).concat([
      runtime + "http/runs/public.rs", "desktop/native/rust/codevalanche-workspace-publishing/src/static_site.rs",
    ])) {
    const source = rust(file)
    const expressions = [...source.matchAll(/Regex::new\(\s*r(#+)?"([^]*?)"\1\s*[,)]/gu)]
    const boundaries = expressions.flatMap(([, , pattern]) => pattern.match(/(?:\(\?-u:)?\\b\)?/gu) ?? [])
    assert.ok(boundaries.length > 0, "missing boundary rules in " + file)
    for (const boundary of boundaries) assert.equal(boundary, "(?-u:\\b)", file)
  }
})


import { readRustConstant } from "../../scripts/contracts/wire-constant-readers.mjs"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS as readMs,
  CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS as writeMs } from "../../lib/client-runtime/codevalancheRouteRequest.ts"

test("durations are exact milliseconds and refuse unrecognised constructors", () => {
  const ms = expression => readRustConstant("const WAIT: Duration = Duration::" + expression + ";", "WAIT").value
  assert.equal(ms("from_secs(60)"), 60_000)
  assert.equal(ms("from_millis(1_234)"), 1234)
  for (const expression of ["from_secs(60 * 2)", "from_secs(9007199254741)", "from_micros(1)", "from_secs(VALUE)"]) {
    assert.throws(() => ms(expression))
  }
})

test("changes and restore keep the write budget beyond individual Git commands", () => {
  const changes = read("app/studio/_components/CodevalancheStudioGitChangesPanel.tsx")
  const request = changes.match(/const requestRouteWithin: typeof fetch = [^]*?\n\n/u)?.[0]
  assert.match(request ?? "", /init\?\.method === "POST" \? init : \{ \.\.\.init, timeoutMs: CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS \}/u)
  const restore = read("app/studio/_components/useCodevalancheStudioWorkspaceSnapshotRestore.ts")
  const call = restore.match(/await requestCodevalancheRoute\([^]*?\n      \)/u)?.[0] ?? ""
  assert.match(call, /method: "POST"/u)
  assert.doesNotMatch(call, /timeoutMs/u)
  assert.ok(readMs > wire.GIT_COMMAND_MS)
  assert.ok(writeMs > readMs && writeMs > 2 * wire.GIT_CONFIG_READ_MS && writeMs > wire.PLAN_FETCH_MS)
  assert.ok(writeMs > 137_000, "a slow commit must fit in the change budget")
})


import { CodevalancheWorkspaceSnapshotIndexSchema as indexSchema } from "../../lib/codevalanche/workspace/schemas/history.ts"

test("snapshot diagnostics keep the native row and identifier bounds", () => {
  const valid = warnings => indexSchema.safeParse({ workspaceId: "w", snapshots: [], warnings }).success
  const warning = length => ({ code: wire.SNAPSHOT_INVALID_ENTRIES, invalidEntryCount: length,
    invalidSnapshotIds: Array.from({ length }, (_, i) => String(i)), omittedInvalidEntryCount: 0 })
  const limit = wire.SNAPSHOT_INVALID_IDS
  const rows = wire.SNAPSHOT_WARNINGS
  assert.ok(limit > 0 && rows > 0)
  assert.ok(valid(Array(rows).fill(warning(limit))))
  assert.ok(!valid(Array(rows + 1).fill(warning(1))))
  assert.ok(!valid([warning(limit + 1)]))
  assert.ok(valid([{ code: wire.SNAPSHOT_CLEANUP_INCOMPLETE, evictedCount: 1,
    evictedSnapshotIds: ["s"], cleanupFailedSnapshotIds: ["s"] }]))
  const source = rust("desktop/native/rust/codevalanche-projects/src/snapshots.rs")
  assert.match(source, /invalid\.len\(\) < SNAPSHOT_INVALID_IDS/u)
  assert.match(source, /warnings\.len\(\) > SNAPSHOT_WARNINGS\s*\{\s*warnings\.drain\(\.\.warnings\.len\(\) - SNAPSHOT_WARNINGS\)/u)
  for (const [name, count] of Object.entries({ SNAPSHOT_RESTORE_ACTION: 3, SNAPSHOT_RESTORE_OPERATION: 1,
    SNAPSHOT_REVIEW_KIND: 3, SNAPSHOT_REVIEW_STALE: 1, SNAPSHOT_REVIEW_REQUIRED: 2 })) {
    assert.equal(source.match(new RegExp("\\b" + name + "\\b", "gu"))?.length, count + 1, name)
  }
})

test("Git reads use generated queries and response types", async () => {
  const { renderGitReads, gitOutput } = await import("../../scripts/contracts/generate-git-reads.mjs")
  const expected = renderGitReads(read)
  assert.equal(read(gitOutput), expected)
  const dir = "desktop/native/rust/codevalanche-projects/src/"
  const source = read(dir + "git/wire.rs")
  const fields = [...source.matchAll(/^    pub (\w+): /gmu)]
  assert.ok(fields.length >= 25)
  for (const { index, 1: field } of fields) {
    const changed = source.slice(0, index) + source.slice(index).replace("pub " + field + ":", "pub other_" + field + ":")
    const render = () => renderGitReads(file => file === dir + "git/wire.rs" ? changed : read(file))
    assert.notEqual(render(), expected, field)
  }
  for (const [file, from, to] of [["git/routes.rs", 'Some("commit-files")', 'Some("changes-only")'],
    ["git/routes.rs", '"compare":files', '"other":files'], ["git/wire.rs", "pub binary: bool,", "pub binary: i16,"]]) {
    const render = () => renderGitReads(path => path === dir + file ? read(path).replace(from, to) : read(path))
    let changed
    try { changed = render() } catch (error) { assert.match(error.message, /Git/u); continue }
    assert.notEqual(changed, expected, from)
  }
})

test("Git readers preserve valid neighbours and reject missing or malformed answers", async () => {
  const { readGitPage, readGitCommit, readGitPatch, readGitComparison, readGitBranches } =
    await import("../../lib/codevalanche/workspace/git/readGitViews.ts")
  const sha = "a".repeat(40)
  const row = { sha, author: "author", subject: "subject", createdAt: "now" }
  const file = { path: "one.txt", originPath: null, added: 5, deleted: 1, binary: false }
  const totals = { files: [{ ...file, path: 3 }, file], filesChanged: 2, linesAdded: 5, linesDeleted: 1 }
  const page = readGitPage({ ok: true, history: [row, null, { sha: "b".repeat(64) }], more: true })
  assert.equal(page.incomplete, true)
  assert.equal(page.consumed, 3)
  assert.deepEqual(page.history.map(item => item.sha), [sha, "b".repeat(64)])
  assert.equal(readGitPage({ ok: true, history: [] }).more, false)
  const committed = readGitCommit({ ok: true, commit: { sha, ...totals } })
  assert.deepEqual(committed.files, [file])
  assert.equal(committed.incomplete, true)
  const compared = readGitComparison({ ok: true, compare: { base: "main", mergeBase: sha, ...totals } })
  assert.deepEqual(compared.files, [file])
  const branch = { shortName: "main", isHead: false, objectName: sha }
  const branches = readGitBranches({ ok: true, branches: { branches: [{}, branch], remoteBranches: [] } })
  assert.deepEqual(branches.branches, [branch])
  assert.equal(branches.incomplete, true)
  assert.equal(readGitPatch({ ok: true, diff: { patch: "", binary: false } }), "")
  for (const parse of [readGitCommit, readGitComparison, readGitPatch, readGitPage, readGitBranches]) {
    for (const bad of [null, { ok: true }, { ok: 1, history: [], diff: { patch: "x" } }]) assert.throws(() => parse(bad))
  }
  assert.throws(() => readGitPage({ ok: true, history: [{}] }))
  assert.throws(() => readGitPatch({ ok: true, diff: { patch: 5 } }))
})

test("Git page requests skip unreadable rows and preserve encoded names", async () => {
  const { buildCodevalancheStudioGitHistoryUrl: url, buildCodevalancheStudioGitOlderHistoryUrl: older } =
    await import("../../app/studio/_components/codevalancheStudioGitHistoryModel.ts")
  const { buildCodevalancheStudioGitCompareUrl: compare } =
    await import("../../app/studio/_components/codevalancheStudioGitBranchCompareModel.ts")
  const { requestGitView, readGitPage } = await import("../../lib/codevalanche/workspace/git/readGitViews.ts")
  const sha = "a".repeat(40)
  const name = "a + ب/test #.txt"
  const query = route => Object.fromEntries(new URLSearchParams(route.split("?")[1]))
  const first = await requestGitView(async (route, init) => {
    assert.equal(init.method, "GET")
    assert.equal(init.timeoutMs, readMs)
    assert.deepEqual(query(route), { view: "history" })
    return Response.json({ ok: true, history: [null, { sha }], more: true })
  }, url("w"), readGitPage)
  assert.deepEqual(query(older("w", first.consumed)), { view: "history", skip: "2" })
  assert.deepEqual(query(url("w", sha)), { view: "commit-files", sha })
  assert.deepEqual(query(url("w", sha, name)), { view: "commit-diff", sha, path: name })
  assert.deepEqual(query(compare("w", "a/b")), { view: "branch-compare", base: "a/b" })
  assert.deepEqual(query(compare("w", "a/b", name)), { view: "branch-diff", base: "a/b", path: name })
  await assert.rejects(() => requestGitView(async () => Response.json({ ok: true, history: [] }, { status: 503 }),
    url("w"), readGitPage), /git_read_failed/u)
})

test("pull request prefill uses the same validated history page", async () => {
  const { prefillCodevalancheStudioPullRequestTitle: prefill } =
    await import("../../app/studio/_components/codevalancheStudioPullRequestTitlePrefill.ts")
  const subjects = []
  const history = [null, { sha: "a".repeat(40), subject: "  title " }]
  for (const ok of ["false", false, true]) {
    await prefill("w", subject => subjects.push(subject), async () => Response.json({ ok, history }))
  }
  assert.deepEqual(subjects, ["title"])
})
