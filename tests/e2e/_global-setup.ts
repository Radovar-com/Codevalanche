/**
 * Wave 12.1 — Playwright globalSetup for the WYSIWYG smoke suite.
 *
 * Captures the pre-test state of every file the autosave smoke can
 * touch (the spec-mobile-foundations sidecar set + next-env.d.ts) so
 * the matching globalTeardown can restore it after the session.
 *
 * Runs once per `playwright test` invocation — not per spec, not per
 * test. The smoke suite ships a single spec with workers=1, so the
 * setup → tests → teardown sequence is strictly serial.
 */

import { snapshotWysiwygFixtures } from "./_helpers/wysiwygFixtureSnapshot.ts"

export default async function globalSetup(): Promise<void> {
  snapshotWysiwygFixtures()
}
