/**
 * f22: the "Context handoff A → B" line says whether B took it over: the run
 * the handoff started finished (taken over), is still going (handing over), or
 * failed / stopped (not taken over). Older history without a run shows no state.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"

import { readAgentHandoffState } from "../../app/studio/_components/agentHandoffMarker.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"

test("f22: the handoff's run decides taken over, handing over or not taken over", () => {
  for (const status of ["finished", "completed", "external_diff_ready"]) assert.equal(readAgentHandoffState(status), "taken", status)
  for (const status of ["running", "running_external_agent", "waiting_user_input", "waiting_remote_approval"]) assert.equal(readAgentHandoffState(status), "handing", status)
  for (const status of ["failed", "cancelled", "interrupted"]) assert.equal(readAgentHandoffState(status), "not_taken", status)
  assert.equal(readAgentHandoffState(undefined), null)
  assert.equal(readAgentHandoffState("something_new"), null)
})

test("f22: the divider draws the state word after the receiving agent, in the person's language", () => {
  const divider = fs.readFileSync("app/studio/_components/CodevalancheStudioHandoffDivider.tsx", "utf8")
  assert.match(divider, /\{divider\.stateLabel \? <span className="shrink-0" data-testid="studio-chat-handoff-state">· \{divider\.stateLabel\}<\/span> : null\}/)
  const timeline = fs.readFileSync("app/studio/_components/CodevalancheStudioChatTimeline.tsx", "utf8")
  assert.match(timeline, /stateLabel: describeAgentHandoffState\(readAgentHandoffState\(input\.agentRun\?\.status\)\)/)
  const en = CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, string>
  assert.deepEqual([en["studio.handoff.taken"], en["studio.handoff.handing"], en["studio.handoff.notTaken"]], ["Taken over", "Handing over…", "Not taken over"])
})
