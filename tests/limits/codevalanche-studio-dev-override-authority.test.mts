import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { registerRepositoryImportResolution } from "../_helpers/sessionTestHelpers.mts"

registerRepositoryImportResolution()

/**
 * The dev-only `?__ui=` catalog, and the two switches without which the app
 * cannot be opened in a browser at all.
 *
 * A 2026-09-03 UI acceptance walk could drive every Studio surface EXCEPT the
 * recovery screen, because nothing in the app threw on request: that screen was
 * verified by reading `app/studio/error.tsx` rather than by rendering it. And
 * the two environment switches the walk needed were documented nowhere, so the
 * next person had to rediscover them.
 */

const REPO_ROOT = process.cwd()

function withNodeEnv<T>(value: string, run: () => T): T {
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = value
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  }
}

test("the catalog carries a case that forces the recovery screen", async () => {
  const module = await import("../../app/studio/_components/containers/codevalancheStudioUiStateOverride.ts")
  assert.equal(
    module.CODEVALANCHE_STUDIO_UI_STATE_CASES.some(
      (entry) => entry.caseId === module.CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE,
    ),
    true,
    "the recovery screen was the one Studio surface with no way to reach it",
  )
  const entry = module.CODEVALANCHE_STUDIO_UI_STATE_CASES.find(
    (candidate) => candidate.caseId === module.CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE,
  )
  // The picker row has to say which screen it opens, or a reader cannot tell
  // this case from a bug.
  assert.match(entry?.covers ?? "", /error\.tsx/)

  withNodeEnv("development", () => {
    assert.equal(
      module.resolveCodevalancheStudioUiStateOverride(
        `?__ui=${module.CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE}`,
      )?.caseId,
      module.CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE,
    )
  })
})

test("no case, least of all the crash, is reachable in a production build", async () => {
  const module = await import("../../app/studio/_components/containers/codevalancheStudioUiStateOverride.ts")
  withNodeEnv("production", () => {
    assert.equal(module.isCodevalancheStudioUiStateOverrideEnabled(), false)
    assert.equal(
      module.resolveCodevalancheStudioUiStateOverride(
        `?__ui=${module.CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE}`,
      ),
      null,
      "a shipped app must not be able to throw its own recovery screen from a query string",
    )
  })
})

test("the crash case throws from render, so the real error boundary catches it", () => {
  const source = readFileSync(
    path.join(REPO_ROOT, "app/studio/_components/containers/codevalancheStudioUiStateOverride.ts"),
    "utf8",
  )
  // A throw from the effect would escape to the window and show nothing, which
  // is the failure mode this assertion exists to pin.
  const hook = source.slice(source.indexOf("export function useCodevalancheStudioUiStateOverride"))
  assert.match(
    hook,
    /if \(override\?\.caseId === CODEVALANCHE_STUDIO_UI_STATE_RENDER_CRASH_CASE\) \{\s*\n\s*throw new (?:Error|StudioContainerError)/,
  )
})

test(".env.example documents both switches a browser needs to reach the app", () => {
  const example = readFileSync(path.join(REPO_ROOT, ".env.example"), "utf8")
  for (const name of ["CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN", "CODEVALANCHE_DEV_SIGNIN"]) {
    assert.match(example, new RegExp(`^${name}=`, "mu"), `${name} is undocumented`)
    // A bare name is not documentation: the line above it has to say what
    // happens without it, which is what makes the switch findable by symptom.
    const preceding = example.split(new RegExp(`^${name}=`, "mu"))[0]?.trimEnd().split("\n").pop() ?? ""
    assert.match(preceding, /^#/, `${name} needs a comment line`)
    assert.match(preceding, /without it/i, `${name}'s comment must say what happens without it`)
  }
})
