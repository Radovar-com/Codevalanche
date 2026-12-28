/**
 * Gap 8.1 of the Premium Onboarding handoff: the permission level the walk
 * stores did not reach a run, because that resolution lives in the composer
 * container, which several lanes were rewriting at the time.
 *
 * The seam is wired now. These pins keep it wired, and keep the copy honest
 * about it — the two must move together, because a step that promises "new runs
 * start with it" while nothing reads the record is the exact false claim the
 * whole feature is built to avoid.
 *
 * #99 (owner, 11 Oct 2026: "DA APROB"): the walk no longer stores a level at
 * all. The pins below now hold the stronger form: nothing from onboarding can
 * reach a run, a value an older build stored is ignored, and with nothing
 * picked in the composer a task starts on the harness's own setting (#54).
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID } from "../../lib/ai/codevalancheNativePermission.ts"
import * as onboardingSettings from "../../lib/desktop/onboarding/codevalancheOnboardingSettings.ts"
import { CODEVALANCHE_ONBOARDING_STEPS } from "../../lib/desktop/onboarding/codevalancheOnboardingSteps.ts"
import { resolveCodevalancheStudioPermissionModeSelection } from "../../app/studio/_components/codevalancheStudioPermissionModes.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const CONTAINER = "app/studio/_components/containers/AgentChatContainer.tsx"
// The expression that decides a run's native permission lives in the hook the
// container delegates to (extracted from the container by 1b05702f0, 2026-09-27).
const PERMISSION_STATE = "app/studio/_components/containers/useAgentChatNativePermissionState.ts"

function containerSource(): string {
  return [CONTAINER, "app/studio/_components/containers/useAgentChatModelAccess.ts"].map(file => readFileSync(path.join(ROOT, file), "utf8")).join("\n")
}

function permissionStateSource(): string {
  return readFileSync(path.join(ROOT, PERMISSION_STATE), "utf8")
}

test("the composer takes a run's permission from the scoped preference hook, not from onboarding", () => {
  const container = containerSource()
  // The composer's permission must come from the hook that owns the scoped
  // resolution; the container must not re-derive it from the onboarding record.
  assert.match(
    container,
    /import \{[^}]*\buseAgentChatNativePermissionPreference\b[^}]*\} from "\.\/useAgentChatNativePermissionState"/,
    "the container no longer imports the scoped permission hook",
  )
  assert.match(
    container,
    /const \{ nativePermission\b[^}]*\} = useAgentChatNativePermissionPreference\(/,
    "the container no longer takes nativePermission from the scoped permission hook",
  )
  assert.doesNotMatch(container, /resolveCodevalancheOnboardingDefaultNativePermission/)
})

test("the composer resolves a run's permission through its scoped workspace preference", () => {
  const source = permissionStateSource()

  // The seam must be in the expression that actually produces
  // `nativePermission`, not merely imported somewhere in a four-thousand-line
  // file. An onboarding-wide setting must not cross user/workspace boundaries.
  // Bounded STRUCTURALLY, not by a character count, and CRLF-tolerant.
  //
  // The first version of this pin used `[\s\S]{0,600}?\n {4}: null` and had two
  // independent reasons never to match. (1) the composer source is a CRLF
  // file, so the line break before `: null` is `\r\n` and a bare `\n {4}` can
  // never sit against it. (2) The expression measures 820 characters today —
  // it grew past the 600 cap when `appStored`, `conversationModeId`,
  // `entryPoint` and `catalog` were threaded through it. So the pin reported
  // "the nativePermission expression could not be located" for a seam that was
  // in fact wired correctly, and had been failing quietly ever since.
  //
  // Requiring every intervening line to be indented cannot slide past the end
  // of the statement and cannot go stale when the argument list grows again;
  // `\r?\n` survives either line ending if the file is ever normalised.
  const expression = source.match(
    /const nativePermission = selectedHarnessId\b.*\r?\n(?: {4,}.*\r?\n)+? {4}: null/,
  )?.[0]
  assert.ok(expression, "the nativePermission expression could not be located")
  assert.match(
    expression,
    /readStoredWorkspaceNativePermissionPreference/,
    "the workspace preference is read, but not where the run's permission is decided",
  )
  assert.match(expression, /resolveWorkspaceNativePermissionPreference/)
  assert.match(expression, /explicitlySelected: pickedPermission\b/)
  assert.match(source, /const currentPick = selectedHarnessId \? nativePermissionsByHarness\[selectedHarnessId\] : null/)
  assert.match(source, /const pickedPermission = currentPick \?\? restricted\b/)
  assert.doesNotMatch(expression, /resolveCodevalancheOnboardingDefaultNativePermission/)
})

const ADVERTISED = {
  "claude-code": ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"],
  codex: [":read-only", ":workspace", ":danger-full-access"],
} as const

test("with nothing stored onboarding never invents a native harness selection", () => {
  // #99: onboarding has no resolver to stand in front of the composer any more.
  assert.equal("resolveCodevalancheOnboardingDefaultNativePermission" in onboardingSettings, false)
  assert.equal("applyCodevalancheOnboardingPermissionChoice" in onboardingSettings, false)
  for (const harnessId of ["claude-code", "codex"] as const) {
    assert.deepEqual(
      resolveCodevalancheStudioPermissionModeSelection({ harnessId, advertisedModeIds: ADVERTISED[harnessId], entryPoint: "project" }),
      { modeId: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, source: "harness-default" },
    )
  }
})

test("stored onboarding levels never translate into a native harness permission", () => {
  for (const choiceId of ["full", "plan", "ask"] as const) {
    // #99: a level an older build wrote is dropped on read, so nothing can carry it to a run.
    const onboarding = onboardingSettings.normalizeCodevalancheOnboardingSettings({
      permissionChoiceId: choiceId,
      permissionChosenAt: "2026-08-24T12:00:00.000Z",
    })
    assert.equal("permissionChoiceId" in onboarding, false, `${choiceId} survived the read`)
    assert.equal(Object.values(onboarding).includes(choiceId), false, `${choiceId} survived the read`)
    for (const harnessId of ["claude-code", "codex"] as const) {
      assert.equal(
        resolveCodevalancheStudioPermissionModeSelection({ harnessId, advertisedModeIds: ADVERTISED[harnessId], entryPoint: "project" }).modeId,
        CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID,
        `${choiceId} must not become ${harnessId} execution data`,
      )
    }
  }
})

test("an unknown harness is refused rather than given someone else's permission", () => {
  for (const harnessId of ["grok", null] as const) {
    assert.deepEqual(
      resolveCodevalancheStudioPermissionModeSelection({ harnessId, advertisedModeIds: [], entryPoint: "project" }),
      { modeId: null, source: "harness-default" },
    )
  }
})

test("the permission step's copy does not promise an onboarding-wide run default", () => {
  // #99 (owner, 11 Oct 2026): there is no permission step left to promise anything,
  // and no other step may take its promise over.
  assert.equal(CODEVALANCHE_ONBOARDING_STEPS.some((entry) => (entry.id as string) === "permissions"), false)
  for (const step of CODEVALANCHE_ONBOARDING_STEPS) {
    const copy = `${step.dataUse}\n${step.successCriterion}`
    assert.doesNotMatch(copy, /new runs start (from|with) it/i, step.id)
    assert.doesNotMatch(copy, /shield control/i, step.id)
  }
})

test("RED CONTROL: the wiring pin fails against an onboarding-wide expression", () => {
  // The shape this test used to see. If the assertion above could pass on it,
  // the pin would be decorative.
  const unwired = `  const nativePermission = selectedHarnessId
    ? nativePermissionsByHarness[selectedHarnessId] ?? resolveCodevalancheOnboardingDefaultNativePermission({}, selectedHarnessId)
    : null`
  const expression = unwired.match(
    /const nativePermission = selectedHarnessId[\s\S]{0,600}?\n {4}: null/,
  )?.[0]
  assert.ok(expression, "the control expression should still be locatable")
  assert.ok(
    !/readStoredWorkspaceNativePermissionPreference/.test(expression),
    "the pin cannot tell a scoped composer from an onboarding-wide one",
  )
})
