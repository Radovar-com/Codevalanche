import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("Studio refreshes executable models immediately after Desktop settings change", async () => {
  const source = await readFile(
    new URL("../../app/studio/_components/containers/useAgentChatModelCatalog.ts", import.meta.url),
    "utf8",
  )

  assert.match(
    source,
    /window\.addEventListener\("codevalanche-desktop-settings-changed", reloadDesktopModels\)/,
  )
  assert.match(
    source,
    /window\.removeEventListener\("codevalanche-desktop-settings-changed", reloadDesktopModels\)/,
  )
})
