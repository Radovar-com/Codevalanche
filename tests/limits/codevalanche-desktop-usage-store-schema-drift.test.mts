import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  listCodevalancheDesktopConnectionUsage,
  readCodevalancheDesktopUsageSnapshot,
} from "../../lib/desktop/codevalancheDesktopUsageStore.ts"

test("pre-revert codevalanche-local usage rows remain visible under creator-local", (t) => {
  const userData = mkdtempSync(path.join(os.tmpdir(), "codevalanche-legacy-usage-provider-"))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userData }
  writeFileSync(path.join(userData, "usage.json"), `${JSON.stringify({
    "codevalanche-local": {
      providerId: "codevalanche-local",
      fiveHourStatus: "available",
      updatedAt: "2026-08-31T00:00:00.000Z",
    },
    "codevalanche-local@connection_legacy": {
      providerId: "codevalanche-local",
      connectionId: "connection_legacy",
      fiveHourStatus: "available",
      updatedAt: "2026-08-31T00:00:01.000Z",
    },
  }, null, 2)}\n`, "utf8")

  const snapshot = readCodevalancheDesktopUsageSnapshot(env)
  assert.equal(snapshot["codevalanche-local"], undefined)
  assert.equal(snapshot["creator-local"]?.providerId, "creator-local")
  assert.equal(snapshot["creator-local@connection_legacy"]?.providerId, "creator-local")
  assert.equal(
    listCodevalancheDesktopConnectionUsage("creator-local", env).connection_legacy?.fiveHourStatus,
    "available",
  )
})

test("a canonical usage row wins when both provider spellings are present", (t) => {
  const userData = mkdtempSync(path.join(os.tmpdir(), "codevalanche-usage-provider-collision-"))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: userData }
  writeFileSync(path.join(userData, "usage.json"), `${JSON.stringify({
    "creator-local": { providerId: "creator-local", fiveHourStatus: "canonical" },
    "codevalanche-local": { providerId: "codevalanche-local", fiveHourStatus: "legacy" },
  })}\n`, "utf8")

  assert.equal(readCodevalancheDesktopUsageSnapshot(env)["creator-local"]?.fiveHourStatus, "canonical")
})
