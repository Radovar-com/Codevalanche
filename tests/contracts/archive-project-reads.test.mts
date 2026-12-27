import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { readArchivePlan } from "../../lib/codevalanche/workspace/readArchivePlan.ts"
import { loadCodevalancheAppArchive } from "../../app/studio/settings/_components/codevalancheAppArchiveModel.ts"
import { finishCodevalancheAppRemovedProjectsDeletion, loadCodevalancheAppRemovedProjects } from "../../app/studio/settings/_components/codevalancheAppRemovedProjectsModel.ts"
import { renderArchiveReads, archiveOutput } from "../../scripts/contracts/generate-archive-reads.mjs"

const when = "2026-01-01T00:00:00.000Z"
const row = {
  workspaceId: "ws", workspaceName: "Project", workspaceRootDir: "/synthetic",
  conversationId: "one", title: "Test", projectless: false, lastActivityAt: when,
  inactiveDays: 12, expectedUpdatedAt: when,
}
const plan = {
  evaluatedAt: "2026-01-13T00:00:00.000Z", thresholdDays: 10,
  eligible: [row], skipped: [], eligibleCount: 1,
}
const confirmation = { requiresConfirmation: true, eligibleCount: 1, projectCount: 1, thresholdDays: 10, plan }
const reply = { ok: true, confirmation, unevaluatedWorkspaceIds: [] }
const read = (change: object) => readArchivePlan({ ...reply, confirmation: { ...confirmation, ...change } }, 10)

test("archive reader matches Rust fields and skip reasons", () => {
  const source = (name: string) => readFileSync(new URL("../../" + name, import.meta.url), "utf8").replaceAll("\r", "")
  const expected = source(archiveOutput)
  assert.equal(renderArchiveReads(source), expected)
  for (const field of ["expected_updated_at", "threshold_days", "requires_confirmation", "project_count", "active_run"]) {
    const changed = (file: string) => source(file).replaceAll(field, "different_" + field)
    if (field === "active_run") assert.notEqual(renderArchiveReads(changed), expected)
    else assert.throws(() => renderArchiveReads(changed), /projection|member/)
  }
  assert.throws(() => renderArchiveReads((file: string) => source(file).replace("inactive_days: i64,", "inactive_days: f64,")))
})

test("archive confirmation agrees with its plan and requested threshold", () => {
  assert.deepEqual(read({}), reply)
  assert.deepEqual(read({ diagnostic: "preserved" })?.confirmation.diagnostic, "preserved")
  assert.equal(readArchivePlan(reply, 11), null)
  for (const change of [{ eligibleCount: 0 }, { requiresConfirmation: false }, { projectCount: 2 },
    { thresholdDays: 20 }, { plan: { ...plan, eligibleCount: 0 } }]) assert.equal(read(change), null)
})

test("archive plan retains all unevaluated workspaces and never assumes an omitted list is empty", () => {
  const partial = { ...reply, unevaluatedWorkspaceIds: ["other"] }
  assert.deepEqual(readArchivePlan(partial, 10), partial)
  assert.equal(readArchivePlan({ ok: true, confirmation }, 10), null)
  assert.equal(readArchivePlan({ ...reply, unevaluatedWorkspaceIds: [null] }, 10), null)
})

test("archive plan refuses repeated identities, conflicting skipped rows and missing revisions", () => {
  assert.equal(read({ plan: { ...plan, skipped: [{ ...row, reason: "active_run" }] } }), null)
  assert.equal(read({ eligibleCount: 2, plan: { ...plan, eligible: [row, row], eligibleCount: 2 } }), null)
  for (const invalid of [{ expectedUpdatedAt: "" }, { conversationId: " " }, { inactiveDays: 9 }, { projectless: 0 }]) {
    assert.equal(read({ plan: { ...plan, eligible: [{ ...row, ...invalid }] } }), null)
  }
})

test("empty archive plans require explicit zero counts", () => {
  const empty = { ...plan, eligible: [], eligibleCount: 0 }
  assert.ok(read({ requiresConfirmation: false, projectCount: 0, eligibleCount: 0, plan: empty }))
  assert.equal(read({ requiresConfirmation: false, projectCount: 0, plan: empty }), null)
})

const removed = { workspaceId: "ws", name: "One", codeFolder: "/synthetic", removedAt: when, cleanupIncomplete: true }
const unlisted = { workspaceId: "other", name: "Two", path: "/synthetic/two", kind: "unreadable",
  reason: "diagnostic", since: when, extra: true }
const list = (value: unknown) => loadCodevalancheAppRemovedProjects(async () => Response.json(value))

test("removed project catalogue keeps readable neighbours, diagnostics and the older envelope", async () => {
  assert.deepEqual(await list({ ok: true, projects: [removed] }), { removed: [removed], unlisted: [] })
  assert.deepEqual(await list({ ok: true, projects: [null, removed, { workspaceId: " " }],
    unlisted: [unlisted, { ...unlisted, kind: "unknown" }] }), { removed: [removed], unlisted: [unlisted] })
})

test("an unreadable project catalogue cannot be confused with an empty catalogue", async () => {
  await assert.rejects(list({ ok: true, projects: [{ ...removed, cleanupIncomplete: "false" }] }))
  await assert.rejects(list({ ok: true, projects: [], unlisted: 3 }))
  assert.deepEqual(await list({ ok: true, projects: [] }), { removed: [], unlisted: [] })
})

test("archive requests use the native page and batch limits and require uncontested confirmations", async () => {
  const limits = await import("../../lib/generated/contracts/wire-constants/wire-constants.ts")
  const size = limits.ARCHIVE_REMOVED_BATCH
  assert.ok(Number.isSafeInteger(size) && size > 1)
  const ids = Array.from({ length: size + 1 }, (_, index) => "ws" + index)
  const batches: string[][] = []
  const result = await finishCodevalancheAppRemovedProjectsDeletion([...ids, ids[0]!], async (_, options) => {
    assert.equal(options?.method, "DELETE")
    const { workspaceIds } = JSON.parse(String(options?.body))
    batches.push(workspaceIds)
    return Response.json({ ok: true, deleted: [...workspaceIds, "other"], failed: [{ workspaceId: ids[1], reason: "changed" }] })
  })
  assert.deepEqual(batches, [ids.slice(0, size), ids.slice(size)])
  assert.deepEqual(result, { deleted: ids.filter(id => id !== ids[1]), failed: [ids[1]] })
  const urls: string[] = []
  await loadCodevalancheAppArchive([], async url => {
    urls.push(String(url))
    return Response.json({ ok: true, nextCursor: null, failedWorkspaceIds: [], entries: [] })
  })
  assert.equal(urls.length, 1)
  assert.ok(urls[0]!.includes("?limit=" + limits.ARCHIVE_CATALOG_PAGE + "&details=1"))
})

test("invalid or contradictory replies cannot confirm a removed project", async () => {
  for (const extra of [{ errorCode: "changed" }, { error: "changed" }, { failed: [null] }, { failed: false }]) {
    const result = await finishCodevalancheAppRemovedProjectsDeletion(["ws"], async () =>
      Response.json({ ok: true, deleted: ["ws"], ...extra }))
    assert.deepEqual(result, { deleted: [], failed: ["ws"] })
  }
})
