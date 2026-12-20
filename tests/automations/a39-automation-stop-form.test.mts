import assert from "node:assert/strict"
import test from "node:test"
import {
  buildAutomationFormFromItem,
  EMPTY_AUTOMATION_FORM,
} from "../../app/studio/_components/codevalancheStudioAutomationFormState.ts"
import type { CodevalancheStudioAutomationListItem } from "../../app/studio/_components/codevalancheStudioAutomationsData.ts"
import {
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY,
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY,
} from "../../lib/desktop/codevalancheDesktopAutomationTypes.ts"

test("A39 loads the stop condition when editing a scheduled automation", () => {
  const item: CodevalancheStudioAutomationListItem = {
    automation: {
      id: "atm_synthetic",
      slug: "synthetic-inventory",
      name: "Synthetic inventory",
      description: "",
      instructions: "Check the entries.",
      stopCondition: "All entries are verified.",
      trigger: { type: "schedule", preset: "hourly", time: "0:01" },
      modelId: "synthetic:selected",
      workspaceId: "synthetic-project",
      workspaceRoot: "C:/synthetic",
      executionLocality: "local",
      runMode: "local",
      connectionId: "synthetic",
      harnessId: "synthetic",
      reasoningEffort: null,
      enabled: true,
      retryPolicy: CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY,
      misfirePolicy: "run_once",
      cooldown: CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY,
      revision: 1,
      createdAt: "2026-11-19T10:00:00.000Z",
      updatedAt: "2026-11-19T10:00:00.000Z",
    },
    scheduleLabel: "Hourly",
    nextRunAt: "2026-11-19T10:01:00.000Z",
    running: false,
    runningRunId: null,
    cancelRequested: false,
    lastRun: null,
    currentAttempt: 1,
    pendingRetry: null,
    retryAttemptsExhausted: false,
    cooldownUntil: null,
  }

  assert.equal(buildAutomationFormFromItem(item).stopCondition, "All entries are verified.")
  assert.equal(buildAutomationFormFromItem({
    ...item,
    automation: { ...item.automation, stopCondition: undefined },
  }).stopCondition, "")
  assert.equal(EMPTY_AUTOMATION_FORM.stopCondition, "")
})
