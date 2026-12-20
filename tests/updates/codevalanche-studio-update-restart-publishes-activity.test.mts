import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

/**
 * "Restart to update" was refused with `update_activity_unavailable` on an app
 * that had not run a task since launch (owner, 2026-09-03): main proves
 * quiescence from the renderer's activity snapshot, and the renderer only
 * published one when a claim changed. Every restart observation must now be
 * preceded by a publication of the current snapshot, in both surfaces.
 */

async function source(path: string): Promise<string> {
  return readFile(new URL(`../../${path}`, import.meta.url), "utf8")
}

test("the power-activity module exports a publish-now helper built on the live publisher", async () => {
  const hook = await source("app/studio/_components/useCodevalancheDesktopPowerActivity.ts")
  assert.match(hook, /export async function publishCodevalancheDesktopPowerActivitySnapshotNow\(\)/)
  assert.match(hook, /publishCodevalancheDesktopPowerActivity\(publisher\.snapshot\(\)\)/)
})

// R2 (owner, 11-12 Oct 2026): the Sidebar and Settings ▸ About install through
// one shared owner, which publishes the snapshot before it observes.
test("the shared update install owner publishes the activity snapshot before every restart observation", async () => {
  const hook = await source("app/studio/_components/useCodevalancheDesktopUpdateInstallCoordinator.ts")
  assert.match(hook, /publishActivity: publishCodevalancheDesktopPowerActivitySnapshotNow,/u)
  assert.match(hook, /observeRestart: version => observeCodevalancheDesktopUpdateRestart\(version, false\),/u)
  assert.equal(hook.split("observeCodevalancheDesktopUpdateRestart(").length - 1, 1, "one restart observation, the owner's")
  const owner = await source("lib/desktop/updates/codevalancheDesktopUpdateInstallOwner.ts")
  const observations = owner.split("input.observeRestart(").length - 1
  const guarded = owner.match(/if \(await input\.publishActivity\(\) !== true\) return \{ free: false, error: "update_activity_unavailable" \}\s*const answer = await input\.observeRestart\(/gu)?.length ?? 0
  assert.equal(observations, 1)
  assert.equal(guarded, observations, `${observations} observation(s), ${guarded} preceded by a publish`)
})
