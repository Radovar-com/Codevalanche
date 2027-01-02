/**
 * n10 I2 (Maintainer's native rule and decision A2, 15 Nov 2026): a run that reaches a
 * limit or a token budget is ANNOUNCED and keeps going. The engine's half is Rust
 * (codevalanche-agent-runtime/tests/n10_i2_budget_announces.rs). Here: the words on
 * screen say so, in all 18 languages, and never promise a stop.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { describeCodevalancheAgentRunWarning } from "../../app/studio/_components/codevalancheAgentRunNotice.ts"
import { listCodevalancheMessagePlaceholders } from "../../lib/localization/codevalancheLocaleBundleContract.ts"
import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

const STOP_WORDS = /\bstop/iu

// What a run wrote in its journal close to its step limit and at it.
const budgets = [
  { budgetId: "run.steps", metric: "tool_calls", current: 2, limit: 3, severity: "warning", message: "This run is close to its steps limit (2/3 steps). The limit only informs; the run keeps going. Change it or turn it off in Settings > Composer." },
  { budgetId: "run.steps", metric: "tool_calls", current: 3, limit: 3, severity: "blocked", message: "This run reached its steps limit (3/3 steps) and keeps going; the limit only informs. Change it or turn it off in Settings > Composer." },
]

test("a journal that announces a reached step limit reads as two lines that say the run keeps going", () => {
  const narration = foldCodevalancheAgentRunSteps(budgets.map((payload, index) => ({
    v: 1, runId: "run_n10_steps", seq: index + 1, ts: "2026-11-15T10:00:00.000Z", kind: "budget.updated", payloadV: 1, payload,
  }) as const)).narration.filter((item) => item.kind === "warning")
  assert.equal(narration.length, 2)
  for (const line of narration) assert.doesNotMatch(line.text, STOP_WORDS, `the turn's line never says the run is stopped: ${line.text}`)
  assert.match(narration[1]!.text, /reached its steps limit \(3\/3 steps\)/u)
  assert.match(narration[1]!.text, /keeps going/u)
})

test("an old conversation's limit lines open in the reader's language and do not send anyone to Settings", () => {
  const lines = foldCodevalancheAgentRunSteps(budgets.map((payload, index) => ({
    v: 1, runId: "run_n10_steps", seq: index + 1, ts: "2026-11-15T10:00:00.000Z", kind: "budget.updated", payloadV: 1, payload,
  }) as const)).narration.filter((item) => item.kind === "warning").map(describeCodevalancheAgentRunWarning)
  assert.deepEqual(lines, [
    "Close to this run's step limit: 2 of 3. The limit only informs; the run keeps going.",
    "This run reached its step limit: 3 of 3. It keeps going; the limit only informs.",
  ])
})

test("the words for a reached limit or budget say it keeps going, in all 18 languages; no key promises a stop", async () => {
  const reached = ["studio.steps.runLimit.stepsReached", "studio.steps.runLimit.tokensReached", "studio.steps.workspaceBudget.tokensReached"]
  const warnings = ["studio.steps.runLimit.stepsWarning", "studio.steps.runLimit.tokensWarning", "studio.steps.workspaceBudget.tokensWarning"]
  const gone = ["studio.steps.runLimit.stepsStopped", "studio.steps.runLimit.tokensStopped", "studio.steps.workspaceBudget.tokensStopped", "studio.steps.runLimit.where"]
  const bundles = await listCodevalancheLocaleBundles()
  assert.ok(bundles.length >= 18)
  const english = bundles.find((bundle) => bundle.locale === "en")!
  for (const bundle of bundles) {
    for (const key of [...reached, ...warnings]) {
      const message = bundle.messages[key]
      assert.equal(typeof message, "string", `${bundle.locale}/${key} is present`)
      // No {where}: Settings has no run limit since 17 Oct 2026, so the line sends nobody there.
      assert.deepEqual(listCodevalancheMessagePlaceholders(message!).sort(), ["current", "limit"], `${bundle.locale}/${key} placeholders`)
      if (bundle.locale !== "en") assert.notEqual(message, english.messages[key], `${bundle.locale}/${key} is translated`)
    }
    for (const key of gone) assert.equal(bundle.messages[key], undefined, `${bundle.locale}/${key} is gone`)
  }
  for (const key of [...reached, ...warnings]) assert.doesNotMatch(english.messages[key]!, STOP_WORDS, `en/${key}: ${english.messages[key]}`)
  const ui = ["CodevalancheAgentRunSteps.tsx", "codevalancheAgentRunNotice.ts"]
    .map((file) => fs.readFileSync(path.resolve(import.meta.dirname, "../../app/studio/_components", file), "utf8")).join("\n")
  for (const key of reached) assert.ok(ui.includes(key), `the turn's line uses ${key}`)
  for (const key of gone) assert.ok(!ui.includes(key), `the turn's line no longer uses ${key}`)
})
