/**
 * Execuție 36, COR-V (5 Dec 2026): "Vezi continuarea" led to the answer of
 * another message. Two interventions sent in the same turn, both before the
 * agent's first character; the run's take-over acknowledgement names only the
 * second (B). Before: both got B's destination, because the resolver checked
 * whether ANY message of the group matched the cut and then gave the
 * destination to the whole group. Now each intervention needs its own
 * acknowledgement: B gets the link, A gets none -- on local data and on the
 * saved history read back after reopening the conversation.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { projectCodevalancheStudioConversationTurns } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { resolveCodevalancheStudioSteerContinuations } = await import("../../app/studio/_components/containers/codevalancheStudioSteerContinuation.ts")

type Local = Parameters<typeof projectCodevalancheStudioConversationTurns>[0]["localEntries"][number]
type Server = Parameters<typeof projectCodevalancheStudioConversationTurns>[0]["serverEntries"][number]

const RUN = "run_cor_v"
const A = `desktop-run-steer:${RUN}:mA`
const B = `desktop-run-steer:${RUN}:mB`
const prompt: Local = { id: "u", role: "user", title: "You", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.000Z", modelId: "", runId: RUN }
const steer = (id: string, body: string, at: string): Local => ({ id, role: "user", title: "You", body, createdAt: at, modelId: "", runId: null })
const answer = (body: string, steerSegments: Local["steerSegments"]): Local =>
  ({ id: "a", role: "assistant", title: "Codex", body, createdAt: "2026-12-05T10:00:01.000Z", modelId: "", runId: RUN, status: "done", steerSegments })

test("COR-V local: A and B before the first character, acknowledgement only for B -> only B leads to its continuation", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      prompt,
      steer(A, "Mesajul A", "2026-12-05T10:00:00.500Z"),
      steer(B, "Mesajul B", "2026-12-05T10:00:00.600Z"),
      answer("Răspuns pentru B", [{ steerMessageId: B, at: 0 }]),
    ],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  assert.equal(targets.has(A), false, "A was never taken over: no link")
  const target = turns.find((turn) => turn.id === targets.get(B))
  assert.ok(target, "B leads somewhere")
  assert.equal(target!.body, "Răspuns pentru B")
  assert.equal(target!.steerSegment?.afterSteer?.id, B)
  assert.equal(targets.size, 1)
})

test("COR-V saved history (reopened conversation): the same pair keeps A without a link and B on its own start", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      { id: `message:desktop-run-user:${RUN}`, kind: "user", title: "Prompt", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.000Z", relatedId: RUN, status: "neutral" },
      { id: `message:${A}`, kind: "user", title: "Prompt", body: "Mesajul A", createdAt: "2026-12-05T10:00:00.500Z", relatedId: null, status: "neutral" },
      { id: `message:${B}`, kind: "user", title: "Prompt", body: "Mesajul B", createdAt: "2026-12-05T10:00:00.600Z", relatedId: null, status: "neutral" },
      { id: `message:desktop-run-assistant:${RUN}`, kind: "agent", title: "Codex", body: "Răspuns pentru B", createdAt: "2026-12-05T10:00:40.000Z", relatedId: RUN, status: "success", steerSegments: [{ steerMessageId: B, at: 0 }] },
    ] as Server[],
    localEntries: [],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  assert.equal(targets.has(`message:${A}`), false, "A was never taken over: no link after reopening either")
  assert.equal(targets.get(`message:${B}`), `message:desktop-run-assistant:${RUN}`)
  assert.equal(targets.size, 1)
})

test("COR-V control: both acknowledged in the same take-over -> both lead to the same start", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      prompt,
      steer(A, "Mesajul A", "2026-12-05T10:00:00.500Z"),
      steer(B, "Mesajul B", "2026-12-05T10:00:00.600Z"),
      answer("Răspuns pentru amândouă", [{ steerMessageId: A, at: 0 }, { steerMessageId: B, at: 0 }]),
    ],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  assert.ok(targets.get(A))
  assert.equal(targets.get(A), targets.get(B))
})

test("COR-V live: a message delivered but not yet acknowledged gets no link from a neighbour's acknowledgement", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      prompt,
      { ...answer("ALFA\n\nBETA", [{ steerMessageId: A, at: 6 }]), status: "responding" },
      steer(A, "Mesajul A", "2026-12-05T10:00:10.000Z"),
      steer(B, "Mesajul B", "2026-12-05T10:00:11.000Z"),
    ],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  assert.equal(targets.has(B), false, "B is only delivered: its stretch is placed by time, not by a reading")
})
