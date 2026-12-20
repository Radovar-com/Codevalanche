import assert from "node:assert/strict"
import test from "node:test"

import { codevalancheStudioUnofferedPaneKinds, isCodevalancheStudioSideChatOffered } from "../../app/studio/_components/codevalancheStudioSideChatAvailability.ts"
import { projectCodevalancheStudioPeerMessagePresentation as present, readCodevalancheMissionsEvent } from "../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"

// Maintainer, 13 Nov 2026: no side chat on a project's Coordinator; simple chats and task conversations keep it.
test("side chat is offered on a plain chat and a task conversation, not on the Coordinator", () => {
  assert.equal(isCodevalancheStudioSideChatOffered({ coordinatorIntent: { admittedRunId: null } }), false)
  assert.deepEqual(codevalancheStudioUnofferedPaneKinds({ coordinatorIntent: { admittedRunId: "run_1" } }), ["chat"])
  assert.equal(isCodevalancheStudioSideChatOffered({}), true, "plain chat or task")
  assert.equal(isCodevalancheStudioSideChatOffered(null), true, "a New task")
  assert.deepEqual(codevalancheStudioUnofferedPaneKinds({}), [])
})

// A copy gives its rows new ids (fork-<copy>-<index>-<n>): the raw ledger header and
// "[codevalanche:missions.…]" marker must still read as the source shows them.
test("a copied coordination row reads like the original: no raw header, no raw marker", () => {
  const forkId = "fork-cwc_copy-3-17"
  const ownerWrote = "From MOB Night B — Sheet viewport (cwc_idem_42), run none:\n\n[codevalanche:missions.ownerWrote]"
  assert.deepEqual(readCodevalancheMissionsEvent(forkId, ownerWrote), { key: "ownerWrote", agentConversationId: "cwc_idem_42", agentTitle: "MOB Night B — Sheet viewport" })
  assert.deepEqual(readCodevalancheMissionsEvent(`message:${forkId}`, ownerWrote)?.key, "ownerWrote")

  const peer = present(forkId, "From MOB Night B — Sheet viewport (cwc_idem_42), run none:\n\nThe sheet fits now.")
  assert.equal(peer?.originLabel, "From MOB Night B — Sheet viewport")
  assert.equal(peer?.body, "The sheet fits now.")
  assert.equal(peer?.direction, "received")
  assert.equal(present(forkId, "To Builder (cwc_b), run run_9:\n\nPlease check.")?.direction, "sent")
  const marker = present(forkId, "From Builder (cwc_b), run none:\n\n[codevalanche:missions.agentFinished]")
  assert.ok(marker && !marker.body.includes("[codevalanche:"), JSON.stringify(marker))

  // Ordinary copied words stay as written.
  assert.equal(present(forkId, "Please fix the login page."), null)
  assert.equal(readCodevalancheMissionsEvent(forkId, "Please fix the login page."), null)
  // An ordinary (not copied) row is still never read by its wording.
  assert.equal(present("cwm_user_1", ownerWrote), null)
  assert.equal(readCodevalancheMissionsEvent("cwm_user_1", ownerWrote), null)
})
