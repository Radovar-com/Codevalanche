/**
 * 1.1.90.3: when Claude Code starts without the person's servers (the run's
 * owner-only settings could not be written), the run carries the code
 * `connectors_unavailable`, never English words. The conversation turns the
 * code into one warning sentence, in each of the 18 languages.
 */
import assert from "node:assert/strict"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"

import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"
import { parseCodevalancheAgentRunStepsSnapshot } from "../../lib/agent/codevalancheAgentRunStepsWire.ts"
import { readCodevalancheAgentRunNotice } from "../../lib/agent/codevalancheAgentRunStepModel.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { describeCodevalancheAgentRunWarning } from "../../app/studio/_components/codevalancheAgentRunNotice.ts"

const KEY = "studio.steps.notice.connectorsUnavailable"

function event(seq: number, kind: string, payload: Record<string, unknown>): CodevalancheAgentEvent {
  return { v: 1, runId: "run-notice", seq, ts: "2026-12-23T10:00:00.000Z", kind, payloadV: 1, payload } as unknown as CodevalancheAgentEvent
}

test("the code connectors_unavailable is said as its own sentence, not as the code", () => {
  const sentence = describeCodevalancheAgentRunWarning({ text: "", notice: "connectors_unavailable" })
  assert.equal(sentence, "Connected services and plugins could not be prepared for this run, so the agent is working without them.")
  assert.doesNotMatch(sentence, /connectors_unavailable|studio\.steps/)
})

test("every run notice has a translated sentence in all 18 languages", async () => {
  assert.equal(readCodevalancheAgentRunNotice("connectors_unavailable"), "connectors_unavailable")
  assert.equal(readCodevalancheAgentRunNotice("not_a_known_code"), null)
  const bundles = await listCodevalancheLocaleBundles()
  assert.equal(bundles.length, 18)
  const english = bundles.find((bundle) => bundle.locale === "en")!.messages[KEY]
  for (const bundle of bundles) {
    const message = bundle.messages[KEY]
    assert.equal(typeof message, "string", `${bundle.locale} has the sentence`)
    assert.ok(message!.trim().length > 20, `${bundle.locale} is a sentence`)
    if (bundle.locale !== "en") assert.notEqual(message, english, `${bundle.locale} is translated`)
  }
})

test("the run's notice evidence becomes one warning that keeps its code, through the fold and the wire", () => {
  const snapshot = foldCodevalancheAgentRunSteps([
    event(1, "run.started", {}),
    event(2, "evidence.added", { kind: "summary", content: "connectors_unavailable", notice: "connectors_unavailable", toolCallId: "t", capabilityId: "external_agent.run", providerId: "claude-code" }),
    // Words without a known code stay out of the conversation, as before.
    event(3, "evidence.added", { kind: "summary", content: "something else", notice: "not_a_known_code" }),
    event(4, "evidence.added", { kind: "summary", content: "plain summary" }),
  ])
  const warnings = snapshot.narration.filter((item) => item.kind === "warning")
  assert.equal(warnings.length, 1, JSON.stringify(snapshot.narration))
  assert.equal(warnings[0]!.notice, "connectors_unavailable")
  assert.equal(warnings[0]!.id, "warning:2")
  const wire = parseCodevalancheAgentRunStepsSnapshot(JSON.parse(JSON.stringify(snapshot)))
  assert.equal(wire?.narration.find((item) => item.kind === "warning")?.notice, "connectors_unavailable")
  // A code the interface does not know is not carried as a notice.
  const unknown = parseCodevalancheAgentRunStepsSnapshot({ ...JSON.parse(JSON.stringify(snapshot)),
    narration: [{ id: "warning:9", kind: "warning", text: "x", beforeStepId: null, notice: "not_a_known_code" }] })
  assert.equal(unknown?.narration[0]?.notice, undefined)
})
