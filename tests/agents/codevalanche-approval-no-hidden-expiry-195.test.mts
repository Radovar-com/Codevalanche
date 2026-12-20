/**
 * #195 (13 Oct 2026): an approval never expires silently.
 *
 * Measured on the native side: the Claude CLI's permission prompt and the Codex
 * app-server's approval requests wait for the answer as long as the person
 * takes, and the desktop bridge that carries them has no clock either -- it
 * ends only with the answer or with the run. So there is no deadline to show.
 * Two things on our side behaved as if there were one:
 *
 *  - the Computer Use row of a question asked in the conversation was dropped
 *    from the registry 10 minutes after it was written, the first time any
 *    Activity poll read it. A late Allow then found nothing to settle and the
 *    agent read "could not apply the answer ... Ask again";
 *  - an answer that reached no one (`native_approval_expired`,
 *    `native_approval_not_delivered`: the agent that asked is gone) read as
 *    "This action needs approval", which asks for the very approval nothing
 *    was waiting for.
 */
import assert from "node:assert/strict"
import test, { mock } from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION as version,
  type CodevalancheComputerUseApplication,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
} from "../../lib/desktop/codevalancheDesktopComputerUseProtocol.ts"
import type { CodevalancheDesktopComputerUseHostPort } from "../../lib/desktop/codevalancheDesktopComputerUseAuthority.ts"
import {
  createCodevalancheDesktopComputerUseRuntime,
  type CodevalancheComputerUseAppApprovalDecision,
} from "../../lib/desktop/codevalancheDesktopComputerUseRuntime.ts"
import {
  CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS,
  clearCodevalancheWorkspaceComputerUseSession,
  readCodevalancheWorkspaceComputerUseSession,
} from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import {
  clearCodevalancheDesktopNativeApprovalsForTest,
  hasCodevalancheDesktopNativeApprovalWaiter,
  resolveCodevalancheDesktopNativeApproval,
  waitForCodevalancheDesktopNativeApproval,
} from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import {
  describeCodevalancheAgentFailure,
  formatCodevalancheAgentFailureClassSentence,
} from "../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { localizeCodevalancheRunStatusBody } from "../../lib/localization/codevalancheRunStatusCopy.ts"

const ELEVEN_MINUTES = 11 * 60_000

function computerUseFixture() {
  const workspaceId = "approval-195-workspace"
  const runId = "approval-195-run"
  clearCodevalancheWorkspaceComputerUseSession(workspaceId)
  const app: CodevalancheComputerUseApplication = {
    id: "app-notepad",
    identity: { canonicalId: "windows-exe:notepad.exe", digest: "d".repeat(64) },
    displayName: "Notepad.exe",
    isRunning: true,
    windows: [{ id: "window-1", appId: "app-notepad", title: "Untitled - Notepad", bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1, controlTier: "full" }],
  }
  const rules: Array<Record<string, unknown>> = []
  const host: CodevalancheDesktopComputerUseHostPort = {
    async request(envelope) {
      const request = envelope.request
      const reply = (response: CodevalancheComputerUseResponseEnvelope["response"]) =>
        ({ protocolVersion: version, requestId: envelope.requestId, response })
      switch (request.type) {
        case "hello":
          return reply({ type: "hello", capabilities: { platform: "windows", capture: true, accessibility: true, input: true, globalEscape: true, screenRecordingPermission: "not_required", accessibilityPermission: "granted" } })
        case "list_apps":
          return reply({ type: "apps", apps: [app] })
        case "list_rules":
          return reply({ type: "rules", rules: rules as never })
        case "upsert_rule":
          rules.push(request.rule as Record<string, unknown>)
          return reply({ type: "rule_updated", rule: request.rule as never, invalidatedSessionIds: [], activeSessionIds: [] })
        case "begin_session":
          if (!rules.some((rule) => rule.decision === "allow")) {
            return reply({ type: "error", error: { code: "app_approval_required", message: "approval", retryable: true } })
          }
          return reply({ type: "session_started", session: { id: "session-195", runId: envelope.runId, turnId: envelope.turnId, target: app.windows[0]!, startedAtMs: 1 } })
        case "stop_session":
          return reply({ type: "session_stopped", sessionId: String(request.sessionId), reason: String(request.reason) })
        default:
          return reply({ type: "error", error: { code: "request_invalid", message: `unexpected ${request.type}`, retryable: false } })
      }
    },
    stop: async () => {},
    onEvent: () => () => {},
  }
  const runtime = createCodevalancheDesktopComputerUseRuntime({
    env: {},
    host,
    readSettingsEnabled: async () => true,
    approvalTimeoutMs: 10,
    log: () => {},
  })
  runtime.bindRunWorkspace(runId, workspaceId)
  let serial = 0
  const request = (body: Record<string, unknown> & { type: string }) => runtime.host.request({
    protocolVersion: version,
    requestId: `approval-195-${++serial}`,
    runId,
    turnId: "turn-1",
    request: body,
  } satisfies CodevalancheComputerUseRequestEnvelope)
  let answer: (decision: CodevalancheComputerUseAppApprovalDecision) => void = () => {}
  runtime.attachRunApprover(runId, () => new Promise((resolve) => { answer = resolve }))
  return {
    workspaceId,
    rules,
    request,
    begin: () => request({ type: "begin_session", appId: app.id, windowId: "window-1", grantId: "grant-195-1" }),
    answer: (decision: CodevalancheComputerUseAppApprovalDecision) => answer(decision),
  }
}

test("#195: a Computer Use question in the conversation is still answerable after 11 minutes and an Activity poll", async () => {
  const f = computerUseFixture()
  await f.request({ type: "list_apps" })
  const pending = f.begin()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "waiting_app_approval")

  // The person comes back after 11 minutes; the Activity panel polls first.
  assert.ok(ELEVEN_MINUTES > CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS)
  const late = readCodevalancheWorkspaceComputerUseSession(f.workspaceId, Date.now() + ELEVEN_MINUTES)
  assert.equal(late?.status, "waiting_app_approval", "a question still waiting for its answer is not aged out")

  f.answer("allow_once")
  const resumed = await pending
  assert.equal(resumed.response.type, "session_started",
    `the late Allow resumes the call instead of "could not apply": ${JSON.stringify(resumed.response)}`)
  assert.equal(f.rules.length, 1)
})

test("#195: once the question is answered or withdrawn, the row ages out as before (bounded memory)", async () => {
  const f = computerUseFixture()
  await f.request({ type: "list_apps" })
  const pending = f.begin()
  await new Promise((resolve) => setTimeout(resolve, 0))
  f.answer("deny")
  await pending
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId)?.status, "stopped")
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId, Date.now() + ELEVEN_MINUTES), null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(f.workspaceId), null, "the stale row is gone")
})

test("#195: the native approval bridge has no clock -- it waits an hour, then still delivers the answer", async (t) => {
  clearCodevalancheDesktopNativeApprovalsForTest()
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-10-13T10:00:00.000Z") })
  t.after(() => { mock.timers.reset(); clearCodevalancheDesktopNativeApprovalsForTest() })
  const controller = new AbortController()
  const waiting = waitForCodevalancheDesktopNativeApproval({
    runId: "run-195", approvalId: "approval-195", harnessId: "claude-code", method: "can_use_tool", scope: "fs.write", signal: controller.signal,
  })
  mock.timers.tick(60 * 60_000)
  assert.equal(hasCodevalancheDesktopNativeApprovalWaiter({ runId: "run-195", approvalId: "approval-195", scope: "fs.write" }), true)
  assert.equal(resolveCodevalancheDesktopNativeApproval({ runId: "run-195", approvalId: "approval-195", scope: "fs.write", decision: "allow_once" }), true)
  assert.equal(await waiting, "allow_once")
})

test("#195: an answer that reached no one reads 'no longer waiting', never 'needs approval'", () => {
  const sentence = CODEVALANCHE_STUDIO_MESSAGES_EN["studio.runRefusal.answerNotNeeded"]
  for (const code of ["native_approval_expired", "native_approval_not_delivered"]) {
    assert.equal(formatCodevalancheAgentFailureClassSentence(code, code), sentence, code)
    assert.notEqual(formatCodevalancheAgentFailureClassSentence(code, code), CODEVALANCHE_STUDIO_MESSAGES_EN["studio.runStatus.failureApprovalNeeded"], code)
    assert.equal(describeCodevalancheAgentFailure(code, code), `${sentence} (${code})`, code)
  }
  const ro = createCodevalancheTranslator("ro")
  assert.equal(
    localizeCodevalancheRunStatusBody(`The run failed: ${sentence}`, ro),
    ro.t("studio.runStatus.runFailedBecause", { reason: CODEVALANCHE_STUDIO_MESSAGES_RO["studio.runRefusal.answerNotNeeded"] }),
  )
})
