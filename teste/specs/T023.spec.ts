import { test, expect } from "../fixtures/installed"
import { journey } from "../lib/user-journeys"
import { JourneyOutcomeFailure, journeyFailureObservation } from "../lib/journey-observation"

test("T023 @P2 — Rezumatul unei ture eșuate este specific și nu expune cauza brută", async ({}, info) => {
  await journey(info, "O stare terminală cunoscută este explicată în română; erorile brute și datele de cont nu sunt copiate în observație.", async () => {
    const failed = new JourneyOutcomeFailure("failed")
    failed.message = "RAW_NATIVE_CODE Bearer fixture-token fixture@example.invalid"
    const observed = journeyFailureObservation(failed)
    expect(observed).toContain("raportat tura ca eșuată")
    expect(observed).not.toMatch(/RAW_NATIVE_CODE|Bearer|fixture/u)
    expect(journeyFailureObservation(new Error(failed.message))).toMatch(/^Robotul nu a confirmat/u)
    return "Adapterul de raportare a numit starea eșuată în română și a păstrat cauza tehnică în afara observației pentru om."
  })
})
