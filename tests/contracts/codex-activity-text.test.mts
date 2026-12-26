import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  classifyCodexItemActivity,
  readCodexPlanStepsFromItem,
} from "../../lib/desktop/codexCliRunNotificationProjection.ts"

type Row = { field: "title" | "target" | "toolName"; prefix: number; suffix: string; kept: string }

const rows: Row[] = JSON.parse(readFileSync(new URL("./codex-activity-text.json", import.meta.url), "utf8"))
for (const row of rows) {
  test(`Codex preserves complete code points in ${row.field} after ${row.prefix} units before ${row.suffix}`, () => {
    const prefix = "a".repeat(row.prefix)
    const input = prefix + row.suffix
    const result = row.field === "title"
      ? readCodexPlanStepsFromItem("plan", { plan: [{ step: input }] })?.[0]?.title
      : row.field === "target"
        ? classifyCodexItemActivity("filechange", { path: input })?.target
        : classifyCodexItemActivity("mcptoolcall", { tool: input })?.toolName
    assert.equal(result, prefix + row.kept)
  })
}
