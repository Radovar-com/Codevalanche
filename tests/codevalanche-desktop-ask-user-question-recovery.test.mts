import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import type { CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { engineRunState } from "./_helpers/engineRunStates.mts"

test("Studio projection restores the durable waiting question after restart", () => {
  const rows = JSON.parse(readFileSync(new URL("./fixtures/contracts/studio-run-states.json", import.meta.url), "utf8")) as { from: string; events: CodevalancheAgentEvent[] }[]
  const { events } = rows.find((row) => row.from === "codevalanche-desktop-ask-user-question-recovery.test.mts")!
  const projection = buildCodevalancheAgentStudioProjection({ state: engineRunState(events), events })
  assert.equal(projection.status, "waiting_user_input")
  assert.equal(projection.pendingUserQuestion?.requestId, "ask_1")
  assert.match(projection.summary, /needs your answer/i)
})
