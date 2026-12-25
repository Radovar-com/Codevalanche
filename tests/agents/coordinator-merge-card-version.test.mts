import assert from "node:assert/strict"
import test from "node:test"
import { codevalancheStudioMergeCard, codevalancheStudioMergeNote } from "../../app/studio/_components/codevalancheStudioMergeCardModel.ts"
import { projectAssistantMessageBodyForDisplay } from "../../app/studio/_components/chatMessageMarkdown.ts"
import { codevalancheStudioMissionsEventSentence } from "../../app/studio/_components/codevalancheStudioMissionsEventSentence.ts"
import { readCodevalancheMissionsEvent } from "../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"

test("the owner's choice names the list or the version the card showed", () => {
  assert.equal(codevalancheStudioMergeNote({ state: "held", heldHash: "h1", version: "h1" }), "h1")
  assert.equal(codevalancheStudioMergeNote({ state: "ready", version: "c1", teamRevision: "t1" }), "t1")
  assert.equal(codevalancheStudioMergeNote(null), undefined)
})

test("a team's conflict names the other agent and lets the owner keep one of the two", () => {
  const card = codevalancheStudioMergeCard({ title: "Prices", merge: { state: "waiting", reason: "conflict", teamSize: 2, branch: "b", target: "3f".repeat(20),
    files: ["price.ts"], conflictWith: [{ assignmentId: "a1", title: "Checkout" }] } })
  assert.equal(card?.title?.values?.target, "“Checkout”")
  assert.doesNotMatch(JSON.stringify(card), /3f3f/u)
  assert.deepEqual(card?.actions.map(action => action.taskAction), ["merge_coordinator", "merge_this", "merge_other", "merge_mine"])
})

test("the block an agent writes for the app is not shown in its conversation", () => {
  const block = "```codevalanche-report\n{\"status\": \"done\", \"summary\": \"The total is right.\"}\n```"
  assert.equal(projectAssistantMessageBodyForDisplay(`Fixed it.\n\n${block}\n`), "Fixed it.")
  assert.equal(projectAssistantMessageBodyForDisplay(block), "The total is right.")
  assert.equal(projectAssistantMessageBodyForDisplay("Fixed it.\n\n```codevalanche-report\n{\"sta", { streaming: true }), "Fixed it.")
  assert.equal(projectAssistantMessageBodyForDisplay("```ts\nconst a = 1\n```"), "```ts\nconst a = 1\n```")
  assert.equal(projectAssistantMessageBodyForDisplay(`${block}\n\nMore words.`).trim(), "More words.")
})

test("the chat's line on ready work says it merges by itself only when it does", () => {
  const line = (data: object) => codevalancheStudioMissionsEventSentence(readCodevalancheMissionsEvent("agent-coordination:missions:1",
    "From Prices (cwc_shop), run -:\n\n[codevalanche:missions.mergeReady] " + JSON.stringify({ branch: "b", target: "main", files: [], reason: null, ...data }))!, "Prices", key => key)
  assert.equal(line({ remade: true }), "studio.coordinator.event.mergeReady")
  assert.equal(line({ remade: null }), "studio.coordinator.event.mergeWaitingOther", "it waits for the owner's Merge on its card")
})
