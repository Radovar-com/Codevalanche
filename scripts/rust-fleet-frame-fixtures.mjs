// The browser frame tests replay what Playwright did in the pinned Chromium on made-up pages. Its answers were
// recorded once and are kept beside the tests; the pages are written out again before every run.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { documentFor } from "../tests/adapters/fn5-browser-frames/diagnostics-fixture.mjs"
import { fixture } from "../tests/adapters/fn5-browser-frames/fixture.mjs"

const PAGES = { "main.html": "/", "popup.html": "/popup", "leaf-main.html": "/leaf?kind=main", "leaf-popup.html": "/leaf?kind=popup" }

/** Writes the pages where the tests look for them and returns what the tests ask for by name; the caller's own values win. */
export function prepareRustFleetFrameFixtures({ repoRoot, env }) {
  const frames = path.join(repoRoot, "scratchpad/fn5/frames")
  const recorded = path.join(frames, "recorded"), diagnostics = path.join(frames, "diagnostics-source")
  for (const folder of [recorded, diagnostics]) mkdirSync(folder, { recursive: true })
  copyFileSync(path.join(repoRoot, "tests/adapters/fn5-browser-frames/recorded-baseline.json"), path.join(recorded, "baseline.json"))
  writeFileSync(path.join(recorded, "fixture.html"), fixture)
  for (const [file, address] of Object.entries(PAGES)) writeFileSync(path.join(diagnostics, file), documentFor(address))
  return {
    FN5_FRAME_BASELINE_DIR: env.FN5_FRAME_BASELINE_DIR ?? recorded,
    // Frames in processes of their own need the full browser, not the headless shell.
    ...(env.FN5_FRAME_CHROMIUM ?? env.FN5_CHROMIUM_HEADED ? { FN5_FRAME_CHROMIUM: env.FN5_FRAME_CHROMIUM ?? env.FN5_CHROMIUM_HEADED } : {}),
  }
}
