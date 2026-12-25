import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { carryCodevalancheStudioNewTaskDraft } = await import("../../app/studio/_components/codevalancheStudioNewTaskDraftCarry.ts")
const { writeCodevalancheStudioProjectFolders } = await import("../../app/studio/_components/codevalancheStudioProjectFolders.ts")

function withProjectFolders(folders: Record<string, string[]>) {
  const rows = new Map<string, string>()
  const localStorage = { getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value) } }
  const window = Object.assign(new EventTarget(), { localStorage })
  Object.defineProperty(globalThis, "window", { configurable: true, value: window })
  for (const [workspaceId, list] of Object.entries(folders)) assert.equal(writeCodevalancheStudioProjectFolders(workspaceId, list), true)
}

function carry(additionalFolderPaths: string[], carryEmptyFolders?: boolean) {
  const written: (string[] | undefined)[] = []
  const result = carryCodevalancheStudioNewTaskDraft({
    subject: { tenantId: "tenant", userId: "user" }, sourceWorkspaceId: "A", targetWorkspaceId: "B",
    conversationId: "draft-new", body: "Check", references: [], pendingAttachmentCount: 0, carryEmptyFolders,
    executionContext: { additionalFolderPaths, environment: null },
  }, {
    readTarget: () => null,
    write: (_, __, ___, draft) => { written.push(draft.executionContext?.additionalFolderPaths) },
    clear: () => {},
  })
  assert.equal(result, "carried")
  return written
}

test("a task moved from project A to project B does not take A's project folders along", t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  withProjectFolders({ A: ["C:/clients/a-private"], B: ["C:/b-assets"] })
  assert.deepEqual(carry(["C:/clients/a-private"]), [undefined], "B's draft chooses nothing, so B's own folders apply")
})

test("a folder the person added to the task itself still moves with it", t => {
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  withProjectFolders({ A: ["C:/clients/a-private"] })
  assert.deepEqual(carry(["C:/clients/a-private", "D:/chosen"]), [["D:/chosen"]])
  assert.deepEqual(carry(["C:/clients/a-private"], true), [["C:/clients/a-private"]], "an explicit folder choice is kept whole")
})
