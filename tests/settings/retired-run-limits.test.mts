import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { createDefaultCodevalancheDesktopComposerSettings, normalizeCodevalancheDesktopComposerSettings } from "../../lib/desktop/settings/notificationAndComposerSettings.ts"

test("an old settings file with run limits opens, and the interface has no such setting", () => {
  const old = { followUpBehavior: "steer", autoContinueNonCriticalQuestions: true, autoContinueWaitMinutes: 9, runMaxSteps: 500, runMaxTokens: "damaged" }
  const read = normalizeCodevalancheDesktopComposerSettings(old)
  assert.deepEqual([read.followUpBehavior, read.autoContinueNonCriticalQuestions, read.autoContinueWaitMinutes], ["steer", true, 9])
  for (const settings of [read, createDefaultCodevalancheDesktopComposerSettings()]) {
    assert.deepEqual(Object.keys(settings).filter((key) => key.startsWith("runMax")), [])
  }
})

test("searching Settings for a run limit does not lead to the composer section, which has none", () => {
  const navigation = readFileSync(path.resolve(import.meta.dirname, "../../app/studio/settings/_components/codevalancheDesktopSettingsNavigation.ts"), "utf8")
  const entry = navigation.split('id: "composer-behavior"')[1]?.split("id: ")[0] ?? ""
  assert.match(entry, /keywords: "composer follow-up/u)
  assert.doesNotMatch(entry, /limit|budget|token|steps/u)
})
