/**
 * Owner, 11 Oct 2026: a Codex subagent's detail is its TRANSCRIPT, live too --
 * as Claude Code's already is. The journal is the one the engine keeps of a
 * recorded run (`tests/agents/fn3a-codex-subagent.rs` replays the run and
 * expects these same lines); here the turn's steps fold and the subagent
 * transcript fold read it.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { foldCodevalancheAgentRunSteps } = await import("../../lib/agent/codevalancheAgentRunSteps.ts")
const {
  createCodevalancheAgentSubagentTranscriptFold,
  foldCodevalancheAgentSubagentSummaries,
  foldCodevalancheAgentSubagentTranscript,
} = await import("../../lib/agent/codevalancheAgentSubagentTranscripts.ts")

const { journal } = JSON.parse(readFileSync(new URL("../fixtures/fn3-agent-runtime/codex-delegated-agent.json", import.meta.url), "utf8")) as { journal: CodevalancheAgentEvent[] }
const CHILD = "thread_child_ada"
const CHILD_ANSWER = "child-only-answer: the refresh path resets the discount."

test("the parent turn's steps and words stay the parent's; the subagent's are its transcript", () => {
  const turn = foldCodevalancheAgentRunSteps(journal)
  assert.ok(turn.steps.every((step) => !step.id.includes("cmd_child_1")), "the subagent's command is not a step of the turn")
  assert.ok(turn.narration.every((item) => !item.text.includes("child-only")), "the subagent's words are not the turn's")
  // The parent's last message is its answer (not narration); a subagent message that leaked would be narration.
  assert.deepEqual(turn.narration.map((item) => item.text), [])
  assert.deepEqual(turn.steps.map((step) => [step.id, step.kind]), [[`subagent:${CHILD}`, "subagent"]], "the turn's one row for Ada, as before")

  const transcript = foldCodevalancheAgentSubagentTranscript(journal, CHILD)
  assert.ok(transcript)
  assert.equal(transcript.source, "codex")
  assert.equal(transcript.label, "Ada", "the name its thread was given")
  assert.equal(transcript.role, "explorer")
  assert.equal(transcript.prompt, "Find why the discount disappears in src/")
  assert.equal(transcript.status, "finished")
  assert.equal(transcript.report, CHILD_ANSWER)
  assert.equal(transcript.tokens, 5300)
  assert.equal(transcript.tokensEstimated, false, "Codex's own count for its thread")
  assert.equal(transcript.durationMs, 4200, "its turns' own durations")
  assert.ok(transcript.steps, "a Codex agent now has steps")
  assert.deepEqual(transcript.steps.steps.map((step) => [step.id, step.status]), [["codex:cmd_child_1", "done"]])
  assert.ok(!JSON.stringify(transcript).includes("sk-proj-"))
  assert.deepEqual(transcript.steps.narration.map((item) => item.text), [], "its last words are its report, not repeated")

  const summaries = foldCodevalancheAgentSubagentSummaries(journal)
  assert.deepEqual(summaries.map(({ childId, source, label, role, status, tokens, tokensEstimated, durationMs }) => ({ childId, source, label, role, status, tokens, tokensEstimated, durationMs })), [
    { childId: CHILD, source: "codex", label: "Ada", role: "explorer", status: "finished", tokens: 5300, tokensEstimated: false, durationMs: 4200 },
  ])
})

test("an active Codex agent's transcript grows live, event by event", () => {
  const fold = createCodevalancheAgentSubagentTranscriptFold()
  // Until its command runs; then the command's end and its size.
  const [started, ended, size] = [journal.slice(0, 10), journal[10]!, journal[12]!]
  for (const event of started) fold.accept(event)
  const working = fold.get(CHILD)
  assert.ok(working)
  assert.equal(working.status, "working")
  assert.deepEqual(working.steps?.steps.map((step) => [step.id, step.status]), [["codex:cmd_child_1", "running"]], "its running command, before it ends")
  assert.equal(working.tokens, null, "no size until Codex reports one")
  assert.equal(fold.get(CHILD), working, "unchanged: the same object")

  const version = fold.version
  for (const event of [ended, size]) fold.accept(event)
  assert.ok(fold.version > version)
  const later = fold.get(CHILD)
  assert.notEqual(later, working)
  assert.deepEqual(later?.steps?.steps.map((step) => [step.id, step.status]), [["codex:cmd_child_1", "done"]])
  assert.equal(later?.tokens, 5300)
  assert.equal(later?.status, "working", "still working until Codex says it ended")
})
