import assert from "node:assert/strict"
import test from "node:test"

import { codevalancheAgentReportNeedsOwner as needsOwner, plainCodevalancheAgentReport as plain, readCodevalancheAgentReportTurn as read, readCodevalancheCoordinatorAnswerAgents } from "../../app/studio/_components/transcript/codevalancheAgentReportTurns.ts"

// Maintainer, 16 Nov 2026: in the Coordinator's chat an agent's report folds into "N agents reported";
// these are the turns that count as reports, and the words a report shows on its one line.

const turn = (id: string, body: string, extra: Record<string, unknown> = {}) =>
  ({ id, role: "user", body, serverEntry: { id, kind: "user", title: "", body, createdAt: "2026-11-16T19:37:00.000Z" }, ...extra }) as never

test("a delivery from an agent is a report; anything else is not", () => {
  const report = read(turn("agent-coordination:cacc_1", "From R2-C1 #4 100s (cwc_c4), run run_9:\n\nGATA 4"), "coord-surface")
  assert.deepEqual(report && { ...report, anchorId: typeof report.anchorId }, {
    anchorId: "string", from: { conversationId: "cwc_c4", title: "R2-C1 #4 100s" }, body: "GATA 4", createdAt: "2026-11-16T19:37:00.000Z",
  })
  assert.match(report!.anchorId, /agent-coordination:cacc_1|cacc_1/u, "the row keeps its anchor")
  assert.equal(read(turn("agent-coordination:sent:cacc_2", "To R2-C1 (cwc_c4), run run_9:\n\nDo it."), undefined), null, "what the Coordinator sent stays a line")
  assert.equal(read(turn("m1", "From R2-C1 (cwc_c4), run run_9:\n\nGATA"), undefined), null, "the owner's own text that looks like one is not")
  assert.equal(read(turn("agent-coordination:cacc_3", "From R2-C1 (cwc_c4), run run_9:\n\nGATA", { steerSegment: { index: 0, count: 2 } }), undefined), null)
  assert.equal(read({ id: "local", role: "user", body: "x" } as never, undefined), null, "a turn the server has not stored yet")
})

test("a report's one line is plain words", () => {
  assert.equal(plain("GATA 4\n\n```codevalanche-report\n{\"status\":\"done\"}\n```"), "GATA 4", "the app's machine block is dropped")
  assert.equal(plain("Am scris `b.txt` în **e1b**, vezi [raportul](docs/r.md)."), "Am scris b.txt în e1b, vezi raportul.")
  assert.equal(plain("## Gata\n\n```sh\nnpm test\n```\n\n\n\nok"), "Gata\n\nnpm test\n\nok")
})

test("a Coordinator answer is about the agents it mentions, each once", () => {
  const about = readCodevalancheCoordinatorAnswerAgents
  assert.deepEqual(about("Nothing new."), [])
  assert.deepEqual(about("- [Fix login](#agent-cwc_1): done\n- [Fix login](#agent-cwc_1) again, [Export](#agent-cwc_2) works"), ["Fix login", "Export"])
  assert.deepEqual(about("See [the docs](docs/a.md)."), [], "an ordinary link is not an agent")
})

test("the app's event lines and a report that needs the owner are never folded (RV2b)", () => {
  for (const marker of ["agentNeedsYou", "agentWaiting", "agentFailed", "agentPossiblyStuck"]) {
    assert.equal(read(turn(`agent-coordination:missions:${marker}:1`, `From R2-C1 (cwc_c1), run r1:\n\n[codevalanche:missions.${marker}]`), undefined), null, marker)
  }
  assert.equal(read(turn("agent-coordination:missions:merge:1", 'From R2-C1 (cwc_c1), run r1:\n\n[codevalanche:missions.mergeConflict] {"branch":"a","target":"main","files":["x"]}'), undefined), null)
  assert.equal(read(turn("agent-coordination:missions:other:1", "From R2-C1 (cwc_c1), run r1:\n\nsomething new the app writes"), undefined), null, "any app event id, even an unknown one")
  const report = (json: string) => `From R2-C1 (cwc_c1), run r1:\n\nI stopped.\n\n\`\`\`codevalanche-report\n${json}\n\`\`\``
  assert.equal(read(turn("agent-coordination:cacc_b", report('{"status":"blocked"}')), undefined), null, "blocked")
  assert.equal(read(turn("agent-coordination:cacc_q", report('{"status":"partial","questions":["Which port?"]}')), undefined), null, "questions")
  assert.ok(read(turn("agent-coordination:cacc_p", report('{"status":"partial","questions":[]}')), undefined), "partial, nothing asked: folds")
  assert.ok(read(turn("agent-coordination:cacc_x", report("not json")), undefined), "an unreadable block asks nothing")
  assert.equal(needsOwner("```codevalanche-report\n{\"status\":\"blocked\"}\n```\nlater\n```codevalanche-report\n{\"status\":\"done\"}\n```"), false, "the last block counts")
})
