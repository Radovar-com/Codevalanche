// R4 (1.1.69.8): "Turn history unavailable" on Creator after the install restart. A journal whose host is not bound
// yet (503) or busy saving a large folder (409) is not ready, not broken: the row asks again quietly for a while.
import assert from "node:assert/strict"
import { test } from "node:test"
import { AgentTurnJournalNotReady, readAgentTurnJournal } from "../../app/studio/_components/agentTurnJournalClient.ts"

const answer = (status: number) => async () => new Response(JSON.stringify({ ok: false }), { status })

test("n10_r4_08 a journal not ready yet is told apart from one that cannot be read", async () => {
  await assert.rejects(readAgentTurnJournal("w", "r", answer(503)), (error: unknown) => error instanceof AgentTurnJournalNotReady)
  await assert.rejects(readAgentTurnJournal("w", "r", answer(409)), (error: unknown) => error instanceof AgentTurnJournalNotReady)
  await assert.rejects(readAgentTurnJournal("w", "r", answer(404)), (error: unknown) => error instanceof Error && !(error instanceof AgentTurnJournalNotReady))
})
