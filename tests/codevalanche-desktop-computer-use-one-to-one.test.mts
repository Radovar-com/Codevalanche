import assert from "node:assert/strict"
import test from "node:test"

import "./helpers/codevalancheLocalizationTestBundles.mts"

import { sharedRunJournal } from "./_helpers/sharedRunStates.mts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildCodevalancheResponseTimelineParts } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"

/**
 * Computer Use, 1:1 with Claude Code's own (owner decision 23 Sep 2026):
 * asked per application at first use, IN THE CONVERSATION. This file holds the
 * screen's half: the journaled question becomes the approval row. Asking,
 * the tiers, the grant, Stop and Esc are Rust, tested in
 * desktop/domains/api/tests/computer_use_lifetime.rs and
 * desktop/src-tauri/src/native_composition/agents_tools_computer_tests.rs. The
 * run's state is the engine's own (codevalanche-agent-runtime/tests/run_states_shared_cases.rs).
 */

test("CU-2: the conversation question is an approval row with the app and its tier", () => {
  // The question as the runtime journals it (`put_question`).
  const { events, state } = sharedRunJournal("computer use asks for an application")
  assert.equal(events.at(-1)?.kind, "approval.requested")
  const projection = buildCodevalancheAgentStudioProjection({ state, events })
  assert.deepEqual(projection.pendingApproval?.computerUse, { application: "Notepad.exe", controlTier: "full" })
  const parts = buildCodevalancheResponseTimelineParts({
    projection,
    runningElapsedMs: 1_000,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  } as never)
  const row = parts.find((part) => part.kind === "approval")
  assert.ok(row && row.kind === "approval")
  assert.deepEqual(row.computerUse, { application: "Notepad.exe", controlTier: "full" })
  assert.equal(row.approvalId, "native_computer_use_run_7_fixed")
})
