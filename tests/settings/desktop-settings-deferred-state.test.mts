import assert from "node:assert/strict"
import test from "node:test"
import { deferredSectionState } from "../../app/studio/settings/_components/desktopSettingsSectionState.ts"

test("the selected tab mounts immediately and visited tabs stay inactive until selected again", () => {
  const visited = new Set(["profile", "providers"] as const)
  assert.deepEqual(deferredSectionState("voice", "voice", visited), { active: true, mounted: true })
  assert.deepEqual(deferredSectionState("providers", "voice", visited), { active: false, mounted: true })
  assert.deepEqual(deferredSectionState("about", "voice", visited), { active: false, mounted: false })
  assert.deepEqual(deferredSectionState("profile", "profile", visited), { active: true, mounted: true })
  assert.deepEqual([...visited], ["profile", "providers"])
})

test("a previous desktop visit cannot mount a restricted tab after switching to browser policy", () => {
  const browser = { platform: "browser", pcSections: ["sourceControl"] } as const
  for (const section of ["profile", "providers", "voice", "setupGuide", "feedback", "about"] as const) {
    const visited = new Set([section])
    assert.deepEqual(deferredSectionState(section, "general", visited, browser), { active: false, mounted: false })
    assert.equal(deferredSectionState(section, section, visited, browser).mounted, false)
  }
})
