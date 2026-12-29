import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import test from "node:test"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { recordedRunState } from "../_helpers/recordedRunStates.mts"
import { buildCodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { buildAgentChatDesktopProtocolEntryIds, buildAgentChatDesktopProtocolSuccessDecision } from "../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts"

const PROGRESS = "Voi citi proiectul și voi verifica rezultatul."
const FINAL = "I’ll read is a literal phrase in this verified answer.\n\nVerificat: catalog-web-enterprise. 確認済み。"
const FULL = `${PROGRESS}\n\n${FINAL}`
const PROVENANCE = { schema: "codevalanche.native_final_answer.v1", source: "codex_final_answer", toolCallId: "external_1", evidenceSeq: 7 }

function project(provenance: unknown) {
  const event = (seq: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent =>
    ({ v: 1, runId: "run_final", seq, ts: `2026-11-12T20:00:0${seq}.000Z`, kind, payloadV: 1, payload })
  const events = [
    event(1, "run.started", { actor: { id: "local", kind: "local_user" }, workspace: { id: "workspace_final", rootRef: "local:C:/fixture" }, permissionSnapshot: [] }),
    event(2, "tool.requested", { toolCallId: "external_1", capabilityId: "external_agent.run", providerId: "external-agent", cancelPolicy: "boundary_only", input: { prompt: "Read the project." } }),
    event(3, "tool.resolved", { toolCallId: "external_1", capabilityId: "external_agent.run", providerId: "external-agent", output: {
      worktreePath: "C:/fixture", exitCode: 0, evidenceCount: 1, assistantMessage: FINAL, assistantTranscript: FULL,
      ...(provenance === undefined ? {} : { nativeFinalAnswer: provenance }),
      diffArtifact: { artifactId: "diff_external_agent", format: "unified_diff", content: "" },
    } }),
    event(4, "run.finished", { reason: "external_agent_conversation_completed" }),
  ]
  return buildCodevalancheAgentStudioProjection({ state: recordedRunState(events), events })
}

function decision(provenance: unknown) {
  const projection = project(provenance)
  const draft = { id: "draft_final", conversationId: "cwc_final", body: "Read the project.", createdAt: "2026-11-12T19:59:00.000Z", attachments: [], attachmentBatchId: null,
    workspaceRevision: "revision", modelId: "codex:gpt-6-luna", reasoningEffort: "medium", mode: "chat" }
  return { projection, decision: buildAgentChatDesktopProtocolSuccessDecision({ draft: draft as never, entryIds: buildAgentChatDesktopProtocolEntryIds(draft.id),
    answeredAt: "2026-11-12T20:00:05.000Z", projection, runId: "run_final", streamedAssistantBody: FULL, isCodexOrClaudeModel: true }) }
}

test("native final provenance survives the real projection and selects the exact final answer at settlement", () => {
  const result = decision(PROVENANCE)
  assert.deepEqual((result.projection as unknown as { nativeFinalAnswer: unknown }).nativeFinalAnswer, PROVENANCE)
  assert.equal(result.decision.kind, "assistant-message")
  assert.equal(result.decision.kind === "assistant-message" ? result.decision.assistantBody : null, FINAL)
  assert.equal(result.decision.kind === "assistant-message" ? result.decision.entries.find(entry => entry.role === "assistant")?.body : null, FINAL)
})

test("legacy or invalid final provenance keeps the complete streamed answer", () => {
  for (const provenance of [undefined, { ...PROVENANCE, toolCallId: "another_tool" }, { ...PROVENANCE, schema: "unknown" }, { ...PROVENANCE, evidenceSeq: 0 }, { ...PROVENANCE, source: "commentary" }]) {
    const result = decision(provenance)
    assert.equal((result.projection as unknown as { nativeFinalAnswer?: unknown }).nativeFinalAnswer, undefined)
    assert.equal(result.decision.kind === "assistant-message" ? result.decision.assistantBody : null, FULL)
  }
})
