import assert from "node:assert/strict"
import test from "node:test"
import { windowsFeedEnvironment } from "../_helpers/windowsFeedEnvironment.mjs"
import { readFileSync } from "node:fs"
import {
  codevalancheDesktopChannelFeedUrl,
  codevalancheDesktopPublicInstallerAssetName,
} from "../../scripts/codevalanche-desktop-release-destination.mjs"

test("the native shell fetches distinct stable and dev feeds for each Windows architecture", () => {
  const shell = readFileSync("desktop/src-tauri/src/sidecar.rs", "utf8")
  for (const channel of ["stable", "dev"]) {
    const repo = "Radovar-com/codevalanche-desktop-releases"
    const x64 = codevalancheDesktopChannelFeedUrl(repo, channel, "x64")
    const arm = codevalancheDesktopChannelFeedUrl(repo, channel, "arm64")
    assert.equal(x64, codevalancheDesktopChannelFeedUrl(repo, channel))
    assert.equal(arm, x64.replace(/\.json$/, "-arm64.json"))
    for (const url of [arm, x64]) assert.ok(shell.includes(url), url)
  }
  assert.throws(() => codevalancheDesktopChannelFeedUrl("org/app", "dev", "ia32"))
})

test("stable Windows artifacts can coexist on one release", () => {
  const name = (arch) => codevalancheDesktopPublicInstallerAssetName({ channel: "stable", version: "1.2.3", arch })
  assert.equal(name("x64"), "Codevalanche-Setup-1.2.3.exe")
  assert.equal(name("arm64"), "Codevalanche-Setup-1.2.3-arm64.exe")
})

test("Windows feed writers use only the fixture directory and the system root from the caller", t => {
  t.mock.property(process, "env", {
    SYSTEMROOT: "system", TEMP: "outside", TMP: "outside", TMPDIR: "outside",
    CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: "outside", NODE_OPTIONS: "unrelated",
  })
  const expected = {
    SystemRoot: "system", TEMP: "fixture", TMP: "fixture", TMPDIR: "fixture",
    CODEVALANCHE_DESKTOP_DIST_DIR: "fixture",
  }
  assert.deepEqual(windowsFeedEnvironment("fixture"), expected)
  assert.deepEqual(windowsFeedEnvironment("fixture", "destination"), {
    ...expected, CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: "destination",
  })
})

test("the feed writer binds a native ARM64 receipt to its own file and rejects a swapped receipt", async (t) => {
  const { spawnSync } = await import("node:child_process")
  const { mkdtempSync, writeFileSync, rmSync, existsSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { tmpdir } = await import("node:os")
  const dir = mkdtempSync(join(tmpdir(), "arm-feed-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manifest = {
    version: "1.2.3", commit: "a".repeat(40), channel: "stable", arch: "arm64",
    installer: { fileName: "Setup-1.2.3-arm64.exe", sizeBytes: 123, sha512: Buffer.alloc(64, 1).toString("base64") },
  }
  writeFileSync(join(dir, "creator-desktop-update-manifest.json"), JSON.stringify(manifest))
  function generate(arch) {
    writeFileSync(join(dir, "codevalanche-desktop-tauri-build-receipt.json"), JSON.stringify({
      ...manifest, arch, schema: "codevalanche.desktop.tauri-build-receipt@1", shell: "tauri",
      rehearsal: false, releaseBindable: true,
    }))
    return spawnSync(process.execPath, ["scripts/write-codevalanche-desktop-update-feed.mjs"], {
      env: windowsFeedEnvironment(dir),
      encoding: "utf8", windowsHide: true,
    })
  }
  const result = generate("arm64")
  assert.equal(result.status, 0, result.stderr)
  const feed = JSON.parse(readFileSync(join(dir, "codevalanche-desktop-update-feed-stable-arm64.json")))
  assert.equal(feed.arch, "arm64")
  assert.ok(feed.installer.url.endsWith("/Codevalanche-Setup-1.2.3-arm64.exe"))
  assert.equal(feed.installer.sha512, manifest.installer.sha512)
  assert.ok(!existsSync(join(dir, "codevalanche-desktop-update-feed-stable.json")))
  assert.match(generate("x64").stderr, /release_installer_arch_mismatch/)
})
