/**
 * The canonical gate's phases, in execution order.
 *
 * Product owners come from the existing authoritative partition. The broad V2
 * diagnostic remains a separate phase; its retired shard IDs are not owners.
 * `tap` requires a Node summary, `tsc` covers typechecks, and exact Playwright
 * commands enforce collection/assertion evidence in their existing runner.
 *
 * The gate's own pins run FIRST: a broken instrument must be caught in ten seconds, not after
 * a phase that can legitimately take an hour.
 */
import { AUTHORITATIVE_PRODUCT_TEST_LANES, OPT_IN_PRODUCT_TEST_LANES } from './codevalanche-product-test-inventory.mjs'

export const GATE_PHASES = [
  { id: 'test:gate', script: 'test:gate', kind: 'tap', covers: "the gate's own contracts" },
  { id: 'typecheck', script: 'typecheck', kind: 'tsc', covers: 'tsconfig.typecheck.json' },
  { id: 'typecheck:v2', script: 'typecheck:v2', kind: 'tsc', covers: 'tsconfig.codevalanche-v2.json' },
  { id: 'lint', script: 'lint', kind: 'eslint', covers: 'lint:v2 globs, --max-warnings=0' },

  // Preserve the current diagnostic/CI variant. No broad V2 dedup is activated.
  { id: 'test:codevalanche-v2', script: 'test:codevalanche-v2', kind: 'tap', covers: 'existing unsharded V2 diagnostic' },
  ...AUTHORITATIVE_PRODUCT_TEST_LANES.filter(script => !OPT_IN_PRODUCT_TEST_LANES.includes(script)).map((script) => ({
    id: script,
    script,
    kind: script.startsWith('test:e2e:') ? 'playwright' : 'tap',
    covers: `canonical product owner ${script}`,
    ...(script === "test" ? { requires: ["pretest"], lifecycleInPlan: true } : {}),
  })),
  // Both complements use the same partition as the named owners above.
  {
    id: 'test:uncovered',
    script: 'test:uncovered',
    kind: 'tap',
    covers: 'product Node tests outside the authoritative named owners',
    // The one phase where running nothing is the GOOD outcome: an empty complement
    // means every test file is claimed. It must SAY so, in this exact sentence, or
    // `decidePhaseStatus` treats zero executed tests as the false green it usually is.
    emptyIsHonestWhen: 'every product Node test is claimed by a named lane',
  },
  { id: 'test:uncovered:playwright', script: 'test:uncovered:playwright', kind: 'playwright', covers: 'exact product Playwright complement' },
]
