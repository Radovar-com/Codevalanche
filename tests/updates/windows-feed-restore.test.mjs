import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { windowsFeedEnvironment } from "../_helpers/windowsFeedEnvironment.mjs"

function simulateRestore(t, { arch, installer, destination }) {
  const dir = mkdtempSync(join(tmpdir(), "restore-windows-feed-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = join(dir, destination)
  const current = JSON.stringify({
    version: "2.0.0", channel: "stable", arch: destination.toLowerCase() === x64Feed ? "x64" : "arm64",
  })
  writeFileSync(output, current)
  const prior = {
    version: "1.9.9", commit: "a".repeat(40), channel: "stable", arch,
    installer: { fileName: installer, sizeBytes: 123, sha512: Buffer.alloc(64, 1).toString("base64") },
  }
  writeFileSync(join(dir, "creator-desktop-update-manifest.json"), JSON.stringify(prior))
  writeFileSync(join(dir, "codevalanche-desktop-tauri-build-receipt.json"), JSON.stringify({
    ...prior, schema: "codevalanche.desktop.tauri-build-receipt@1", shell: "tauri",
    rehearsal: false, releaseBindable: true,
  }))
  const result = spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-update-feed.mjs"], {
    env: windowsFeedEnvironment(dir, output),
    encoding: "utf8", windowsHide: true,
  })
  return { result, current, after: readFileSync(output, "utf8") }
}

const armFeed = "codevalanche-desktop-update-feed-stable-arm64.json"
const x64Feed = "codevalanche-desktop-update-feed-stable.json"

test("restoring an unmarked legacy x64 release cannot overwrite the ARM64 feed", (t) => {
  const { result, current, after } = simulateRestore(t, {
    installer: "Setup-1.9.9.exe", destination: armFeed,
  })
  assert.equal(after, current)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /release_feed_destination_mismatch/)
})

test("restoring ARM64 cannot overwrite the Windows x64 feed with a case variant", (t) => {
  const { result, current, after } = simulateRestore(t, {
    arch: "arm64", installer: "Setup-1.9.9-arm64.exe", destination: x64Feed.toUpperCase(),
  })
  assert.equal(after, current)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /release_feed_destination_mismatch/)
})

test("an ARM64 release may still be staged offline under its own name or a scratch name", (t) => {
  for (const destination of [armFeed, "feed.json"]) {
    const { result, after } = simulateRestore(t, {
      arch: "arm64", installer: "Setup-1.9.9-arm64.exe", destination,
    })
    assert.equal(result.status, 0, result.stderr)
    const feed = JSON.parse(after)
    assert.equal(feed.arch, "arm64")
    assert.equal(feed.version, "1.9.9")
    assert.equal(feed.installer.fileName, "Codevalanche-Setup-1.9.9-arm64.exe")
  }
})

test("a legacy x64 receipt cannot rename an ARM64 installer by changing the suffix case", (t) => {
  const { result, current, after } = simulateRestore(t, {
    installer: "Setup-1.9.9-ARM64.EXE", destination: x64Feed,
  })
  assert.equal(after, current)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /release_installer_arch_mismatch/)
})

test("staging a legacy release to its original x64 feed still works", (t) => {
  const { result, after } = simulateRestore(t, {
    installer: "Setup-1.9.9.exe", destination: x64Feed,
  })
  assert.equal(result.status, 0, result.stderr)
  const feed = JSON.parse(after)
  assert.equal(feed.installer.fileName, "Codevalanche-Setup-1.9.9.exe")
  assert.equal(feed.arch, undefined)
})

test("an older ARM64 feed staged offline does not offer a downgrade to a newer installation", async (t) => {
  const { parseCodevalancheDesktopUpdateFeed } = await import("../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts")
  const { selectCodevalancheDesktopUpdateCandidate } = await import("../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts")
  const { result, after } = simulateRestore(t, {
    arch: "arm64", installer: "Setup-1.9.9-arm64.exe", destination: armFeed,
  })
  assert.equal(result.status, 0, result.stderr)
  const parsed = parseCodevalancheDesktopUpdateFeed(JSON.parse(after))
  assert.ok(parsed.ok)
  const select = (currentVersion) => selectCodevalancheDesktopUpdateCandidate({
    feed: parsed.feed, currentVersion, expectedChannel: "stable", signerPins: null,
  })
  assert.equal(select("2.0.0"), null)
  assert.equal(select("1.9.9"), null)
  assert.equal(select("1.9.8")?.fileName, "Codevalanche-Setup-1.9.9-arm64.exe")
})
