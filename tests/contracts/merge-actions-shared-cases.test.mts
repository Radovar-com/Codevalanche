import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { codevalancheStudioMergeCard } from "../../app/studio/_components/codevalancheStudioMergeCardModel.ts"

// The card and the engine offer the owner the same choices for a merge. The
// engine answers these cases in codevalanche-missions/src/merge/line_tests.rs.
type Merge = NonNullable<Parameters<typeof codevalancheStudioMergeCard>[0]["merge"]>
const cases = JSON.parse(
  readFileSync(new URL("../fixtures/contracts/merge-actions-shared-cases.json", import.meta.url), "utf8"),
) as { name: string; merge: Merge; actions: string[] }[]

for (const { name, merge, actions } of cases) {
  test(`merge: ${name}`, () => {
    const card = codevalancheStudioMergeCard({ title: "Task", merge })
    assert.deepEqual(card?.actions.map(action => action.taskAction), actions)
  })
}
