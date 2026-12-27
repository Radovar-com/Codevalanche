import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateAffordance,
  readCodevalancheDesktopUpdateStatus,
  summarizeCodevalancheDesktopUpdateAffordance,
  type CodevalancheDesktopUpdateStatusLike,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateAffordance.ts"

function status(input: Partial<CodevalancheDesktopUpdateStatusLike> = {}): CodevalancheDesktopUpdateStatusLike {
  return {
    appName: "Codevalanche Desktop",
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    currentCommit: "old",
    latestCommit: "new",
    updateSource: "hosted-release-feed",
    releasesUrl: "https://updates.example.test/codevalanche/dev.json",
    available: true,
    autoUpdateEnabled: false,
    status: "update_available",
    ...input,
  }
}

test("update affordance is hidden when no update is available", () => {
  const affordance = buildCodevalancheDesktopUpdateAffordance(status({
    available: false,
    latestVersion: "0.1.0",
    latestCommit: "old",
    status: "manual_check_only",
  }))

  assert.equal(affordance.visible, false)
  assert.equal(affordance.mode, "hidden")
  assert.deepEqual(affordance.detail, [])
})

test("an update stays offered when its answer carries an unknown status word or an extra field", () => {
  const read = (patch: object) => readCodevalancheDesktopUpdateStatus({ ok: true, status: { ...status(), ...patch } })
  assert.deepEqual(read({}), status())
  const newer = buildCodevalancheDesktopUpdateAffordance(read({ status: "staged_rollout", buildLabel: "x", currentCommit: 7 }))
  assert.equal(newer.visible, true)
  assert.equal(newer.latestVersion, "0.2.0")
  for (const body of [null, "x", {}, { status: null }]) assert.equal(readCodevalancheDesktopUpdateStatus(body), null)
})

test("update affordance exposes manual update copy for unsigned releases", () => {
  const affordance = buildCodevalancheDesktopUpdateAffordance(status())

  assert.equal(affordance.visible, true)
  assert.equal(affordance.mode, "manual_update_available")
  assert.equal(affordance.title, "Update available: 0.2.0")
  assert.ok(affordance.detail.some((line) => /Manual install is required/.test(line)))
  assert.equal(affordance.releasesUrl, "https://updates.example.test/codevalanche/dev.json")
})

test("update affordance treats a hostile auto-update status bit as manual-only", () => {
  const affordance = buildCodevalancheDesktopUpdateAffordance(status({
    autoUpdateEnabled: true,
  }))

  assert.equal(affordance.mode, "manual_update_available")
  assert.equal(affordance.title, "Update available: 0.2.0")
  assert.ok(affordance.detail.some((line) => /Manual install is required/.test(line)))
  assert.doesNotMatch(JSON.stringify(affordance), /Auto-update can handle|Install Codevalanche Desktop/u)
})

test("update affordance handles missing release URL safely", () => {
  const affordance = buildCodevalancheDesktopUpdateAffordance(status({
    releasesUrl: "not-configured",
  }))

  assert.equal(affordance.releasesUrl, null)
  assert.ok(affordance.detail.some((line) => /not configured/.test(line)))
})

test("update affordance summary is secret safe", () => {
  const affordance = buildCodevalancheDesktopUpdateAffordance(status({
    latestCommit: "abc123",
  }))
  const summary = summarizeCodevalancheDesktopUpdateAffordance(affordance)

  assert.match(summary, /Codevalanche Desktop update available/)
  assert.doesNotMatch(JSON.stringify({ affordance, summary }), /sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_]+|API_KEY=|TOKEN=|SECRET=/i)
})

test("GlobalSidebar consumes the update affordance contract", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "app", "_components", "GlobalSidebar.tsx"), "utf8")

  assert.match(source, /buildCodevalancheDesktopUpdateAffordance/)
  // #185: the badge opens the app's own notice, not a `window.alert` of the
  // English detail lines (pinned in codevalanche-update-notice-in-app-185).
  assert.match(source, /describeCodevalancheDesktopUpdateNotice/)
  assert.match(source, /updateAffordance\.visible/)
})

/**
 * THE BADGE'S POLL FOLLOWS THE BADGE.
 *
 * This header renders `null` on `/studio`, and `StudioLayoutChrome.tsx:393-395`
 * mounts it on exactly that path -- so on a Studio boot the component existed
 * only to run the update effect. On the measured 0.2.7737 boot that effect's
 * `d/update/status` started at 519 ms and answered at 3 839 ms, holding one of
 * the WebView's six per-host connections for 3.3 s of a boot whose first prompt
 * was not admissible until 9 767 ms -- for a badge that is not on the page and
 * cannot be opened, because `openUpdateStatus` is reachable only from the markup
 * the early return skips.
 *
 * Pinned as three separate statements rather than one regex over the whole
 * file, because each is a different way for the read to come back: the guard,
 * the dependency that makes React re-run the effect when the path changes, and
 * the single call site.
 */
test("the update poll does not run on the Studio shell, which renders no header", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "app", "_components", "GlobalSidebar.tsx"), "utf8")
  const effect = source.slice(source.indexOf("async function refreshUpdateStatus") - 600)
  const body = effect.slice(0, effect.indexOf("function openSearch"))

  assert.match(
    body,
    /if \(isCodevalancheStudioDesktopShell\) return/,
    "the update effect must not go to the network for a header this path does not render",
  )
  assert.match(
    body,
    /\}, \[isCodevalancheStudioDesktopShell\]\)/,
    "the effect must re-run when the path changes, or a navigation away from /studio never starts the poll",
  )
  assert.equal(
    source.split("/api/codevalanche-desktop/update/status").length - 1,
    1,
    "the update status read must have exactly one call site, so one guard covers it",
  )
  // The guard has to be decided before the effect, not beside the early return.
  assert.ok(
    source.indexOf("const isCodevalancheStudioDesktopShell") < source.indexOf("async function refreshUpdateStatus"),
    "the flag must be declared above the effect that reads it",
  )
})

// The dormant CodevalancheDesktopSoftwareUpdateModel view was DELETED with its
// electron-updater bridge; the live update UX contract is pinned in
// tests/updates/codevalanche-desktop-update-download-surface.test.mts against
// codevalancheDesktopUpdateTransferView instead.
test("the dormant software-update model stays deleted", () => {
  assert.equal(
    fs.existsSync(path.join(process.cwd(), "lib", "desktop", "codevalancheDesktopSoftwareUpdateModel.ts")),
    false,
  )
  assert.equal(
    fs.existsSync(path.join(process.cwd(), "lib", "desktop", "codevalancheDesktopUpdateClient.ts")),
    false,
  )
})
