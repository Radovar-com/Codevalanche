import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioMergeCard, codevalancheStudioMergeSentence } from "../../app/studio/_components/codevalancheStudioMergeCardModel.ts"
import { codevalancheStudioAgentCopySource } from "../../app/studio/_components/codevalancheStudioAgentCopySource.ts"
import { isProjectSidebarOwnCopy } from "../../app/studio/_components/codevalancheStudioProjectSidebarGroupsModel.ts"

// Seen in the real app on 23 Dec 2026: "branch projects/worker-92ceb9c280e9385d5058 was merged into main" in the
// chat, and "e4eb6778a6bf" under every agent in the list. Names the app made for itself are not words for a reader.
const APP = "projects/worker-92ceb9c280e9385d5058"

test("a merge of an agent's own copy speaks of its work, not of the branch the app named", () => {
  const lines = (merge: object) => { const card = codevalancheStudioMergeCard({ title: "T", merge } as never); return [card?.title?.key, ...card?.lines.map(line => line.key) ?? []].filter(Boolean) }
  assert.deepEqual(lines({ state: "delivered", branch: APP, target: "main", undo: { offered: true } }), ["studio.coordinator.band.mergedCopy"])
  assert.deepEqual(lines({ state: "undone", branch: `radu/${APP}`, target: "main" }), ["studio.coordinator.band.mergeUndoneCopy"])
  assert.deepEqual(lines({ state: "declined", branch: APP, target: "main" }), ["studio.coordinator.mergeCard.declinedCopy"])
  assert.equal(lines({ state: "conflict", branch: APP, target: "main" })[0], "studio.coordinator.merge.conflictTitleCopy")
})

test("a branch the owner named is still shown by its name", () => {
  for (const branch of ["feature/login", "projects/worker-card", `${APP}/x`, "", null]) assert.equal(codevalancheStudioMergeSentence("merged", branch), "merged")
  assert.equal(codevalancheStudioMergeSentence("merged", APP), "mergedCopy")
})

test("only the app's own copies lose their folder name in the list", () => {
  // The same card names the branch once the app was closed and opened again.
  assert.equal(isProjectSidebarOwnCopy(APP), true)
  assert.equal(isProjectSidebarOwnCopy("feature/login"), false)
  assert.equal(isProjectSidebarOwnCopy("C:\\Users\\x\\AppData\\live\\worktrees\\ddbe3170b7b1\\e4eb6778a6bf"), true)
  assert.equal(isProjectSidebarOwnCopy("/home/x/live/worktrees/ddbe3170b7b1/e4eb6778a6bf/"), true)
  for (const path of ["D:\\munca\\atelier-nord", "/home/x/worktrees/login", "D:\\e4eb6778a6bf"]) assert.equal(isProjectSidebarOwnCopy(path), false)
})

test("where an agent's copy came from names its branch; the path and the commit are in the tooltip", () => {
  const line = codevalancheStudioAgentCopySource({ mode: "commit", repository: "E:\\munca\\atelier-nord", branch: "main", commit: "17ef1d0e88241234", hasLocalChanges: true } as never)
  assert.equal(line?.branch, "main")
  assert.equal(line?.full, "E:\\munca\\atelier-nord · main · 17ef1d0e8824")
})
