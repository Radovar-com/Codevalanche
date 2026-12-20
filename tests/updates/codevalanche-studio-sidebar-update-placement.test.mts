import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

test("desktop update stays above the account row in the sidebar and navigation rail", () => {
  const titleBarSource = readFileSync(
    path.join(process.cwd(), "app", "studio", "_components", "CodevalancheStudioDesktopTitleBar.tsx"),
    "utf8",
  )
  const accountMenuSource = readFileSync(
    path.join(process.cwd(), "app", "studio", "_components", "CodevalancheStudioSidebarAccountMenu.tsx"),
    "utf8",
  )

  assert.doesNotMatch(titleBarSource, /<CodevalancheStudioDesktopUpdateButton\s*\/>/)
  assert.match(accountMenuSource, /!input\.navigationRail && <CodevalancheStudioSidebarUpdateNotice\s*\/>/)
  assert.match(
    accountMenuSource,
    // One scale (16 Nov 2026): the account row's side inset is the 4 step (was px-0.5, 2).
    /input\.navigationRail && <CodevalancheStudioSidebarUpdateNotice placement="compact-rail" \/>\}[\s\S]*?<div className=\{cn\("flex min-w-0 items-center gap-1 px-1 py-1"/,
  )
})
