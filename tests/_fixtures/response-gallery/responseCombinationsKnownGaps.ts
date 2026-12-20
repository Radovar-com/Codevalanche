/**
 * KNOWN GAPS of the response combinations: every leftover the runner
 * (`tests/components/codevalanche-assistant-response-combinations-mounted.test.mts`)
 * measured in today's rendering, as `[case id, finding kind, gallery category]`.
 *
 * A ratchet. A finding that is not listed fails the runner; so does a listed
 * one that stopped reproducing ("fixed -- remove it from the list"), so the
 * list can only describe what the renderer does now. After a reviewed change,
 * rewrite it from a fresh measurement:
 *
 *   CODEVALANCHE_RESPONSE_COMBINATIONS_REBASE=1 node --experimental-strip-types --experimental-test-module-mocks --import ./scripts/prepare-contained-fs-test-probe.mjs --test tests/components/codevalanche-assistant-response-combinations-mounted.test.mts
 *
 * The category is where the gap shows in the gallery; it is informative and
 * not part of a gap's identity (case id + kind).
 */
import type { ResponseResidueKind } from "../../_helpers/responseRenderingResidue.ts"

export type ResponseCombinationKnownGap = readonly [caseId: string, kind: ResponseResidueKind, category: string]

export const RESPONSE_COMBINATION_KNOWN_GAPS: readonly ResponseCombinationKnownGap[] = []
