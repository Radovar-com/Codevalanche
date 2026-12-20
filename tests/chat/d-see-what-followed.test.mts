/**
 * Mandate "ordinea mesajelor" (5 Dec 2026), §5b.7 Chat / T17, agent D:
 * "See what followed" ("Vezi continuarea") on an intervention leads to the
 * first row of the stretch the run wrote after reading it -- only when the
 * run's read signal proved that boundary. Through the real projection.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

const { projectCodevalancheStudioConversationTurns } = await import("../../app/studio/_components/containers/codevalancheStudioConversationProjection.ts")
const { resolveCodevalancheStudioSteerContinuations } = await import("../../app/studio/_components/containers/codevalancheStudioSteerContinuation.ts")

type Local = Parameters<typeof projectCodevalancheStudioConversationTurns>[0]["localEntries"][number]

const RUN = "run_alfa"
const S1 = `desktop-run-steer:${RUN}:m1`
const S2 = `desktop-run-steer:${RUN}:m2`
const prompt: Local = { id: "u", role: "user", title: "You", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.000Z", modelId: "", runId: RUN }
const steer = (id: string, body: string, at: string): Local => ({ id, role: "user", title: "You", body, createdAt: at, modelId: "", runId: null })
const answer = (body: string, status: "responding" | "done", steerSegments?: Local["steerSegments"]): Local =>
  ({ id: "a", role: "assistant", title: "Codex", body, createdAt: "2026-12-05T10:00:01.000Z", modelId: "", runId: RUN, status, ...(steerSegments ? { steerSegments } : {}) })

test("T17: an intervention the run read leads to the first row written after it; the old stretch stays above", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [prompt, answer("ALFA\n\nBETA", "done", [{ steerMessageId: S1, at: 6 }]), steer(S1, "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z")],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  const target = turns.find((turn) => turn.id === targets.get(S1))!
  assert.equal(target.body, "BETA")
  assert.ok(turns.indexOf(target) > turns.findIndex((turn) => turn.id === S1), "below the intervention")
  assert.equal(targets.size, 1)
})

test("T17: two interventions taken together lead to the same stretch", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [
      prompt, answer("ALFA\n\nBETA", "done", [{ steerMessageId: S1, at: 6 }, { steerMessageId: S2, at: 6 }]),
      steer(S1, "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z"), steer(S2, "Și tabelul", "2026-12-05T10:00:11.000Z"),
    ],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  assert.ok(targets.get(S1))
  assert.equal(targets.get(S1), targets.get(S2))
})

test("T17: unknown boundary -- no reading yet, or an old history without a cut -- offers nothing", () => {
  // Live: delivered, not read. Only the empty open stretch under it (placed by time), and the old command may still finish above.
  const live = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [prompt, answer("ALFA", "responding"), steer(S1, "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z")],
  })
  assert.equal(resolveCodevalancheStudioSteerContinuations(live).size, 0)
  // An older version saved the answer whole, without the cut.
  const old = projectCodevalancheStudioConversationTurns({
    serverEntries: [],
    localEntries: [prompt, answer("ALFA\n\nBETA", "done"), steer(S1, "Verifică și PDF-ul", "2026-12-05T10:00:10.000Z")],
  })
  assert.equal(resolveCodevalancheStudioSteerContinuations(old).size, 0)
})

test("T17: after a reload (persisted rows only, ids prefixed 'message:') the same link holds", () => {
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: [
      { id: `message:desktop-run-user:${RUN}`, kind: "user", title: "Prompt", body: "Fă raportul", createdAt: "2026-12-05T10:00:00.000Z", relatedId: RUN, status: "neutral" },
      { id: `message:${S1}`, kind: "user", title: "Prompt", body: "Verifică și PDF-ul", createdAt: "2026-12-05T10:00:10.000Z", relatedId: null, status: "neutral" },
      { id: `message:desktop-run-assistant:${RUN}`, kind: "agent", title: "Codex", body: "BETA", createdAt: "2026-12-05T10:00:40.000Z", relatedId: RUN, status: "success", steerSegments: [{ steerMessageId: S1, at: 6 }], steerSegmentLead: "ALFA\n\n" },
    ],
    localEntries: [],
  })
  const targets = resolveCodevalancheStudioSteerContinuations(turns)
  assert.equal(targets.get(`message:${S1}`), `message:desktop-run-assistant:${RUN}`)
})
