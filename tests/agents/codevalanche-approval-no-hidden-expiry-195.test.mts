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
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import {
  CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS,
  clearCodevalancheWorkspaceComputerUseSession,
  readCodevalancheWorkspaceComputerUseSession,
  recordCodevalancheWorkspaceNativeComputerUseSession,
  settleCodevalancheWorkspaceComputerUseDecision,
} from "../../lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts"
import {
  describeCodevalancheAgentFailure,
  formatCodevalancheAgentFailureClassSentence,
} from "../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN, CODEVALANCHE_STUDIO_MESSAGES_RO } from "../helpers/localizedTexts.mts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { localizeCodevalancheRunStatusBody } from "../../lib/localization/codevalancheRunStatusCopy.ts"

const ELEVEN_MINUTES = 11 * 60_000
const workspaceId = "approval-195-workspace"

/** The row of a question asked in the conversation, as the runtime writes it. */
function askInTheConversation() {
  clearCodevalancheWorkspaceComputerUseSession(workspaceId)
  recordCodevalancheWorkspaceNativeComputerUseSession({
    workspaceId,
    sessionId: "pending-approval-195-run",
    status: "waiting_app_approval",
    appId: "app-notepad",
    appDisplayName: "Notepad.exe",
    controlTier: "full",
    targetId: "window-1",
    targetTitle: "Untitled - Notepad",
    action: null,
    pendingDecision: { kind: "app_access", nonce: "nonce-195", answerIn: "conversation" },
    failure: null,
  })
}

test("#195: a Computer Use question in the conversation is still answerable after 11 minutes and an Activity poll", () => {
  askInTheConversation()
  // The person comes back after 11 minutes; the Activity panel polls first.
  assert.ok(ELEVEN_MINUTES > CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS)
  const later = Date.now() + ELEVEN_MINUTES
  assert.equal(readCodevalancheWorkspaceComputerUseSession(workspaceId, later)?.status, "waiting_app_approval",
    "a question still waiting for its answer is not aged out")
  const settled = settleCodevalancheWorkspaceComputerUseDecision({
    workspaceId, nonce: "nonce-195", decision: "allow_once", nowMs: later,
  })
  assert.equal(settled.ok, true, "the late Allow finds its question")
  assert.equal(readCodevalancheWorkspaceComputerUseSession(workspaceId, later)?.status, "observing")
})

test("#195: once the question is answered or withdrawn, the row ages out as before (bounded memory)", () => {
  askInTheConversation()
  settleCodevalancheWorkspaceComputerUseDecision({ workspaceId, nonce: "nonce-195", decision: "deny" })
  assert.equal(readCodevalancheWorkspaceComputerUseSession(workspaceId)?.status, "stopped")
  assert.equal(readCodevalancheWorkspaceComputerUseSession(workspaceId, Date.now() + ELEVEN_MINUTES), null)
  assert.equal(readCodevalancheWorkspaceComputerUseSession(workspaceId), null, "the stale row is gone")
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
