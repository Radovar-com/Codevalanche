/**
 * Q54 / Q55 / Q56 (QA night, 25 Sep 2026) — Settings ▸ Setup Guide.
 *
 * Q54: "No task run yet" after dozens of runs: the row counted only review
 * decisions, and with a level that approves by itself there are none.
 * Q55: "No permission level chosen" while the composer ran every task at
 * "Approve for me": the row read only the walk's own choice, which this build
 * can no longer translate, so it was unset for everyone.
 * Q56: technical titles ("Read and acknowledged — Connected", "Last seen
 * connected, not re-checked") and no row said which step it was about.
 *
 * #99 (owner, 11 Oct 2026, "DA APROB"): the Q55 row is removed together with
 * the onboarding permission choice; its two tests now pin that absence and the
 * composer starting on the harness's own setting (#54).
 */
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

import { resolveCodevalancheOnboardingCheck } from "../../lib/desktop/onboarding/codevalancheOnboardingChecks.ts"
import {
  createEmptyCodevalancheOnboardingEvidence,
  type CodevalancheOnboardingEvidence,
} from "../../lib/desktop/onboarding/codevalancheOnboardingEvidence.ts"
import { createCodevalancheOnboardingProgress } from "../../lib/desktop/onboarding/codevalancheOnboardingProgress.ts"
import {
  CODEVALANCHE_ONBOARDING_STATE_PRESENTATION,
  CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS,
  describeCodevalancheOnboardingCheckForScreenReader,
} from "../../lib/desktop/onboarding/codevalancheOnboardingPresentation.ts"
import { readCodevalancheOnboardingRunConversationCount } from "../../lib/desktop/onboarding/codevalancheOnboardingSources.ts"
import { CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS } from "../../lib/desktop/onboarding/codevalancheOnboardingSteps.ts"
import { CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID } from "../../lib/ai/codevalancheNativePermission.ts"
import { resolveCodevalancheStudioPermissionModeSelection } from "../../app/studio/_components/codevalancheStudioPermissionModes.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const OBSERVED_AT = "2026-09-25T00:00:00.000Z"

function evidenceWith(patch: Partial<CodevalancheOnboardingEvidence>): CodevalancheOnboardingEvidence {
  return { ...createEmptyCodevalancheOnboardingEvidence(), ...patch }
}

test("a task that ran is a task that ran, with or without a review decision", () => {
  const firstTask = {
    state: "read" as const, observedAt: OBSERVED_AT, error: null,
    reviewDecisionCount: 0, latestDecisionPath: null, latestDecision: null, changedFileCount: 0,
  }
  const ran = resolveCodevalancheOnboardingCheck("first_task", evidenceWith({
    firstTask: { ...firstTask, runConversationCount: 23 },
  }), createCodevalancheOnboardingProgress())
  assert.equal(ran.state, "satisfied")
  assert.equal(ran.headline, "You have run a task")
  assert.match(ran.evidenceLine ?? "", /23/)
  assert.doesNotMatch(`${ran.headline} ${ran.detail}`, /No task run yet/)

  const none = resolveCodevalancheOnboardingCheck("first_task", evidenceWith({
    firstTask: { ...firstTask, runConversationCount: 0 },
  }), createCodevalancheOnboardingProgress())
  assert.equal(none.state, "attention", "zero runs anywhere is still the honest \"not yet\"")
})

test("runs are counted from the projects' conversation lists; an unreadable list is not a zero", () => {
  assert.equal(readCodevalancheOnboardingRunConversationCount([
    { ok: true, conversations: [{ id: "a", lastRunId: "run-1" }, { id: "b", lastRunId: null }] },
    { ok: true, conversations: [{ id: "c", lastRunId: "run-2" }] },
    { ok: false, error: "denied" },
    null,
  ]), 2)
  assert.equal(readCodevalancheOnboardingRunConversationCount([{ ok: false }, null]), null)
  assert.equal(readCodevalancheOnboardingRunConversationCount([]), null)
})

test("#99: no permission row; a new task starts on the harness's own setting, shown in the composer", () => {
  // Was "the permission row reports the level a new task really starts at" (Q55).
  assert.equal((CODEVALANCHE_ONBOARDING_CHECKED_STEP_IDS as readonly string[]).includes("permissions"), false)
  assert.equal("permissions" in CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS, false)
  for (const [harnessId, advertisedModeIds] of [
    ["claude-code", ["auto", "manual", "acceptEdits", "plan", "bypassPermissions"]],
    ["codex", [":read-only", ":workspace", ":danger-full-access"]],
  ] as const) {
    assert.deepEqual(
      resolveCodevalancheStudioPermissionModeSelection({ harnessId, advertisedModeIds, entryPoint: "project" }),
      { modeId: CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, source: "harness-default" },
    )
  }
})

test("#99: the Setup Guide's copy of the composer's last-pick reader is gone; the composer keeps its own", () => {
  // Was "the composer's stored last pick is read in each shape it was written in" (Q55).
  assert.equal(existsSync(path.join(ROOT, "app/studio/_components/onboarding/codevalancheOnboardingComposerLevels.ts")), false)
  const storage = readFileSync(path.join(ROOT, "app/studio/_components/containers/studioComposerDraftStorage.ts"), "utf8")
  assert.match(storage, /export function readStoredAppNativePermissionPreference\(/)
  assert.match(storage, /export function readStoredWorkspaceNativePermissionPreference\(/)
})

test("rows open with a plain title, and the conclusions read as sentences", () => {
  const privacy = resolveCodevalancheOnboardingCheck("privacy", evidenceWith({
    privacy: { state: "read", observedAt: OBSERVED_AT, error: null, acknowledged: true },
  }), createCodevalancheOnboardingProgress())
  assert.equal(privacy.headline, "You have read what stays on this computer")
  assert.equal(CODEVALANCHE_ONBOARDING_STATE_PRESENTATION.satisfied.label, "Done")

  const stale = resolveCodevalancheOnboardingCheck("providers", evidenceWith({
    providers: {
      state: "read", observedAt: OBSERVED_AT, stale: true, error: null,
      harnesses: [{ harnessId: "codex", label: "Codex", installed: true, version: "0.156.0", signedIn: true, accountRef: null, connection: "ready", message: "Ready." }],
    },
  }), createCodevalancheOnboardingProgress())
  // Lot D · D2 (Q71): the title names the tools it is true of.
  assert.equal(stale.headline, "Signed in when last checked: Codex")

  const sentence = describeCodevalancheOnboardingCheckForScreenReader(privacy, { stepTitle: "Privacy", stateLabel: "Done" })
  assert.match(sentence, /^Privacy\. Done\. You have read what stays on this computer\./)
  // The measured fact is read as it is: an English lead-in would break every other language.
  assert.ok(stale.evidenceLine)
  const measured = describeCodevalancheOnboardingCheckForScreenReader(stale, { stepTitle: "Unelte AI", stateLabel: "De verificat" })
  assert.ok(measured.endsWith(`${stale.detail} ${stale.evidenceLine}.`), measured)

  const row = readFileSync(path.join(ROOT, "app/studio/_components/onboarding/CodevalancheOnboardingCheckRow.tsx"), "utf8")
  assert.match(row, /settingsT\(CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS\[input\.check\.stepId\]\)/)
  const badge = readFileSync(path.join(ROOT, "app/studio/_components/onboarding/CodevalancheOnboardingStateBadge.tsx"), "utf8")
  assert.match(badge, /settingsT\(presentation\.labelKey\)/)
})

test("every title, state word and new sentence is translated in all 17 Settings bundles", async () => {
  const keys = [
    ...Object.values(CODEVALANCHE_ONBOARDING_STEP_TITLE_KEYS),
    ...Object.values(CODEVALANCHE_ONBOARDING_STATE_PRESENTATION).map((presentation) => presentation.labelKey),
    "settings.setup.check.privacy.read",
    "settings.setup.check.providers.signedInWhenLastChecked",
    "settings.setup.check.firstTask.ran",
    "settings.setup.check.firstTask.ranDetail",
    "settings.setup.check.firstTask.ranEvidence",
  ]
  const directory = path.join(ROOT, "lib/localization/bundles")
  const files = readdirSync(directory).filter((name) => name.endsWith("Settings.ts"))
  assert.equal(files.length, 18)
  const missing: string[] = []
  for (const file of files) {
    const bundle = await import(pathToFileURL(path.join(directory, file)).href) as Record<string, unknown>
    const messages = Object.values(bundle).find((value) => value && typeof value === "object") as Record<string, unknown>
    for (const key of keys) if (typeof messages[key] !== "string" || !(messages[key] as string).trim()) missing.push(`${file}: ${key}`)
    if (!String(messages["settings.setup.check.firstTask.ranEvidence"]).includes("{count}")) missing.push(`${file}: {count}`)
  }
  assert.deepEqual(missing, [])
})
