/**
 * Settings → Usage & Stats, MOUNTED with the answer the native host gives.
 * The page says since when it counts, names the agents that gave no token
 * count, and never prints a zero for something nobody counted.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { expect } from "@playwright/test"

import { describeCodevalancheProfileCoverage } from "../../app/studio/settings/_components/codevalancheProfileCoverage.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const DAY = { date: "2026-12-23", tokens: 0, runs: 0, unreportedRuns: 0 }
const EMPTY = {
  stats: { totalRuns: null, totalTokens: null, activeDays: null, currentStreakDays: null, longestStreakDays: null, firstActivityDate: null, lastActivityDate: null },
  heatmap: [DAY], providers: [], models: [],
  insights: { topProvider: null, peakDay: null, mostActiveHour: null, mostWorkedProject: null, topReasoning: null, totalThreads: null, totalPrompts: null },
  coverage: { countingSince: null, earlierUntil: null, unreportedRuns: 0, unreportedBy: [] },
}
const COUNTED = {
  stats: { totalRuns: 4, totalTokens: 1_500, activeDays: 2, currentStreakDays: 2, longestStreakDays: 2, firstActivityDate: "2026-12-22", lastActivityDate: "2026-12-23" },
  heatmap: [{ date: "2026-12-22", tokens: 0, runs: 3, unreportedRuns: 3 }, { date: "2026-12-23", tokens: 1_500, runs: 1, unreportedRuns: 0 }],
  providers: [{ driverId: "anthropic-cli", tokens: 1_500, runs: 1, unreportedRuns: 0 }, { driverId: "acp", tokens: 0, runs: 3, unreportedRuns: 3 }],
  models: [
    { driverId: "anthropic-cli", modelId: "claude-opus-5-6", tokens: 1_500, runs: 1, unreportedRuns: 0, percentOfTokens: 100 },
    { driverId: "acp", modelId: "unknown", tokens: 0, runs: 3, unreportedRuns: 3, percentOfTokens: 0 },
  ],
  insights: {
    topProvider: { driverId: "anthropic-cli", tokens: 1_500, runs: 1, percentOfTokens: 100 }, peakDay: { date: "2026-12-23", tokens: 1_500, runs: 1 },
    mostActiveHour: 9, mostWorkedProject: { title: "Atlas", promptCount: 4 }, topReasoning: null, totalThreads: 2, totalPrompts: 4,
  },
  coverage: { countingSince: "2026-12-22", earlierUntil: "2026-11-03", unreportedRuns: 3, unreportedBy: [{ driverId: "acp", runs: 3 }] },
}

test("the coverage sentences name the days and never claim more than was counted", () => {
  const cover = (countingSince: string | null, earlierUntil: string | null) =>
    describeCodevalancheProfileCoverage({ countingSince, earlierUntil, unreportedRuns: 0, unreportedBy: [] })[0]
  assert.match(cover(null, null)!, /^Counting starts with your next answer\./)
  assert.match(cover(null, "2026-11-03")!, /^Answers after .*Nov.* were not counted\./)
  assert.match(cover("2026-12-22", null)!, /^Counting since .*Dec.*\. Earlier answers are not in these figures\.$/)
  assert.match(cover("2026-12-22", "2026-11-03")!, /between .*Nov.* and .*Dec.* were not counted\.$/)
  assert.deepEqual(describeCodevalancheProfileCoverage(undefined), [])
})

test("Usage & Stats says what it counted and shows a dash for what it did not", async (t) => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: {},
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheProfileSettingsPanel } from "@/app/studio/settings/_components/CodevalancheProfileSettingsPanel";
      const root = createRoot(document.getElementById("root"));
      window.show = ({ stats, heatmap, providers, models, insights, coverage }) => root.render(React.createElement(CodevalancheProfileSettingsPanel, {
        snapshot: { kind: "ready", stage: "full", stats, heatmap, providers }, models, insights, coverage, onRetry() {},
      }));
      window.__ready = true;
    `,
  }))
  // The panel reads the time format from the shell, which this fixture does not have.
  await page.route("**/api/codevalanche-desktop/settings", (route) => route.fulfill({ json: { ok: false } }))
  const show = (profile: unknown) => page.evaluate((value) => (window as unknown as { show(value: unknown): void }).show(value), profile)
  const strip = page.getByTestId("codevalanche-profile-stat-strip")
  const notes = page.getByTestId("codevalanche-profile-coverage")

  await show(EMPTY)
  await expect(notes).toContainText("Counting starts with your next answer.")
  await expect(strip).toContainText("—")
  assert.doesNotMatch(await strip.innerText(), /\d/, "nothing was counted, so no figure is printed")

  await show(COUNTED)
  await expect(notes).toContainText("were not counted")
  await expect(notes).toContainText("gave no token count: ACP (3)")
  await expect(notes).toContainText("Not included")
  await expect(strip).toContainText("1.5k")
  const models = page.getByTestId("codevalanche-profile-models").getByRole("listitem")
  await expect(models.nth(0)).toContainText("100%")
  await expect(models.nth(1)).toContainText("ACP")
  await expect(models.nth(1)).toContainText("—")
  // The host sends every model it counted (usage_profile.rs, `models`), and the shares are of all of them.
  await show({ ...COUNTED, models: Array.from({ length: 9 }, (_, index) => ({ driverId: "anthropic-cli", modelId: `model-${index + 1}`, tokens: 100, runs: 1, unreportedRuns: 0, percentOfTokens: 11.1 })) })
  await expect(models).toHaveCount(9)
  await expect(models.nth(8)).toContainText("model-9")
  await show(COUNTED)
  await expect(page.locator('[data-heatmap-date="2026-12-22"]')).toHaveAttribute("title", /token count not given · 3 runs/)
  assert.deepEqual(errors, [])
})
