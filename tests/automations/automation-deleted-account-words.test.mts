import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { describeCodevalancheStudioAutomationRunFailure } from "../../app/studio/_components/codevalancheStudioAutomationsData.ts"
import { readCodevalancheAgentFailureSentenceKey } from "../../lib/agent/codevalancheAgentErrorPresentation.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as messages } from "../../lib/localization/bundles/enStudio.ts"

test("a run stopped because its account was deleted says so, in the list and in the conversation", () => {
  const code = "automation_connection_binding_unavailable"
  for (const recorded of [code, `${code}: ${code}`]) {
    assert.equal(describeCodevalancheStudioAutomationRunFailure(recorded), messages["studio.remaining.automation.error.connectionUnavailable"])
  }
  assert.equal(readCodevalancheAgentFailureSentenceKey(code), "studio.runStatus.failureAccountChanged")
})
