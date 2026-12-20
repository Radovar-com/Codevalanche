import assert from "node:assert/strict"
import test from "node:test"
import { JourneyOutcomeFailure, journeyFailureObservation } from "./journey-observation.ts"

test("T023: typed failed/interrupted/cancelled outcomes report the observed human state", () => {
  assert.match(journeyFailureObservation(new JourneyOutcomeFailure("failed")), /raportat tura ca eșuată/u)
  assert.match(journeyFailureObservation(new JourneyOutcomeFailure("interrupted")), /raportat tura ca întreruptă/u)
  assert.match(journeyFailureObservation(new JourneyOutcomeFailure("cancelled")), /oprită înainte/u)
})

test("T023: raw error, cause, credentials and forged status are never forwarded", () => {
  const raw = "RAW_NATIVE_CODE Bearer fixture-token email=fixture@example.invalid api_key=sk-fixture-only"
  const error = new Error(raw, { cause: new Error(raw) })
  for (const input of [error, { status: "failed", message: raw }, null, raw, { get message() { throw Error("Message must not be read") } }]) {
    const observed = journeyFailureObservation(input)
    assert.match(observed, /^Robotul nu a confirmat/u)
    assert.doesNotMatch(observed, /RAW_NATIVE_CODE|Bearer|fixture|api_key|sk-/u)
  }
  const trusted = new JourneyOutcomeFailure("failed")
  trusted.message = raw
  Object.assign(trusted, { cause: error, stack: raw })
  const observed = journeyFailureObservation(trusted)
  assert.match(observed, /raportat tura ca eșuată/u)
  assert.doesNotMatch(observed, /RAW_NATIVE_CODE|Bearer|fixture|api_key|sk-/u)
})
