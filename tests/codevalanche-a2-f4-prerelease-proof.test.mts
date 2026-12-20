import assert from "node:assert/strict"
import test from "node:test"
import { compareCodevalancheDesktopVersions as compare, buildCodevalancheDesktopUpdateStatus } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

test("A2-F4: the final release supersedes its prerelease and cannot be downgraded to it", () => {
  assert.equal(compare("1.1.0-rc.1", "1.1.0"), 1)
  assert.equal(compare("1.1.0", "1.1.0-rc.1"), -1)
  const status = buildCodevalancheDesktopUpdateStatus({ currentVersion: "1.1.0-rc.1", latestVersion: "1.1.0" })
  assert.equal(status.available, true)
})

test("A2-F4: prerelease identifiers follow numeric and lexical precedence", () => {
  const ordered = ["1.1.0-alpha", "1.1.0-alpha.1", "1.1.0-alpha.beta", "1.1.0-beta", "1.1.0-beta.2", "1.1.0-beta.11", "1.1.0-rc.1", "1.1.0-rc.2", "1.1.0-rc.10", "1.1.0"]
  for (let index = 1; index < ordered.length; index++) {
    assert.equal(compare(ordered[index - 1], ordered[index]), 1, ordered[index])
    assert.equal(compare(ordered[index], ordered[index - 1]), -1, ordered[index - 1])
  }
  assert.equal(compare("1.1.0-9007199254740992", "1.1.0-9007199254740993"), 1)
  assert.equal(compare("1.1.0-rc.1", "1.1.1-alpha"), 1)
  assert.equal(compare("1.1.0-rc.1", "1.1.0-rc.1-stable-0123456789ab"), 1, "an artifact-looking suffix inside a genuine prerelease remains meaningful")
})

test("A2-F4: build metadata and known packaged artifact labels do not change release ordering", () => {
  assert.equal(compare("1.1.0+build.12", "1.1.0+build.99"), 0)
  assert.equal(compare("v1.1.0-rc.1+build.12", "1.1.0-rc.1+other.99"), 0)
  for (const channel of ["stable", "test", "dev"]) {
    assert.equal(compare(`1.1.0-${channel}-0123456789ab`, "1.1.0"), 0)
    assert.equal(compare("1.1.0-rc.1", `1.1.0-${channel}-0123456789ab`), 1)
  }
})
