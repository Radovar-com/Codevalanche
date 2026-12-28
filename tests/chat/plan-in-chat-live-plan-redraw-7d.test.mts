import assert from "node:assert/strict"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"
import { studioRunsPath, studioSendReceipt, studioSendResponse } from "../_helpers/codevalancheStudioSendFixture.mts"

registerRepositoryImportResolution()

/**
 * Plan in chat (Maintainer, 7 Dec 2026): on 1.1.81 a Claude turn made its 6-task list at
 * second 5, ticked it task by task, and the chat showed nothing but "Working · 20s"
 * until the turn ended at second 29. Past the send receipt the screen moved only with
 * the engine's state frames, and a working turn sends none until it ends. A plan line
 * the agent publishes now redraws the projection while the turn still works.
 */
const runId = "run_plan_live_redraw"
const workspaceRoot = "C:/synthetic/workspace"
const workspace = { id: "fixture-workspace", rootRef: `local:${workspaceRoot}`, conversationId: "fixture-conversation" }
const at = (seq: number) => new Date(Date.parse("2026-12-07T16:44:53.000Z") + seq * 1000).toISOString()
const tool = { toolCallId: `external_${runId}`, capabilityId: "external_agent.run", providerId: "external-agent" }
const planLine = (states: string[]) => JSON.stringify({
  steps: states.map((state, index) => ({ id: `task_${index + 1}`, title: `Task ${index + 1}`, state })),
  currentStepId: states.includes("in_progress") ? `task_${states.indexOf("in_progress") + 1}` : null,
  activity: null, format: "codevalanche.agent_plan.v1", source: "claude_cli", planId: "claude_todo_plan", updatedAt: at(5),
}) + "\n"
const journal = [
  { seq: 1, kind: "run.started", payload: { actor: { id: "fixture", kind: "local_user" }, permissionSnapshot: [], workspace } },
  { seq: 2, kind: "tool.started", payload: tool },
  { seq: 3, kind: "tool.stdout", payload: { ...tool, chunk: planLine(["pending", "pending", "pending"]) } },
  { seq: 4, kind: "tool.stdout", payload: { ...tool, chunk: planLine(["done", "in_progress", "pending"]) } },
].map(entry => ({ v: 1, runId, payloadV: 1, ts: at(entry.seq), ...entry }))

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

for (const negotiate of [false, true]) {
  // The time limit is how a redraw that never comes fails: the stream below ends only after the ticked plan was drawn.
  test(`a plan line the agent publishes shows while the turn still works (${negotiate ? "decision stream" : "state stream"})`, { timeout: 10_000 }, async () => {
    const { createEmptyCodevalancheChatKernelState: createEmptyCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateHelpers.ts")
    const { startCodevalancheAgentStudioExternalRun } = await import("../../lib/agent/codevalancheAgentStudioClient.ts")
    const running = { ...createEmptyCodevalancheAgentRunState(), runId, workspace, status: "running" as const, startedAt: at(1) }
    const shownWhileWorking: string[][] = []
    let ended = false, tickedPlanDrawn!: () => void
    const tickedPlanOnScreen = new Promise<void>(resolve => { tickedPlanDrawn = resolve })
    await startCodevalancheAgentStudioExternalRun({
      workspaceRoot, workspaceId: workspace.id, conversationId: workspace.conversationId,
      prompt: "Make a task list and work through it.", admissionKey: "fixture-send",
      onProjection: projection => {
        if (ended || !projection.agentPlan) return
        shownWhileWorking.push(projection.agentPlan.steps.map(step => step.state))
        if (shownWhileWorking.at(-1)?.[0] === "done") tickedPlanDrawn()
      },
      fetchImpl: async (url, init) => {
        assert.equal(url, studioRunsPath)
        const body = [
          frame("send_receipt", { ...studioSendReceipt(init, runId, running), stateSeq: 1, ...(negotiate ? { decisionVersion: 1 } : {}) }),
          ...(negotiate ? [frame("run_decisions", { runId, decisions: null })] : []),
          ...journal.map(event => frame("agent_event", event)),
        ]
        const encoder = new TextEncoder()
        return studioSendResponse(new ReadableStream({
          async pull(controller) {
            await new Promise<void>(resolve => setImmediate(resolve))
            const next = body.shift()
            if (next) return controller.enqueue(encoder.encode(next))
            // The agent keeps working: no state frame comes until the screen has drawn the plan it ticked.
            await tickedPlanOnScreen
            ended = true
            controller.enqueue(encoder.encode(frame("final_response", { requestId: "fixture-send", ok: true, runId, headSeq: 4, state: { ...running, status: "finished" } })))
            controller.close()
          },
        }))
      },
    })
    assert.deepEqual(shownWhileWorking.at(-1), ["done", "in_progress", "pending"],
      `the ticked plan reached the screen before the turn ended; saw ${JSON.stringify(shownWhileWorking)}`)
  })
}
