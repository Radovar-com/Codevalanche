// Codevalanche Super Regression — the level vocabulary.
//
// Every test the repository owns belongs to exactly one LEVEL. A level answers
// "what does this test need in order to be able to tell the truth?", which is a
// different question from "what does it cover". A pure resolver test and a
// browser journey can both cover approvals; only one of them needs a dev server
// and browser to be honest about it.
//
// The levels are ordered from cheapest to most expensive. The ordering is load-
// bearing: `regression` must be a verifiable superset of `fast` (see
// manifest.mjs assertSupersetInvariant), and the orchestrator runs levels in
// this order so the first defect surfaces as early as possible.

export const LEVELS = Object.freeze({
  fast: {
    id: "fast",
    order: 10,
    title: "Fast / unit",
    needs: [],
    description:
      "Pure resolvers, reducers, and contracts. No build artifact, no packaged app, "
      + "no network, no device. Must be runnable on a clean checkout.",
  },
  contract: {
    id: "contract",
    order: 20,
    title: "Contract / API",
    needs: [],
    description:
      "Route census, API-shape and cross-surface contract tests. Same cost profile as "
      + "fast, kept separate because a contract break is a different kind of defect: it "
      + "means two surfaces disagree, not that one is wrong.",
  },
  regression: {
    id: "regression",
    order: 30,
    title: "Regression (superset)",
    needs: [],
    description:
      "The release gate. Verifiably a superset of fast + contract + every "
      + "security-critical test. The superset property is asserted, not asserted-to.",
  },
  playwright: {
    id: "playwright",
    order: 35,
    title: "Playwright (browser E2E)",
    needs: ["devServer"],
    description:
      "The pre-existing specs under tests/e2e, driven by `npx playwright test` "
      + "against the Next dev server the config boots. Absent a browser or a "
      + "server this level is BLOCKED, and a "
      + "run that executes zero specs is BLOCKED rather than green.",
  },
  "live-provider": {
    id: "live-provider",
    order: 50,
    title: "Live provider",
    needs: ["liveProvider"],
    description:
      "Spends real model budget against Claude, Codex or a local engine. Never runs "
      + "unless explicitly asked for, and always under a probe budget.",
  },
  mobile: {
    id: "mobile",
    order: 60,
    title: "Mobile / desktop pairing",
    needs: ["mobileDevice"],
    description:
      "Needs an iOS simulator or a paired device. Absent hardware this level reports "
      + "SKIPPED-UNAVAILABLE, which is never counted as green.",
  },
})

export const LEVEL_IDS = Object.freeze(
  Object.values(LEVELS).sort((a, b) => a.order - b.order).map((level) => level.id),
)

// A level that a run could not attempt gets one of these. The distinction
// matters more than it looks: `skipped-unavailable` is an honest "we could not
// ask", `quarantined` is "we asked before and the answer was bad", and neither
// may ever be rendered as a pass.
export const OUTCOMES = Object.freeze({
  pass: "pass",
  fail: "fail",
  /**
   * A NEW failure the baseline does not carry. Distinct from `fail` on purpose:
   * a level red in exactly the way it was red yesterday is a known cost, while
   * one red in a new way is the thing a regression system exists to say.
   */
  regression: "regression",
  /**
   * The level could not be evaluated because something it depends on is not
   * here — a missing packaged build, an engine another lane owns, a device.
   * "We could not ask" is not "we asked and it was fine", and it is not a
   * defect in this branch either; it names what is missing so somebody can
   * supply it.
   */
  blocked: "blocked",
  skippedUnavailable: "skipped-unavailable",
  quarantined: "quarantined",
  notRequested: "not-requested",
})

/**
 * The five words a report is allowed to use about a level.
 *
 * Reported vocabulary is deliberately narrower than the internal one: several
 * internal outcomes all mean "this did not run", and collapsing them stops a
 * reader inferring a difference that carries no evidence.
 */
export const REPORTED_STATUS = Object.freeze({
  [OUTCOMES.pass]: "PASS",
  [OUTCOMES.fail]: "FAIL",
  [OUTCOMES.regression]: "REGRESSION",
  [OUTCOMES.blocked]: "BLOCKED",
  [OUTCOMES.skippedUnavailable]: "NOT RUN",
  [OUTCOMES.quarantined]: "NOT RUN",
  [OUTCOMES.notRequested]: "NOT RUN",
})

export function reportedStatus(outcome) {
  return REPORTED_STATUS[outcome] ?? "NOT RUN"
}

export const GREEN_OUTCOMES = Object.freeze(new Set([OUTCOMES.pass]))

// Outcomes that must not block a GO verdict but must still be visible. A level
// nobody asked for is not a defect; a level that could not run IS a caveat.
export const NON_BLOCKING_OUTCOMES = Object.freeze(
  new Set([OUTCOMES.notRequested, OUTCOMES.skippedUnavailable, OUTCOMES.quarantined,
    OUTCOMES.blocked]),
)

export function levelOrder(levelId) {
  return LEVELS[levelId]?.order ?? Number.MAX_SAFE_INTEGER
}
