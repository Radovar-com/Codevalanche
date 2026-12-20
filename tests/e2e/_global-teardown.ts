/**
 * Wave 12.1 — Playwright globalTeardown for the WYSIWYG smoke suite.
 *
 * Restores every file the autosave smoke touched (spec-mobile-foundations
 * sidecars + next-env.d.ts) from the snapshot captured by the matching
 * globalSetup. Runs after every test outcome — pass OR fail — so a
 * crashing assertion never leaves probe paragraphs in the local
 * workspace fixture, and Next.js dev's `next-env.d.ts` regeneration
 * (the dev server flips the import path on startup) is undone.
 */

import { restoreWysiwygFixtures } from "./_helpers/wysiwygFixtureSnapshot.ts"

export default async function globalTeardown(): Promise<void> {
  restoreWysiwygFixtures()
}
