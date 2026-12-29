import assert from "node:assert/strict"
import { reviewWire } from "../../lib/generated/contracts/workspace-routes/review-replies.ts"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { gitOutput, renderGitReads } from "../../scripts/contracts/generate-git-reads.mjs"
import { readPrHead, readPrCreated, readPrCommit, readPrStatistics,
  readPrAcknowledgement, readPrMerge } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { gitSettingsDefaults, gitMergeMethods } from "../../lib/generated/contracts/workspace-routes/git-preferences.ts"
import { readCodevalancheStudioPullRequestMergeRefusal, resolveCodevalancheStudioPullRequestMergeMethod } from "../../app/studio/_components/codevalancheStudioPullRequestActionsModel.ts"

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const sha = "a".repeat(40), other = "b".repeat(40)
const reply = (value: unknown) => Response.json(value)

test("publication refusal attributes a changed version only to the same pull request", async t => {
  let response = reply(null)
  t.mock.method(globalThis, "fetch", async () => response)
  const refusal = () => readCodevalancheStudioPullRequestMergeRefusal("w", 42, sha)
  for (const [status, payload] of [
    [200, { ok: true, pullRequest: { number: 7, headSha: other } }],
    [409, { ok: false, pullRequest: { number: 42, headSha: other } }],
    [200, { ok: true, pullRequest: { number: 42, headSha: "short" } }],
    [200, { ok: true, pullRequest: { number: 42, headSha: sha.toUpperCase() } }],
  ] as const) {
    response = Response.json(payload, { status })
    assert.equal(await refusal(), "studio.git.merge.failed")
  }
  response = reply({ ok: true, pullRequest: { number: 42, headSha: other } })
  assert.equal(await refusal(), "studio.snapshot.filesChanged")
})

function panel(value: unknown) {
  const source = read("app/studio/_components/CodevalancheStudioPullRequestMergeAndComment.tsx")
  const actions = source.slice(source.indexOf("async function send("), source.indexOf("/** f30b"))
  const ports = { readPrAcknowledgement, readPrMerge, requestCodevalancheRoute: async () => reply(value) }
  return Function(...Object.keys(ports), stripTypeScriptTypes(actions) + "\nreturn {send,sendMerge}")(...Object.values(ports))
}

test("publication comment rejects a contradictory acknowledgement", async () => {
  assert.equal(await panel({ ok: true }).send({}), true)
  assert.equal(await panel({ ok: true, error: "bad" }).send({}), false)
})

test("publication merge separates confirmation from optional branch synchronization", async () => {
  const send = (value: unknown) => panel(value).sendMerge({})
  assert.deepEqual(await send({ ok: true, localSync: { synced: true, defaultBranch: "main" } }), { ok: true, syncedDefaultBranch: "main" })
  assert.deepEqual(await send({ ok: true, localSync: { synced: false, defaultBranch: null } }), { ok: true, syncedDefaultBranch: null })
  assert.deepEqual(await send({ ok: true, localSync: { synced: true, defaultBranch: "" } }), { ok: true, syncedDefaultBranch: null })
  assert.deepEqual(await send({ ok: true, code: "failed" }), { ok: false, syncedDefaultBranch: null })
})

test("publication merge uses the generated workspace choices and default", () => {
  for (const method of gitMergeMethods) assert.equal(resolveCodevalancheStudioPullRequestMergeMethod(method), method)
  for (const missing of ["other", "", undefined, null]) {
    assert.equal(resolveCodevalancheStudioPullRequestMergeMethod(missing), gitSettingsDefaults.pullRequestMergeMethod)
  }
})

test("publication proof validates commit creation and statistics evidence", async () => {
  assert.ok((await readPrCommit(reply({ ok: true, commit: { sha } }))).ok)
  assert.ok(!(await readPrCommit(reply({ ok: true, commit: { sha: "short" } }))).ok)
  assert.equal((await readPrCreated(reply({ ok: true, pullRequest: { url: "https://example.test/pull/42" } }))).ok, true)
  assert.equal((await readPrCreated(reply({ ok: true, pullRequest: { url: "file:///local" } }))).ok, false)
  const statistics = { repository: "team/project", baseSha: sha, headSha: other, files: [], expectedFiles: 0,
    sourceTotals: { added: 0, deleted: 0 }, completeness: "complete", partialReason: null }
  assert.equal((await readPrStatistics(reply({ ok: true, statistics }))).ok, true)
  assert.equal((await readPrStatistics(reply({ ok: true, statistics: { ...statistics, files: "bad" } }))).ok, false)
  for (const reader of [readPrCommit, readPrCreated, readPrStatistics]) {
    assert.deepEqual(await reader(Response.json({ ok: false, code: "blocked" }, { status: 409 })), { ok: false, code: "blocked" })
    assert.equal((await reader(new Response("{"))).ok, false)
  }
  assert.equal(await readPrHead(reply({ ok: true, pullRequest: { headSha: "a".repeat(64) } }), 1), "a".repeat(64))
})

test("publication schemas track Git and provider owners", () => {
  const pr = { url: "https://example.test/1", template: null }
  assert.ok(reviewWire.Created.safeParse({ ok: true, pullRequest: pr }).success)
  assert.equal(reviewWire.Created.safeParse({ ok: true, pullRequest: { link: pr.url, template: null } }).success, false)
  assert.equal(reviewWire.Merged.safeParse({ ok: true, sync: {} }).success, false)
  assert.equal(reviewWire.Item.safeParse({ ok: true, request: {} }).success, false)
  assert.equal(reviewWire.Statistics.safeParse({ ok: true, stats: {} }).success, false)
  const snapshot = read(gitOutput)
  assert.equal(renderGitReads(read), snapshot)
  for (const token of ['Some("merge" | "squash" | "rebase")', 'transport::line_comment(',
    'transport::review(', '"synced": true',
    'out["headSha"]', 'committed_paths: paths', 'expected: declared_files', 'totals: FileCounts {',
    'reason: partial_reason', 'files: files.into_iter()', 'completeness: if partial_reason']) {
    assert.throws(() => renderGitReads((file: string) => read(file).replaceAll(token, "changed")), /Git read contract/u, token)
  }
  for (const token of ["text.len() == 40", "text.len() == 64"]) {
    assert.notEqual(renderGitReads((file: string) => read(file).replace(token, token.slice(0, -1) + "1")), snapshot, token)
  }
})
