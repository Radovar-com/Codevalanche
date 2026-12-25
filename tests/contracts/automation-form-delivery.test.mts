import assert from "node:assert/strict"
import test from "node:test"
import {
  buildAutomationRetryPolicyFromForm, buildAutomationTriggerFromForm, EMPTY_AUTOMATION_FORM,
} from "../../app/studio/_components/codevalancheStudioAutomationFormState.ts"
import { normalizeCodevalancheDesktopAutomationMisfirePolicy } from "../../lib/desktop/codevalancheDesktopAutomationTypes.ts"
import type { MisfirePolicyV1, RetryPolicyV1, ScheduleSpecV1 } from "../../lib/generated/contracts/automation-delivery/types.ts"

test("the Studio form preserves scheduled presets and keeps manual triggers separate", () => {
  const scheduled: ScheduleSpecV1["preset"][] = ["hourly", "daily", "weekdays", "weekly"]
  for (const preset of scheduled) {
    const trigger = buildAutomationTriggerFromForm({ ...EMPTY_AUTOMATION_FORM, preset })
    assert.equal(trigger.type, "schedule")
    assert.equal(trigger.preset, preset)
  }
  assert.deepEqual(buildAutomationTriggerFromForm({ ...EMPTY_AUTOMATION_FORM, preset: "manual" }), { type: "manual" })
})

test("delivery policy choices survive the form conversion", () => {
  for (const retryStrategy of ["none", "fixed", "exponential"] as const) {
    const policy: RetryPolicyV1 = buildAutomationRetryPolicyFromForm({
      ...EMPTY_AUTOMATION_FORM, retryStrategy, retryMaxAttempts: "4",
    })
    assert.equal(policy.strategy, retryStrategy)
  }
  for (const choice of ["run_once", "skip"] as const) {
    const policy: MisfirePolicyV1 = normalizeCodevalancheDesktopAutomationMisfirePolicy(choice)
    assert.equal(policy, choice)
  }
})
