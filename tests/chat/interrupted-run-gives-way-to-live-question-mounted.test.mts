import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

// N15: the app was killed right after an answer. The cut run still carries that question; its agent went on in a new run.
// The real observation of an opened agent window and the real timeline; only the routes are fixtures.
const entry = `
import React from "react"
import { createRoot } from "react-dom/client"
import { CodevalancheResponseTimeline } from "@/app/studio/_components/CodevalancheResponseTimeline"
import { useStudioConversationOwnedRecord } from "@/app/studio/_components/containers/studioConversationProjectionState"
import { useAgentChatRunObservation } from "@/app/studio/_components/containers/useAgentChatRunObservation"
import { resolveAgentChatRunActivity } from "@/app/studio/_components/containers/agentChatRunActivity"
import { writeStoredDesktopAgentRunId } from "@/app/studio/_components/containers/codevalancheDesktopAgentRunStorage"
import { createInitialStudioState, studioReducer } from "@/app/studio/_state/studioReducer"
import { windowRunState as replayCodevalancheAgentRunState } from "@/tests/_helpers/windowRunStates"
import { buildCodevalancheAgentRunEventsPage } from "@/lib/agent/codevalancheAgentRunEventsPage"
import { buildCodevalancheAgentStudioRunHistoryRow } from "@/lib/agent/codevalancheAgentStudioProjection"

const workspace = { id: "ws", name: "Fixture", rootDir: "C:/fixture" }, conversation = { workspaceId: "ws", entries: [] }
const conversationKey = "ws::chat", authority = { modelAuthorityIdentity: "owner", modelAuthorityEpoch: "open-1" }
const tool = { toolCallId: "external", capabilityId: "external_agent.run", providerId: "claude" }
const make = runId => { let seq = 0; return (minute, kind, payload) => ({ v: 1, runId, seq: ++seq, ts: "2026-12-23T10:" + minute + ":00.000Z", kind, payloadV: 1, payload }) }
const begun = (event, minute) => [
  event(minute, "run.started", { actor: { id: "owner", kind: "local_user" }, workspace: { id: "ws", rootRef: "local:C:/fixture", conversationId: "chat" },
    engine: { selectedModelId: "claude-code:haiku", source: "manual" }, permissionSnapshot: [] }),
  event(minute, "tool.requested", { ...tool, input: { prompt: "Prepare the report.", workspaceRoot: "C:/fixture" }, cancelPolicy: "boundary_only" }),
  event(minute, "tool.started", tool)]
const ask = (requestId, prompt) => ({ requestId, toolCallId: tool.toolCallId, providerId: tool.providerId, expiresAt: "2099-01-01T00:00:00.000Z",
  questions: [{ id: "choice", prompt, multiSelect: false, allowOther: false, options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] })
const old = make("run-old"), next = make("run-new")
const runs = {
  "run-old": [...begun(old, "00"), old("01", "user_question.requested", ask("old-question", "Use the appendix?")),
    old("02", "user_question.answered", { requestId: "old-question", toolCallId: tool.toolCallId, providerId: tool.providerId, answers: { choice: { selectedOptionIds: ["yes"] } } }),
    old("03", "tool.failed", { ...tool, error: { code: "external_agent_interrupted_by_runtime_restart", message: "Cut." } })],
  ...window.__newer ? { "run-new": [...begun(next, "04"), ...window.__newer === "answer"
    ? [next("05", "tool.finished", { ...tool, output: { assistantMessage: "The report is ready." } }), next("05", "run.finished", { reason: "completed" })]
    : [window.__newer === "approval"
    ? next("05", "approval.requested", { approvalId: "new-approval", scope: "terminal.exec", grant: "ask", boundary: "provider",
      nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "git status" } })
    : next("05", "user_question.requested", ask("new-question", "Include a summary?"))]] } : {},
}
const history = Object.values(runs).map(events => buildCodevalancheAgentStudioRunHistoryRow(events, replayCodevalancheAgentRunState(events)).item)
window.fetch = async (address) => {
  const url = new URL(String(address), location.href), match = /agent\\/runs\\/([^/]+)\\/(events|recovery-state)$/.exec(url.pathname)
  if (url.pathname.includes("/harness-turn")) return Response.json({ ok: true, kept: false, running: false, runId: null })
  if (!match || match[2] !== "events") return Response.json({ ok: false }, { status: 503 })
  const events = runs[match[1]], state = replayCodevalancheAgentRunState(events), afterSeq = Number(url.searchParams.get("afterSeq") || 0)
  if (!url.searchParams.has("pageVersion")) return Response.json({ ok: true, runId: match[1], state, events: events.filter(item => item.seq > afterSeq) })
  const { page } = buildCodevalancheAgentRunEventsPage({ runId: match[1], events, afterSeq, pageSize: 128 })
  return Response.json({ ok: true, runId: match[1], page, ...page.complete ? { state } : {} })
}
// What this window showed before the app was killed.
writeStoredDesktopAgentRunId("ws", "chat", workspace.rootDir, "run-old", authority.modelAuthorityIdentity)
const registry = { isActive: () => false, getServerRunId: () => null, getController: () => null }, none = () => {}
function OpenAgent() {
  const owner = useStudioConversationOwnedRecord(conversationKey), projection = owner.value
  const [studio, dispatch] = React.useReducer(studioReducer, undefined, () => createInitialStudioState({ previewSession: null }))
  const chat = React.useRef(studio.chat); chat.current = studio.chat
  const activity = resolveAgentChatRunActivity({ optimisticLocal: false, inFlightRequest: false, desktopProjection: projection })
  useAgentChatRunObservation({
    input: { selectedWorkspace: workspace, conversationId: "chat", conversation, observeCoordinatorWorkerRun: true },
    activeConversationKey: conversationKey, activeConversationKeyRef: React.useRef(conversationKey), ...authority,
    captureModelAuthorityTicket: () => authority, isModelAuthorityTicketCurrent: () => true, requestSettledRunRefresh: none,
    chat: studio.chat, agentChatRunActivity: activity, activeStudioRunRegistry: registry,
    harnessTelemetryByConversationRef: React.useRef(new Map()), getConversationChatState: () => chat.current,
    dispatchChatActionForConversation: (_, action) => dispatch(action), handleCodevalancheDesktopProtocolStreamEvent: none,
    getActiveRunContext: () => ({ conversationKey }), queueClaimLedgerRef: React.useRef(new Map()), reportRunOutcome: none,
    desktopAgentProjection: projection, readDesktopAgentProjection: owner.read, setDesktopAgentProjection: value => owner.write(conversationKey, value),
    setDesktopAgentProjectionForConversation: (key, value) => owner.write(key, value), desktopAgentRunHistory: history, refreshDesktopAgentRunHistory: none,
  })
  return <><output data-testid="shown-run">{projection?.runId}</output>
    <CodevalancheResponseTimeline projection={projection} runHistory={history} workspaceId="ws" conversationId="chat" isRunningAgent={activity.isRunning}
      runningMode="write" runningStatusLabel="" runningElapsedMs={0} showLiveStatus runningReviewCompare={null} workspaceRevisionNotice={null} revertState={null}
      onSubmitProviderQuestion={none} onApproveAgentRequest={none} onDenyAgentRequest={none} onCancelDesktopAgentRun={none} onRecoverDesktopAgentRun={none} /></>
}
createRoot(document.getElementById("root")).render(<OpenAgent />); window.__ready = true
`

for (const newer of ["question", "approval", null] as const) {
  test(newer ? `the live ${newer} of a newer run takes the place of the interrupted card` : "with nothing newer the interrupted card stays", async t => {
    const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
      stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
      stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
      entry: `window.__newer=${JSON.stringify(newer)};${entry}`,
    }), { viewport: { width: 700, height: 800 } })
    page.setDefaultTimeout(8_000)
    const card = page.getByText("Run interrupted", { exact: true })
    if (newer) {
      const form = newer === "question" ? page.getByRole("radiogroup", { name: "Include a summary?" }) : page.getByText("git status")
      await form.first().waitFor()
      assert.equal(await page.getByTestId("shown-run").innerText(), "run-new")
      assert.equal(await card.count(), 0)
    } else {
      await card.waitFor()
      await settled(page)
      assert.equal(await card.count(), 1)
      assert.equal(await page.getByTestId("shown-run").innerText(), "run-old")
    }
    assert.deepEqual(errors.filter((line: string) => !line.includes("503")), [])
  })
}

// N88: the new run had ended before the window was opened again. Repeat on the old card sent the whole task again.
test("a newer run that answered takes the place of the interrupted card, and still does at the next opening", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `window.__newer="answer";${entry}`,
  }), { viewport: { width: 700, height: 800 } })
  page.setDefaultTimeout(8_000)
  await page.getByTestId("shown-run").getByText("run-new").waitFor()
  await settled(page)
  assert.equal(await page.getByText("Run interrupted", { exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Repeat" }).count(), 0)
  const stored = await page.evaluate(() => Object.values(localStorage))
  assert.ok(stored.includes("run-new") && !stored.includes("run-old"), JSON.stringify(stored))
  assert.deepEqual(errors.filter((line: string) => !line.includes("503")), [])
})
