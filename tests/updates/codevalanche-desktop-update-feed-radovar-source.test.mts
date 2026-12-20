// S2-UPDATE (3): the update feed and installers of NEW builds come from the
// Radovar-com organization; generator, publisher, checked-in feed fixtures and
// the shell's compiled feed URL all name the same repository; the retired
// personal-account repository appears nowhere.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO as CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO } from "../../scripts/codevalanche-desktop-release-destination.mjs"

const read = (relative: string) => readFileSync(new URL(`../../${relative}`, import.meta.url), "utf8")

test("the public release repository is the Radovar-com one", () => {
  assert.equal(CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO, "Radovar-com/codevalanche-desktop-releases")
})

test("writer and publisher default to the shared identity, not a literal personal repository", () => {
  for (const script of ["scripts/write-codevalanche-desktop-update-feed.mjs", "scripts/publish-codevalanche-desktop-public-release.mjs"]) {
    const source = read(script)
    assert.match(source, /resolveCodevalancheDesktopReleaseRepo\(process\.env\)/u, script)
    assert.doesNotMatch(source, /example-dev\/codevalanche-desktop-releases/u, script)
  }
})

test("the recorded feeds the shell's tests read point at the Radovar-com repository", () => {
  for (const fixture of ["update-feed-dev-unstamped.json", "update-feed-stable-unstamped.json", "update-feed-stable-stamped.json"]) {
    const feed = JSON.parse(read(`desktop/src-tauri/tests/fixtures/${fixture}`))
    assert.equal(feed.releasesUrl, `https://github.com/${CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO}/releases`, fixture)
    assert.ok(String(feed.installer.url).startsWith(`https://github.com/${CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO}/releases/download/`), fixture)
  }
})

test("the shell compiles the Radovar-com stable and dev feeds and no personal-account one", () => {
  const sidecar = read("desktop/src-tauri/src/sidecar.rs").replace(/\r\n/gu, "\n")
  // APP-03: stable (the public default) owns releases/latest; dev moved to its
  // rolling update-feed-dev prerelease.
  const stable = /pub const CODEVALANCHE_STABLE_UPDATE_FEED_URL: &str =\n\s*"([^"]+)";/u.exec(sidecar)?.[1]
  assert.equal(
    stable,
    `https://github.com/${CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO}/releases/latest/download/codevalanche-desktop-update-feed-stable.json`,
  )
  const current = /pub const CODEVALANCHE_DEV_UPDATE_FEED_URL: &str =\n\s*"([^"]+)";/u.exec(sidecar)?.[1]
  assert.equal(
    current,
    `https://github.com/${CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO}/releases/download/update-feed-dev/codevalanche-desktop-update-feed-dev.json`,
  )
  assert.doesNotMatch(sidecar, /example-dev/u)
  // Only the channel's own compiled constant is projected into the sidecar
  // environment, chosen by the stamped build channel.
  assert.match(sidecar, /Some\("stable"\) => Some\(CODEVALANCHE_STABLE_UPDATE_FEED_URL\),\n\s*Some\("dev"\) => Some\(CODEVALANCHE_DEV_UPDATE_FEED_URL\),\n\s*_ => None,/u)
  assert.match(sidecar, /env\.insert\("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL"\.into\(\), feed_url\.into\(\)\);/u)
})
