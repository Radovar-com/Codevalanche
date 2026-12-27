import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test, { type TestContext } from "node:test"
import secretShapes from "../../contracts/redaction/shapes.json" with { type: "json" }
import * as historySchema from "../../lib/codevalanche/workspace/schemas/history.ts"
import type { useCodevalancheStudioWorkspaceSnapshotRestore } from "../../app/studio/_components/useCodevalancheStudioWorkspaceSnapshotRestore.ts"
import { createHookHost, deferred, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"

function fixture(t: TestContext) {
  const host = createHookHost()
  t.after(() => host.dispose())
  const requests: { url: string; body: Record<string, unknown>; reply: ReturnType<typeof deferred<Response>> }[] = []
  const restored: string[] = []
  const incomplete: string[] = []
  const errors: string[] = []
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    assert.equal(init?.method, "POST")
    const reply = deferred<Response>()
    requests.push({ url, body: JSON.parse(String(init?.body)), reply })
    return reply.promise
  })
  const { useCodevalancheStudioWorkspaceSnapshotRestore: useRestore } = loadWholeModule(
    "app/studio/_components/useCodevalancheStudioWorkspaceSnapshotRestore.ts", {
      react: host.react,
      "@/lib/codevalanche/workspace/schemas/history.ts": historySchema,
      "../../../contracts/redaction/shapes.json": secretShapes,
    },
  ) as { useCodevalancheStudioWorkspaceSnapshotRestore: typeof useCodevalancheStudioWorkspaceSnapshotRestore }

  function render(workspaceId: string) {
    return host.render(() => useRestore({
      workspaceId,
      workspaceName: "Project " + workspaceId,
      onRestored: () => { restored.push(workspaceId) },
      onIncomplete: () => { incomplete.push(workspaceId) },
      setError: (message) => { if (message) errors.push(message) },
    }))
  }
  return { render, requests, restored, errors, incomplete }
}

const full = {
  operation: "snapshot-restore", result: "full", completedIntendedScope: true,
  surfaces: [{ surface: "filesystem", state: "verified" }],
}
const successful = () => Response.json({ ok: true, result: { recoveryReport: full } })

const authority = (workspaceId: string, currentSha = "b".repeat(64)) => ({
  kind: "reviewed_snapshot_conflicts",
  workspaceId,
  snapshotId: "snapshot-1",
  snapshotDetailSha256: "a".repeat(64),
  conflicts: [{ path: "src/fixture.ts", expectedCurrentContentSha256: currentSha }],
})
const conflict = (reviewedConflictAuthority: ReturnType<typeof authority>, stale = false) => Response.json({
  ok: false,
  conflict: {
    code: stale ? "snapshot_restore_conflict_authority_stale" : "snapshot_restore_conflicts_unreviewed",
    reviewedConflictAuthority,
  },
}, { status: 409 })

test("the first render in B is ready while A still waits for the restore reply", async (t) => {
  const { render, requests, restored, errors } = fixture(t)
  const pendingA = render("A").restoreLatestSnapshot("snapshot-1")
  assert.equal(render("A").isRestoring, true)
  const destination = render("B")
  assert.equal(destination.isRestoring, false, "B's Restore button must be usable on its first render")
  assert.equal(destination.review, null)
  assert.equal(destination.reviewError, null)

  const pendingB = destination.restoreLatestSnapshot("snapshot-1")
  assert.equal(render("B").isRestoring, true)
  requests[0].reply.resolve(conflict(authority("A")))
  await pendingA
  assert.equal(render("B").isRestoring, true, "A's completion must leave B's current gesture pending")
  assert.equal(render("B").review, null)
  requests[1].reply.resolve(successful())
  await pendingB
  assert.equal(render("B").isRestoring, false)
  assert.deepEqual(restored, ["B"])
  assert.deepEqual(errors, [])
  assert.deepEqual(requests.map(({ url, body }) => [url, body]), [
    ["/api/codevalanche/workspaces/A/snapshots/snapshot-1", { action: "restore" }],
    ["/api/codevalanche/workspaces/B/snapshots/snapshot-1", { action: "restore" }],
  ])
})

test("returning to A requires the current conflict review before the next confirmation", async (t) => {
  const { render, requests, restored, errors } = fixture(t)
  const initial = render("A").restoreLatestSnapshot("snapshot-1")
  const old = authority("A")
  requests[0].reply.resolve(conflict(old))
  await initial
  const oldReview = render("A")
  assert.deepEqual(oldReview.review?.authority, old)
  const oldConfirmation = oldReview.confirmRestore()
  assert.deepEqual(requests[1].body, { action: "restore", reviewedConflictAuthority: old })

  render("B")
  const reopened = render("A")
  assert.equal(reopened.review, null)
  await oldReview.confirmRestore()
  assert.equal(requests.length, 2, "the old dialog cannot send another confirmation")
  const latest = reopened.restoreLatestSnapshot("snapshot-1")
  const fresh = authority("A", "c".repeat(64))
  requests[2].reply.resolve(conflict(fresh))
  await latest
  requests[1].reply.resolve(Response.json({ ok: false }, { status: 403 }))
  await oldConfirmation

  const current = render("A")
  assert.deepEqual(current.review?.authority, fresh)
  assert.equal(current.reviewError, null)
  assert.deepEqual(errors, [])
  const valid = current.confirmRestore()
  assert.deepEqual(requests[3].body, { action: "restore", reviewedConflictAuthority: fresh })
  const changed = authority("A", "d".repeat(64))
  requests[3].reply.resolve(conflict(changed, true))
  await valid
  const again = render("A")
  assert.deepEqual(again.review?.authority, changed)
  assert.ok(again.reviewError)
  assert.equal(again.isRestoring, false)
  assert.deepEqual(restored, [])
  assert.equal(requests.length, 4, "a changed conflict is never confirmed automatically")

  const retried = again.confirmRestore()
  assert.deepEqual(requests[4].body, { action: "restore", reviewedConflictAuthority: changed })
  requests[4].reply.resolve(successful())
  await retried
  assert.deepEqual(restored, ["A"])
  assert.equal(render("A").review, null)
  assert.equal(render("A").reviewError, null)
  assert.equal(requests.length, 5)
})

/** Restores with an engine that answers after `answerMs`. */
async function restoreAnsweredAfter(t: TestContext, answerMs: number) {
  const { render, restored, errors } = fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
    setTimeout(() => resolve(successful()), answerMs)
  }))
  const pending = render("A").restoreLatestSnapshot("snapshot-1")
  t.mock.timers.tick(answerMs)
  await pending
  return { restored, failed: errors.length }
}

test("a restore is not called failed while the engine still runs its two Git commands", async (t) => {
  const source = readFileSync(new URL("../../desktop/native/rust/codevalanche-projects/src/git.rs", import.meta.url), "utf8")
  const oneCommandMs = Number(/const CONFIG_READ_TIMEOUT: Duration = Duration::from_secs\((\d+)\);/.exec(source)?.[1]) * 1000
  assert.ok(oneCommandMs > 0, "the engine's limit was read")
  assert.deepEqual(await restoreAnsweredAfter(t, 2 * oneCommandMs), { restored: ["A"], failed: 0 })
})

test("control: a restore the engine never answers still ends with an error", async (t) => {
  assert.deepEqual(await restoreAnsweredAfter(t, 60 * 60_000), { restored: [], failed: 1 })
})

for (const [label, report] of Object.entries({
  partial: { ...full, result: "partial", completedIntendedScope: false },
  failed: { ...full, result: "failed", completedIntendedScope: false },
  unverified: { ...full, surfaces: [{ surface: "filesystem", state: "unverified" }] },
  conflicting: { ...full, surfaces: [...full.surfaces, { surface: "filesystem", state: "unverified" }] },
  scope: { ...full, completedIntendedScope: false },
  missing: undefined,
})) {
  test(`snapshot review stays open for a ${label} restore and accepts a fresh confirmation`, async t => {
    const { render, requests, restored, errors, incomplete } = fixture(t)
    const initial = render("A").restoreLatestSnapshot("snapshot-1")
    requests[0].reply.resolve(conflict(authority("A")))
    await initial
    const attempt = render("A").confirmRestore()
    const fileChecks = [{ path: "a.txt", verified: true }, { path: "b.txt", verified: false }]
    requests[1].reply.resolve(Response.json({ ok: true, result: { recoveryReport: report, fileChecks } }))
    await attempt
    assert.deepEqual(restored, [])
    assert.deepEqual(incomplete, ["A"])
    assert.deepEqual(errors, [])
    const failed = render("A")
    assert.equal(failed.isRestoring, false)
    assert.deepEqual(failed.review?.authority, authority("A"))
    assert.equal(failed.reviewError?.key, "studio.snapshot.restoreLatestFailed")
    assert.deepEqual(failed.reviewError?.fileChecks, fileChecks)
    assert.equal(requests.length, 2)
    const retry = failed.confirmRestore()
    requests[2].reply.resolve(conflict(authority("A", "d".repeat(64)), true))
    await retry
    assert.equal(render("A").reviewError?.key, "studio.snapshot.filesChanged")
    const renewed = render("A").confirmRestore()
    requests[3].reply.resolve(successful())
    await renewed
    assert.deepEqual(restored, ["A"])
    assert.equal(render("A").review, null)
  })
}

test("a failed restore without conflicts refreshes files and reports the failure", async t => {
  const { render, requests, restored, errors, incomplete } = fixture(t)
  const attempt = render("A").restoreLatestSnapshot("snapshot-1")
  requests[0].reply.resolve(Response.json({ ok: false, result: {
    recoveryReport: { ...full, result: "failed", completedIntendedScope: false },
    fileChecks: [{ path: "a.txt", verified: false }],
  } }))
  await attempt
  assert.deepEqual(incomplete, ["A"])
  assert.deepEqual(restored, [])
  assert.match(errors[0], /a\.txt/)
})

test("an unreadable file check cannot confirm a restore or hide the other paths", async t => {
  const { render, requests, restored, errors, incomplete } = fixture(t)
  const pending = render("A").restoreLatestSnapshot("snapshot-1")
  requests[0].reply.resolve(Response.json({ ok: true, result: {
    recoveryReport: full,
    fileChecks: [{ path: "visible.txt", verified: true }, { path: 3, verified: true }],
  } }))
  await pending
  assert.deepEqual(restored, [])
  assert.deepEqual(incomplete, ["A"])
  assert.match(errors[0], /visible\.txt/)
})

test("an invalid confirmation preserves the paths of an incomplete restore", async t => {
  const { render, requests, restored, errors, incomplete } = fixture(t)
  const pending = render("A").restoreLatestSnapshot("snapshot-1")
  requests[0].reply.resolve(Response.json({ ok: "false", result: {
    recoveryReport: full, fileChecks: [{ path: "visible.txt", verified: false }],
  } }))
  await pending
  assert.deepEqual(restored, [])
  assert.deepEqual(incomplete, ["A"])
  assert.match(errors[0], /visible\.txt/)
})
