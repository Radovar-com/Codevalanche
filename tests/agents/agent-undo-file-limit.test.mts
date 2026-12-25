import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { planCodevalancheStudioUndoRequest } from "../../app/studio/_components/containers/agentChatUndoSelection.ts"
import { CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS } from "../../lib/codevalanche/workspace/operations/undoLimits.ts"

const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")

/** The changed-files card and the plan the engine returns for a turn of `count` files. */
function press(count: number) {
  const paths = Array.from({ length: count }, (_, n) => `many/f${n}.txt`)
  return planCodevalancheStudioUndoRequest({
    card: { workspaceId: "w", conversationId: "c", runId: "many", paths },
    currentWorkspaceId: "w",
    fallbackSnapshotId: "snapshot",
    plan: { mode: "operation", operationRunId: "external_many", operationRevision: "a".repeat(64), affectedPaths: paths },
  })
}

test("the transcript hides Undo above the files one engine transaction takes", async () => {
  // The condition as the transcript passes it to its one changed-files card.
  const timeline = await read("app/studio/_components/CodevalancheStudioChatTimeline.tsx")
  const conditions = [...timeline.matchAll(/<ChangedFilesCard\s+hideUndo=\{([^{}]+)\}/gu)]
  assert.equal(conditions.length, 1)
  assert.equal(timeline.split("<ChangedFilesCard").length, 2)
  const evaluate = new Function("hasJournal", "input", "CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS", `return ${conditions[0][1]}`)
  const hidden = (count: number, hasJournal = false) =>
    evaluate(hasJournal, { changedPaths: Array(count) }, CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS)
  assert.deepEqual([1, 512, 513, 2_000].map((count) => hidden(count)), [false, false, true, true])
  assert.equal(hidden(1, true), true, "a turn with its own journal still hides it")
  // And hiding means there is no button.
  assert.match(await read("app/studio/_components/CodevalancheStudioChangedFilesCard.tsx"),
    /\{!input\.hideUndo \? <Button(?:(?!<\/Button>)[\s\S])*data-testid="codevalanche-changed-files-undo"(?:(?!<\/Button>)[\s\S])*<\/Button> : null\}/u)
})

test("the interface and the project write agree on the limit", async () => {
  const files = await read("desktop/native/rust/codevalanche-projects/src/files.rs")
  assert.equal(Number(files.match(/if normalized\.len\(\) > (\d+) \{/u)?.[1]), CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS)
})

test("an Undo the card still offers is sent whole", () => {
  const attempt = press(CODEVALANCHE_WORKSPACE_UNDO_TRANSACTION_MAX_PATHS)
  assert.equal(attempt.kind === "operation" && attempt.selection.affectedPaths.length, 512)
  assert.deepEqual(press(2_001), { kind: "unavailable", reason: { key: "studio.undo.incompleteFiles" } })
})
