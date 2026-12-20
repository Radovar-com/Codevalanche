import assert from "node:assert/strict"
import test from "node:test"
import { projectCodevalancheStudioPeerWokenTurnPresentation as presentWoken, projectCodevalancheStudioQueuedAppPromptPresentation as presentQueued } from "../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"

// ui-1145 (owner screenshots, 9 Nov 2026 16:19Z): the app's wake to the
// Coordinator was drawn as the owner's own bubble, raw ids and envelope included.
// Exactly what codevalanche-missions writes (text::owner_clock + wake_prompt_for + WAKE_TRAILER).
const wake = [
  "The owner wrote just now; you have sent 1 message since.",
  "",
  "Codevalanche: a message from the conversation \"Luna - citește proiectul\" (codevalanche://conversation/cwc_idem_868745b4671432819a1ccb3f6fe68e170dde8f3938107f75).",
  "",
  "Agent \"Luna - citește proiectul\" (id agent_e2948e118af5ea0072ed8555, codevalanche://conversation/cwc_idem_868745b4671432819a1ccb3f6fe68e170dde8f3938107f75; name it to the owner as [Luna - citește proiectul](#agent-cwc_idem_868745b4671432819a1ccb3f6fe68e170dde8f3938107f75)) is waiting for the owner (an approval or a question in its conversation).",
  "",
  "This message is from the app, not the owner. Tell the owner in one or two sentences what changed, then decide the next step: answer, send a follow-up (missions_message_agent) or start new agents (missions_start_agents). Never invent results.",
].join("\n")

test("the Coordinator's wake from the app is one quiet line naming the agent, never the owner's bubble", () => {
  const shown = presentWoken("user", wake)
  assert.ok(shown, "recognised as the app's own note")
  assert.equal(shown.peerConversationId, "cwc_idem_868745b4671432819a1ccb3f6fe68e170dde8f3938107f75")
  assert.match(shown.body, /Luna - citește proiectul/u)
  assert.doesNotMatch(shown.body, /cwc_|agent_e29|codevalanche:\/\/|missions_|owner/u, "no ids or instructions for the model")
  assert.ok(presentQueued(wake), "the same while still queued")
})

test("the watch trailer and an owner's own message quoting the words are told apart", () => {
  const watch = wake.replace(/This message is from the app[\s\S]*$/u, "This message is from the app, not the owner. Tell the owner in one or two sentences what you noticed, naming each conversation with its link. Do not start agents, message conversations or change files unless the owner asks. Never invent results.")
  assert.ok(presentWoken("user", watch))
  assert.equal(presentWoken("user", "Codevalanche: a message from the conversation \"X\" (codevalanche://conversation/cwc_1). why does it say this?"), null, "no app sentence: the owner's words")
  assert.equal(presentWoken("user", "This message is from the app, not the owner."), null, "no heading: shown as written")
  assert.equal(presentWoken("assistant", wake), null)
})
