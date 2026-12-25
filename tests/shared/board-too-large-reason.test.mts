import assert from "node:assert/strict"
import test from "node:test"
import { pageFailureKey, pageResult } from "../../app/studio/_components/codevalancheStudioPageFailures.ts"

test("a board over the size limit says so instead of offering the same save again", async () => {
  const refused = { ok: false, code: "invalid_publication", pageIssue: "board_too_large", error: "Check the board notes and group names." }
  const cause = await pageResult(new Response(JSON.stringify(refused), { status: 400 })).catch((error: unknown) => error)
  assert.equal(pageFailureKey(cause, "studio.artifacts.saveFailure"), "studio.artifacts.boardTooLarge")
})
