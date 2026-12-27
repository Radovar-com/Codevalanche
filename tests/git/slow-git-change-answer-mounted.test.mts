import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer, changesEntry, prepareChangesPanel } from "../_helpers/gitChangesPanelFixture.mts"
import { bundleGitPanel, gate, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

test("a commit the engine is still making is not reported as lost", async t => {
  const mount = await prepareChangesPanel(t)
  const pending = gate()
  const { page, error, calls } = await mount(async request => {
    if (request.body?.action !== "commit") return undefined
    await pending.opened
    const { body } = changesAnswer({ ...request, method: "GET", query: { view: "changes" } }) as { body: { changes: object } }
    return { body: { ok: true, commit: { sha: "c".repeat(40), message: "Save it", committedPaths: ["one.txt"] },
      changes: { ...body.changes, headSha: "c".repeat(40), statusToken: "next", unstaged: [changesEntry("two.txt")] } } }
  })
  await page.getByTestId("git-change-select-unstaged:one.txt").check()
  await page.getByTestId("git-commit-message").fill("Save it")
  await page.getByTestId("git-commit-submit").click()
  await page.getByTestId("git-commit-submit").waitFor({ state: "detached" })
  // git.rs gives each Git command 30 s, and a commit runs several.
  await page.clock.runFor(50_000)
  pending.open()
  await page.getByTestId("git-commit-result").waitFor()
  assert.equal(await error.count(), 0)
  assert.equal(await page.getByTestId("git-change-open-unstaged:one.txt").count(), 0)
  assert.equal(calls.filter(call => call.body?.action === "commit").length, 1)
})

test("a restore the engine is still making is not reported as failed", async t => {
  const script = await bundleGitPanel(`
    import { useState } from "react"
    import { createRoot } from "react-dom/client"
    import { useCodevalancheStudioWorkspaceSnapshotRestore } from "@/app/studio/_components/useCodevalancheStudioWorkspaceSnapshotRestore"
    function Restore() {
      const [error, setError] = useState(null), [done, setDone] = useState(false)
      const restore = useCodevalancheStudioWorkspaceSnapshotRestore({ workspaceId: "demo", setError, onRestored: () => setDone(true) })
      return <><button onClick={() => void restore.restoreLatestSnapshot("snap")}>Restore</button><output>{error ?? (done ? "restored" : "waiting")}</output></>
    }
    createRoot(document.getElementById("root")).render(<Restore/>)
  `)
  const pending = gate()
  const { page, calls } = await mountGitPanel(await launchGitPanelBrowser(t), script, async request => {
    if (request.method !== "POST") return { status: 404, body: { ok: false } }
    await pending.opened
    return { body: { ok: true, result: { recoveryReport: {
      operation: "snapshot-restore", result: "full", completedIntendedScope: true,
      surfaces: [{ surface: "filesystem", state: "verified" }],
    } } } }
  })
  await page.getByRole("button", { name: "Restore" }).click()
  while (!calls.some(call => call.method === "POST")) await page.evaluate(() => new Promise(requestAnimationFrame))
  await page.clock.runFor(50_000)
  pending.open()
  await page.waitForFunction(() => document.querySelector("output")!.textContent !== "waiting")
  assert.equal(await page.locator("output").textContent(), "restored")
})

test("the snapshot dialog keeps the reviewed paths and shows which files need review", async t => {
  const script = await bundleGitPanel(`
    import { useState } from "react"
    import { createRoot } from "react-dom/client"
    import { useCodevalancheStudioWorkspaceSnapshotRestore } from "@/app/studio/_components/useCodevalancheStudioWorkspaceSnapshotRestore"
    import { CodevalancheStudioSnapshotRestoreDialog } from "@/app/studio/_components/CodevalancheStudioSnapshotRestoreDialog"
    function Restore() {
      const [state, setState] = useState("ready")
      const restore = useCodevalancheStudioWorkspaceSnapshotRestore({
        workspaceId: "demo", setError: error => error && setState(error),
        onRestored: () => setState("restored"), onIncomplete: () => setState("refresh"),
      })
      return <>
        <button onClick={() => void restore.restoreLatestSnapshot("snap")}>Restore</button>
        <output>{state}</output>
        <CodevalancheStudioSnapshotRestoreDialog review={restore.review} error={restore.reviewError}
          isRestoring={restore.isRestoring} onConfirm={restore.confirmRestore} onCancel={restore.dismissReview}/>
      </>
    }
    createRoot(document.getElementById("root")).render(<Restore/>)
  `)
  const authority = {
    kind: "reviewed_snapshot_conflicts", workspaceId: "demo", snapshotId: "snap", snapshotDetailSha256: "a".repeat(64),
    conflicts: ["one.txt", "two.txt"].map(path => ({ path, expectedCurrentContentSha256: "b".repeat(64) })),
  }
  const { page, calls } = await mountGitPanel(await launchGitPanelBrowser(t), script, request => {
    if (request.method !== "POST") return { status: 404, body: { ok: false } }
    if (!request.body?.reviewedConflictAuthority) return { status: 409, body: {
      ok: false, conflict: { code: "snapshot_restore_conflicts_unreviewed", reviewedConflictAuthority: authority },
    } }
    return { body: { ok: true, result: {
      recoveryReport: { operation: "snapshot-restore", result: "partial", completedIntendedScope: false },
      fileChecks: [{ path: "one.txt", verified: true }, { path: "two.txt", verified: false }],
    } } }
  })
  await page.getByRole("button", { name: "Restore" }).click()
  const review = "codevalanche-snapshot-restore-review"
  await page.getByTestId(review + "-confirm").click()
  await page.waitForFunction(() => document.querySelector("output")!.textContent !== "ready")
  assert.equal(await page.locator("output").textContent(), "refresh")
  assert.equal(await page.getByTestId(review).isVisible(), true)
  assert.equal(await page.getByTestId(review + "-confirm").isEnabled(), true)
  const checks = page.getByTestId(review).locator("[data-file-verified]")
  assert.match(await checks.nth(0).innerText(), /one\.txt/)
  assert.equal(await checks.nth(0).getAttribute("data-file-verified"), "true")
  assert.match(await checks.nth(1).innerText(), /two\.txt/)
  assert.equal(await checks.nth(1).getAttribute("data-file-verified"), "false")
  const posts = calls.filter(call => call.method === "POST")
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].body?.reviewedConflictAuthority, authority)
})
