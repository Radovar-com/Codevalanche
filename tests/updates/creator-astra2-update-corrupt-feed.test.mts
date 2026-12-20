import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheDesktopUpdateStatusFromRuntimeInput,
  parseCodevalancheDesktopUpdateFeed,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

for (const filename of ["Setup%ZZ.exe", "Setup%E0%A4.exe"]) {
  test(`malformed filename encoding ${filename} is refused without breaking status recovery`, async () => {
    const feed = {
      version: "2.0.0",
      installer: { url: `https://updates.example.test/${filename}`, sizeBytes: 10 },
    }
    assert.equal(parseCodevalancheDesktopUpdateFeed(feed).ok, false)
    const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
      env: {
        CODEVALANCHE_DESKTOP_CURRENT_VERSION: "1.0.0",
        CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON: JSON.stringify(feed),
      },
    })
    assert.equal(status.available, false)
    assert.equal(status.currentVersion, "1.0.0")
    assert.equal(status.latestVersion, "1.0.0")
  })
}

test("valid escaped installer filename remains available", () => {
  const result = parseCodevalancheDesktopUpdateFeed({
    version: "2.0.0", installer: { url: "https://updates.example.test/Creator%20Setup.exe" },
  })
  assert.equal(result.ok, true)
  if (result.ok) assert.equal(result.feed.fileName, "Creator Setup.exe")
})
