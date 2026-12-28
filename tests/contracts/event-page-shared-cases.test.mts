// A page of a run's events is checked twice: by the phone bridge before it is
// relayed (`event_page_cases.rs`) and by the window that applies it. A page one
// of them accepts and the other refuses would leave a phone without a run the
// PC can show, so both judge the cases of one file.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { readCodevalancheAgentRunEventDetailChunk, readCodevalancheAgentRunEventsPage } =
  await import("../../lib/agent/codevalancheAgentRunEventsPage.ts")

type Shared = {
  asked: { runId: string; afterSeq: number; pageSize: number }
  pages: { name: string; page: unknown; accepted: boolean }[]
  askedDetail: { ref: { runId: string; seq: number }; bytes: number; offset: number; sha256: string }
  details: { name: string; detail: unknown; accepted: boolean }[]
}
// "<fill>" stands for a text as large as a whole page may be.
const shared = JSON.parse(readFileSync(new URL("../fixtures/contracts/event-page-cases.json", import.meta.url), "utf8")
  .replaceAll("<fill>", "x".repeat(256 * 1024))) as Shared

for (const { name, page, accepted } of shared.pages) {
  test(`page: ${name}`, () => {
    const answer = readCodevalancheAgentRunEventsPage(page, shared.asked)
    assert.equal(answer.ok, accepted, JSON.stringify(answer).slice(0, 200))
  })
}

for (const { name, detail, accepted } of shared.details) {
  test(`part of a large event: ${name}`, () => {
    const { ref, bytes, offset, sha256 } = shared.askedDetail
    const answer = readCodevalancheAgentRunEventDetailChunk(detail, { gap: { reason: "detail_required", ref, bytes }, offset, sha256 })
    assert.equal(answer.ok, accepted, JSON.stringify(answer).slice(0, 200))
  })
}
