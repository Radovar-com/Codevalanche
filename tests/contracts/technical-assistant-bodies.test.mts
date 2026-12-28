// Reports that early versions saved as answers read the same whether the engine
// serves them from the history or the window reads them from its own outbox.
// The Rust half: `projection/internal_row_tests.rs` and `browser-bootstrap`.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()
const { readableAssistantBody } = await import("../../lib/codevalanche/workspace/technicalAssistantBody.ts")

const cases = JSON.parse(readFileSync(new URL("../fixtures/contracts/technical-assistant-bodies.json", import.meta.url), "utf8")) as
  { name: string; body: string; readable?: string }[]

for (const { name, body, readable } of cases) {
  test(name, () => assert.equal(readableAssistantBody(body), readable ?? body))
}

test("a status the outbox kept wins over the one in the report", () => {
  assert.match(readableAssistantBody("Run: run_1\nStatus: applied", "failed"), /did not succeed/)
})
