import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { projectCodevalancheStudioPeerMessagePresentation as present, projectCodevalancheStudioPeerWokenTurnPresentation as presentWoken } from "../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts"
import { formatCodevalanchePeerMessageTurnHeading } from "../../lib/agent/codevalanchePeerMessageTurn.ts"

test("persisted peer delivery shows source title and only the message body", () => {
  const storedBody = "From QA PEER E (cwc_source_42), run run_123:\n\nThe verification is done.\nNext step is ready."
  const expected = { originLabel: "From QA PEER E", body: "The verification is done.\nNext step is ready.", peerConversationId: "cwc_source_42", peerTitle: "QA PEER E", direction: "received" }
  assert.deepEqual(present("agent-coordination:cacc_1", storedBody), expected)
  assert.deepEqual(present("message:agent-coordination:cacc_1", storedBody), expected)
  assert.match(storedBody, /cwc_source_42/u)
  assert.deepEqual(present("agent-coordination:cacc_2", "From General (default), run cwal_sender:\n\nPlease verify."), {
    originLabel: "From General",
    body: "Please verify.",
    peerConversationId: "default",
    peerTitle: "General",
    direction: "received",
  })
})

test("malformed peer header stays visible in full", () => {
  assert.equal(present("agent-coordination:cacc_1", "From QA PEER E, run run_123:\n\nReply"), null)
  assert.equal(present("agent-coordination:cacc_1", "From QA PEER E (cwc_source_42), run run_123:\nReply"), null)
  assert.equal(present("agent-coordination:cacc_1", "From QA PEER E (cwc_source_42), run run_123:\n\n"), null)
})

test("ordinary transcript messages are never reformatted by their wording", () => {
  const body = "From QA PEER E (cwc_source_42), run run_123:\n\nReply"
  assert.equal(present("message:desktop-run-assistant:run_1", body), null)
  assert.equal(present("desktop-assistant-d1", body), null)
})

test("untrusted source title remains plain text for the React origin label", () => {
  const title = '<img src=x onerror="alert(1)">'
  const presentation = present("agent-coordination:cacc_1", `From ${title} (cwc_source_42), run run_123:\n\nReply`)
  assert.deepEqual(presentation, {
    originLabel: `From ${title}`,
    body: "Reply",
    peerConversationId: "cwc_source_42",
    peerTitle: title,
    direction: "received",
  })
  const html = renderToStaticMarkup(createElement("p", null, presentation?.originLabel))
  assert.ok(html.includes("&lt;img"), html)
  assert.ok(!html.includes("<img"), html)
})

test("the sender's own chat shows the same message as To <title> (30 Oct 2026)", () => {
  assert.deepEqual(present("agent-coordination:sent:cacc_1", "To Fix the slider (cwc_worker_1), run run_9:\n\nUse the new token."), {
    originLabel: "To Fix the slider", body: "Use the new token.", peerConversationId: "cwc_worker_1", peerTitle: "Fix the slider", direction: "sent",
  })
  // A sent line never reads a received header, nor the reverse.
  assert.equal(present("agent-coordination:sent:cacc_1", "From Fix the slider (cwc_worker_1), run run_9:\n\nx"), null)
  assert.equal(present("agent-coordination:cacc_1", "To Fix the slider (cwc_worker_1), run run_9:\n\nx"), null)
})

test("a turn a message woke opens with who woke it, not the envelope", () => {
  const prompt = `${formatCodevalanchePeerMessageTurnHeading({ fromTitle: "Coordinator", fromConversationId: "cwc_coord" })}\n<<<CODEVALANCHE_UNTRUSTED_DATA id=0123456789abcdef source="x">>>\nhi\n<<<END_CODEVALANCHE_UNTRUSTED_DATA id=0123456789abcdef>>>`
  assert.deepEqual(presentWoken("user", prompt), {
    originLabel: "Message from Coordinator", body: "Started to handle the message from Coordinator.", peerConversationId: "cwc_coord",
  })
  assert.equal(presentWoken("assistant", prompt), null)
  assert.equal(presentWoken("user", "Fix the slider"), null)
})

test("a coordinator turn carrying workers' results never shows its JSON", async () => {
  const { projectCodevalancheStudioProjectsOutcomeTurnPresentation: presentResults } = await import("../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts")
  const line = (id: string) => JSON.stringify({ origin: "projects_outcome", eventId: id, threadId: "t", outcome: "completed", result: { kind: "available", resultRef: "r" } })
  assert.deepEqual(presentResults("user", `${line("a")}\n${line("b")}`), { originLabel: "Results from agents", body: "Finished: 2. Their answers are above." })
  assert.equal(presentResults("user", `${line("a")}\nplease also check`), null, "anything the person wrote stays visible")
  assert.equal(presentResults("assistant", line("a")), null)
  assert.equal(presentResults("user", '{"origin":"projects_context"}'), null)
  // The installed app's turn: the outcome lines, then the agent's context in its own block. The person reads the count only.
  const withContext = `${line("a")}\n${line("b")}\n\n<projects_context>\n{"origin":"projects_context","segments":{}}\n</projects_context>`
  assert.deepEqual(presentResults("user", withContext), { originLabel: "Results from agents", body: "Finished: 2. Their answers are above." })
  assert.equal(presentResults("user", `${line("a")}\nplease also check\n\n<projects_context>\n{}\n</projects_context>`), null, "words the person wrote stay visible")
})

test("a Projects v2 status code shows in the reader's language, an agent's own words stay as written", () => {
  const row = (body: string) => present("agent-coordination:missions:0123456789abcdef0123456789abcdef", `From Fix the slider (cwc_worker_1), run run_missions_1:\n\n${body}`)
  assert.equal(row("[codevalanche:missions.agentNeedsYou]")?.body, "Still silent after a nudge and a restart. Waiting on you.")
  assert.equal(row("[codevalanche:missions.agentFinished]")?.body, "Finished without a written answer.")
  assert.equal(row("[codevalanche:missions.agentWaiting]")?.peerConversationId, "cwc_worker_1")
  // Only a body that is exactly one known code is translated.
  assert.equal(row("[codevalanche:missions.agentUnknown]")?.body, "[codevalanche:missions.agentUnknown]")
  assert.equal(row("Done. [codevalanche:missions.agentStopped]")?.body, "Done. [codevalanche:missions.agentStopped]")
})

// n10 E1 (Maintainer 15 Nov: no new cards): the Coordinator stopped on its plan's limit is one row, in the reader's language.
test("the coordinator's plan limit is one translated row, not a card", async () => {
  const { readCodevalancheMissionsEvent } = await import("../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts")
  const stored = "From Coordinator (cwc_coord), run run_coord_1:\n\n[codevalanche:missions.coordinatorPlanLimit]"
  const row = present("agent-coordination:missions:0123456789abcdef0123456789abcdef", stored)
  assert.equal(row?.body, "Reached its plan limit. The agents keep working and their news waits. Wait for the reset, or choose another model in this conversation.")
  assert.deepEqual(readCodevalancheMissionsEvent("agent-coordination:missions:0123456789abcdef0123456789abcdef", stored),
    { key: "coordinatorPlanLimit", agentConversationId: "cwc_coord", agentTitle: "Coordinator" })
})

// n10 E1 T3 (Sol row 59): an agent's CLI wrote an error after its answer: one translated row, the answer stands.
test("a late error from an agent's tool is one translated row about that agent", async () => {
  const { readCodevalancheMissionsEvent } = await import("../../app/studio/_components/codevalancheStudioPeerMessagePresentation.ts")
  const stored = "From Fix the slider (cwc_worker_1), run run_w_1:\n\n[codevalanche:missions.agentLateDiagnostic]"
  const row = present("agent-coordination:missions:0123456789abcdef0123456789abcdef", stored)
  assert.equal(row?.body, "Its tool reported an error after it answered. The answer is unchanged and nothing was restarted.")
  assert.deepEqual(readCodevalancheMissionsEvent("agent-coordination:missions:0123456789abcdef0123456789abcdef", stored),
    { key: "agentLateDiagnostic", agentConversationId: "cwc_worker_1", agentTitle: "Fix the slider" })
})

test("the owner's sidebar actions and agent → agent messages show in the coordinator's chat (SPEC-SINCRONIZARE)", () => {
  const row = (body: string) => present("agent-coordination:missions:0123456789abcdef0123456789abcdef", `From Fix the slider (cwc_worker_1), run none:\n\n${body}`)
  assert.equal(row("[codevalanche:missions.ownerClosed]")?.body, "You closed it.")
  assert.equal(row("[codevalanche:missions.ownerRenamed]")?.body, "You renamed it.")
  assert.equal(row("[codevalanche:missions.ownerWrote]")?.body, "You wrote to it directly.")
  const peer = row("[codevalanche:missions.toAgent] Login page\n\nThe API moved to /v2.\n[codevalanche:missions.agentStopped]")
  assert.equal(peer?.originLabel, "From Fix the slider")
  assert.equal(peer?.body, "To Login page:\n\nThe API moved to /v2.\n[codevalanche:missions.agentStopped]", "the agent's own words stay as written")
})
