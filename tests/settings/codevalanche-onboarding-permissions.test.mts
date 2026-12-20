import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID } from "../../lib/ai/codevalancheNativePermission.ts"
import { resolveCodevalancheOnboardingCheck } from "../../lib/desktop/onboarding/codevalancheOnboardingChecks.ts"
import { createEmptyCodevalancheOnboardingEvidence } from "../../lib/desktop/onboarding/codevalancheOnboardingEvidence.ts"
import { advanceCodevalancheOnboarding, beginCodevalancheOnboardingWalk } from "../../lib/desktop/onboarding/codevalancheOnboardingMachine.ts"
import { CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS } from "../../lib/desktop/onboarding/codevalancheOnboardingPresentation.ts"
import { createCodevalancheOnboardingProgress } from "../../lib/desktop/onboarding/codevalancheOnboardingProgress.ts"
import {
  normalizeCodevalancheOnboardingSettings,
  readCodevalancheOnboardingSettings,
} from "../../lib/desktop/onboarding/codevalancheOnboardingSettings.ts"
import {
  CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS,
  CODEVALANCHE_ONBOARDING_SLIDE_IDS,
  CODEVALANCHE_ONBOARDING_STEP_IDS,
  CODEVALANCHE_ONBOARDING_STEPS,
} from "../../lib/desktop/onboarding/codevalancheOnboardingSteps.ts"
import { resolveCodevalancheStudioPermissionModeSelection } from "../../app/studio/_components/codevalancheStudioPermissionModes.ts"

/**
 * #99 (owner, 11 Oct 2026: "DA APROB"): THE ONBOARDING PERMISSION CHOICE (Ask /
 * Plan / Full access) IS REMOVED. It was a level Codevalanche named in its own
 * words and could never hand to a harness (#54: the harness's own setting
 * wins). The step, its Setup Guide row, its stored preference and the dead
 * lookup behind it are gone; a value stored by an older build is ignored, and
 * the composer starts from the harness's own default.
 *
 * (This file pinned the three levels until 11 Oct 2026; it now pins their absence.)
 */

const ROOT = path.resolve(import.meta.dirname, "../..")
const NOW = "2026-10-11T09:00:00.000Z"

test("#99: there is no Ask / Plan / Full access step any more, in the walk or in the Setup Guide", () => {
  assert.equal(existsSync(path.join(ROOT, "lib/desktop/onboarding/codevalancheOnboardingPermissions.ts")), false)
  assert.equal((CODEVALANCHE_ONBOARDING_STEP_IDS as readonly string[]).includes("permissions"), false)
  assert.equal(CODEVALANCHE_ONBOARDING_STEPS.some((step) => (step.id as string) === "permissions"), false)
  assert.equal((CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS as readonly string[]).includes("permissions"), false)
  assert.equal("permissions" in CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS, false)
  assert.equal("permissions" in createEmptyCodevalancheOnboardingEvidence(), false)
  for (const step of CODEVALANCHE_ONBOARDING_STEPS) {
    assert.doesNotMatch(`${step.summary} ${step.purpose} ${step.why}`, /Ask, Plan, or Full access/u, step.id)
  }
  // The rows the Setup Guide shows are exactly the remaining checks.
  const evidence = createEmptyCodevalancheOnboardingEvidence()
  const progress = createCodevalancheOnboardingProgress()
  for (const stepId of CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS) {
    assert.equal(resolveCodevalancheOnboardingCheck(stepId, evidence, progress).stepId, stepId)
  }
})

test("#99: a preference stored by an older build is ignored, never read as a level", () => {
  const stored = { permissionChoiceId: "full", permissionChosenAt: NOW, privacyAcknowledgedAt: NOW, modelPathId: null }
  const onboarding = normalizeCodevalancheOnboardingSettings(stored)
  assert.equal("permissionChoiceId" in onboarding, false)
  assert.equal("permissionChosenAt" in onboarding, false)
  assert.equal(onboarding.privacyAcknowledgedAt, NOW, "everything else in the record is kept")
  assert.deepEqual(readCodevalancheOnboardingSettings({ onboarding: stored }), onboarding)
  const settingsModule = readFileSync(path.join(ROOT, "lib/desktop/onboarding/codevalancheOnboardingSettings.ts"), "utf8")
  assert.doesNotMatch(settingsModule, /applyCodevalancheOnboardingPermissionChoice|resolveCodevalancheOnboardingDefaultNativePermission/u)
})

test("#99: the dead lookup the choice resolved through is gone", () => {
  const source = readFileSync(path.join(ROOT, "lib/ai/codevalancheNativePermission.ts"), "utf8")
  assert.doesNotMatch(source, /export function listCodevalancheNativePermissionOptions/u)
  assert.doesNotMatch(source, /export function defaultCodevalancheNativePermission\b/u)
  const hook = readFileSync(path.join(ROOT, "app/studio/_components/onboarding/useCodevalancheOnboardingEvidence.ts"), "utf8")
  assert.doesNotMatch(hook, /permissionChoiceId|readCodevalancheOnboardingPermissionsEvidence/u)
})

test("#99: the walk still completes cleanly, slide by slide, without the step", () => {
  let progress = beginCodevalancheOnboardingWalk({ progress: createCodevalancheOnboardingProgress(), now: NOW }).progress
  for (let index = 0; index < CODEVALANCHE_ONBOARDING_SLIDE_IDS.length; index += 1) {
    const result = advanceCodevalancheOnboarding({ progress, action: "continue", now: NOW })
    assert.equal(result.refused, null)
    progress = result.progress
  }
  assert.equal(progress.status, "completed")
  assert.deepEqual([...progress.completedStepIds], [...CODEVALANCHE_ONBOARDING_SLIDE_IDS])
})

test("#99: with nothing chosen in the composer, a new task starts on the harness's own setting", () => {
  for (const [harnessId, advertisedModeIds] of [
    ["claude-code", ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"]],
    ["codex", [":read-only", ":workspace", ":danger-full-access"]],
  ] as const) {
    for (const entryPoint of ["project", "new-project", "projectless-task"] as const) {
      assert.deepEqual(
        resolveCodevalancheStudioPermissionModeSelection({ harnessId, advertisedModeIds, entryPoint }),
        { modeId: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, source: "harness-default" },
        `${harnessId} / ${entryPoint}`,
      )
    }
  }
})

test("#99: no level copy is left to explain an agent's rights or name a harness, in any language", () => {
  // Successor of "every level explains what an agent may and may not do, and
  // names its risk" and "the description names no harness it cannot translate
  // the level for": with the levels gone, their words are gone too, from the
  // key registries and from all 17 Settings bundles.
  const LEVEL_KEY = /"settings\.setup\.(?:step|check)\.permissions\./u
  const settingsKeys = "lib/localization/settingsLocaleKeys"
  const fragments = readdirSync(path.join(ROOT, settingsKeys)).map((file) => `${settingsKeys}/${file}`)
  for (const file of ["lib/localization/codevalancheSettingsLocaleKeys.ts", "lib/localization/codevalancheSettingsSetupLocaleKeys.ts", ...fragments]) {
    assert.doesNotMatch(readFileSync(path.join(ROOT, file), "utf8"), LEVEL_KEY, file)
  }
  const bundles = readdirSync(path.join(ROOT, "lib/localization/bundles")).filter((name) => name.endsWith("Settings.ts"))
  assert.equal(bundles.length, 17)
  for (const name of bundles) {
    assert.doesNotMatch(readFileSync(path.join(ROOT, "lib/localization/bundles", name), "utf8"), LEVEL_KEY, name)
  }
})
