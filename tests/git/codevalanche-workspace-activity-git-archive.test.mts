import assert from "node:assert/strict"
import { access } from "node:fs/promises"
import path from "node:path"
import test from "node:test"

test("the product Activity Git contract has no executable exports", async () => {
  const contract = await import("../../lib/codevalanche/workspace/workspaceActivityGit.ts")
  assert.deepEqual(Object.keys(contract), [])
})

test("the Node Activity Git settings dependencies live in the archive", async () => {
  const root = new URL("../../", import.meta.url)
  const archive = new URL("compat/motor-node/workspace-activity-git/", root)
  const legacyPaths = [
    "lib/codevalanche/workspace/workspaceGitSettings.ts",
    "lib/desktop/codevalancheDesktopSettingsApiContract.ts",
    "lib/desktop/codevalancheDesktopWorkbenchPreferences.ts",
  ]
  for (const legacyPath of legacyPaths) {
    await assert.rejects(access(new URL(legacyPath, root)), { code: "ENOENT" })
    await access(new URL(path.basename(legacyPath, ".ts") + ".mts", archive))
  }
})

test("the Node-only Activity Git suite is archived with its implementation", async () => {
  const filename = "codevalanche-workspace-activity-git.test.mts"
  await assert.rejects(access(new URL(filename, import.meta.url)), { code: "ENOENT" })
  await access(new URL(`../../compat/motor-node/workspace-activity-git/${filename}`, import.meta.url))
})
