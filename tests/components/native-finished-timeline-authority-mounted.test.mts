import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("the native finished read ends Working even when the external tool still has a running row", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { flushSync } from "react-dom"
      import { FolderRow, LiveRow, PlanRow } from "@/app/studio/_components/CodevalancheResponseTimelineRunRows"
      import { CodevalancheStudioRunStatusAnnouncer } from "@/app/studio/_components/CodevalancheStudioRunStatusAnnouncer"
      import { buildCodevalancheResponseTimelineParts, isCodevalancheConversationRunLive } from "@/app/studio/_components/codevalancheResponseTimelineModel"
      import { resolveAgentChatRunActivity } from "@/app/studio/_components/containers/agentChatRunActivity"
      import { restoreCodevalancheAgentStudioRun } from "@/lib/agent/codevalancheAgentStudioClient"
      import { createEmptyCodevalancheAgentRunState } from "@/lib/agent/codevalancheAgentRunStateReducer"

      const runId = "run_21_fixture"
      const workspace = { id: "fixture-project", rootRef: "local:C:/fixture/project", conversationId: "fixture-conversation" }
      const actor = { id: "fixture-owner", kind: "local_user" }
      const engine = { selectedModelId: "claude-code:haiku", source: "manual" }
      const tool = { toolCallId: "external", capabilityId: "external_agent.run", providerId: "claude" }
      const background = { ...tool, toolCallId: "background-answer" }
      const startedAt = "2026-12-01T08:00:00.000Z", finishedAt = "2026-12-01T08:00:04.000Z"
      const event = (seq, kind, payload, ts = startedAt) => ({ v: 1, runId, seq, ts, kind, payloadV: 1, payload })
      const start = event(1, "run.started", {
        actor, workspace, engine, goal: null, permissionMode: "ask", permissionSnapshot: [], fullAccessAuthority: null,
        retryOfRunId: null, parentRunId: null, correlationId: "fixture", studioTextSend: true, runtimeContractVersion: 1,
        nativeRunBinding: { generation: "d3dd392b-c78d-4c01-b5ff-d72908b87209", operationId: "fixture-operation",
          journalLogId: "fixture-log", runId, tenantId: "fixture-tenant", userId: actor.id,
          workspaceId: workspace.id, conversationId: workspace.conversationId, origin: "studio",
          admissionRequestId: "fixture-send", requestSha256: "a".repeat(64) },
      })
      const toolInput = { prompt: "Prepare the report." }
      const history = [start]
      for (const call of [background, tool]) {
        history.push(event(history.length + 1, "tool.requested", { ...call, input: toolInput, cancelPolicy: "boundary_only" }))
        history.push(event(history.length + 1, "tool.started", call))
      }
      const output = { exitCode: 0, assistantMessage: "Synthetic report." }
      const planChunk = JSON.stringify({ format: "codevalanche.agent_plan.v1", source: "claude_cli", planId: "fixture-plan",
        steps: [{ id: "first", title: "Prepare the report", state: "in_progress" }], currentStepId: "first", activity: null, updatedAt: startedAt })
      const root = createRoot(document.getElementById("root"))
      const reads = window.__reads = []

      window.__restore = async (finished, includePlan = false, bound = true) => {
        const status = finished ? "finished" : "running"
        const events = [...history]
        if (!bound) events[0] = { ...start, payload: { ...start.payload, nativeRunBinding: undefined } }
        if (includePlan) events.push(event(events.length + 1, "tool.stdout", { ...tool, chunk: planChunk }))
        if (finished) {
          events.push(event(events.length + 1, "tool.exited", { ...background, exitCode: 0 }, finishedAt))
          events.push(event(events.length + 1, "tool.resolved", { ...background, output }, finishedAt))
          events.push(event(events.length + 1, "run.finished", { reason: "external_agent_conversation_completed" }, finishedAt))
        }
        // A background answer settles its own tool before finishing the turn. Other tool history stays intact.
        const row = { input: toolInput, status: "running", cancelPolicy: "boundary_only", stdout: [], stderr: [], startedAt }
        const state = { ...createEmptyCodevalancheAgentRunState(), runId, status, workspace, actor, engine, startedAt,
          finishedAt: finished ? finishedAt : null, toolCalls: [
            { ...background, ...row, ...(finished ? { status: "resolved", output, exitCode: 0 } : {}) },
            { ...tool, ...row, stdout: includePlan ? [planChunk] : [] },
          ] }
        const result = await restoreCodevalancheAgentStudioRun({ runId, observeOnly: true,
          expectedScope: { workspaceId: workspace.id, conversationId: workspace.conversationId },
          fetchImpl: async (url, options) => {
            reads.push([url, options.method])
            if (url !== "/api/codevalanche-desktop/agent/runs/" + runId + "/events" || options.method !== "GET") throw Error("unexpected read " + url)
            return Response.json({ ok: true, runId, state, events })
          },
        })
        if (!result.ok) throw Error(result.error)
        const projection = result.projection
        // The local request has been released, but its reducer flag can still be set.
        const activity = resolveAgentChatRunActivity({ optimisticLocal: finished, inFlightRequest: false, desktopProjection: projection })
        const live = isCodevalancheConversationRunLive({ projection, isRunningAgent: activity.isRunning })
        const parts = buildCodevalancheResponseTimelineParts({ projection, runHistory: [], isRunningAgent: activity.isRunning,
          runningMode: "write", runningStatusLabel: "", runningElapsedMs: 4000, showLiveStatus: true,
          runningReviewCompare: null, workspaceRevisionNotice: null })
        flushSync(() => root.render(<main data-projection-status={projection.status}>
          <CodevalancheStudioRunStatusAnnouncer projection={projection} isRunningAgent={activity.isRunning} runningStatusLabel="Running a tool"/>
          {parts.map(part => part.kind === "folder" ? <FolderRow key={part.id} part={part}/>
          : part.kind === "live" ? <LiveRow key={part.id} part={part}/>
            : part.kind === "plan" ? <PlanRow key={part.id} part={part}/> : null)}</main>))
        return { native: projection.nativeRunStatus, live }
      }
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle)
  const restore = (finished: boolean, plan = false, bound = true) =>
    page.evaluate(([finished, plan, bound]) => (window as any).__restore(finished, plan, bound), [finished, plan, bound])
  const folder = page.getByTestId("codevalanche-run-folder-line")
  const live = page.getByTestId("codevalanche-live-status-line")
  const announcement = page.getByTestId("codevalanche-run-status-announcer-polite")

  assert.deepEqual(await restore(false), { native: "running", live: true })
  await folder.waitFor()
  await live.waitFor()
  assert.equal(await announcement.textContent(), "Running a tool")

  const ended = await restore(true)
  assert.equal(ended.native, "finished")
  assert.deepEqual([await folder.count(), await live.count(), ended.live], [0, 0, false],
    "the engine has finished, so there is no Working line, launch-folder line or live observer")
  assert.equal(await page.locator("main").getAttribute("data-projection-status"), "finished",
    "the shown status keeps the engine's lifecycle, though the external tool still has a running row")
  assert.match((await announcement.textContent()) ?? "", /^Finished(?::|$)/, "the live region also announces the engine's completion")

  // With a plan: its step stands in the chat while the run works. A finished turn folds under its own
  // line, which carries the plan, so neither the plan nor its Working line stays behind.
  await restore(false, true)
  await page.getByText("Prepare the report", { exact: false }).first().waitFor({ timeout: 8_000 })
  assert.equal(await live.count(), 1)
  await restore(true, true)
  assert.equal(await page.getByText("Prepare the report", { exact: false }).count(), 0)
  assert.deepEqual([await live.count(), await page.getByTestId("codevalanche-agent-plan-header").count()], [0, 0])
  assert.match((await announcement.textContent()) ?? "", /^Finished(?::|$)/)
  // A historical read without the engine's binding follows the run's own status too, not its tool rows.
  const legacy = await restore(true, false, false)
  assert.deepEqual(legacy, { native: undefined, live: false })
  assert.equal(await page.locator("main").getAttribute("data-projection-status"), "finished")
  assert.match((await announcement.textContent()) ?? "", /^Finished(?::|$)/, "an unbound finished run is not announced as a running tool")
  assert.equal(await page.evaluate(() => (window as any).__reads.length), 5)
  assert.deepEqual(errors, [])
})
