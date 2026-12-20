import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { resolveCodevalancheManagedLocalEnginePaths } from "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts"

/**
 * The 2026-08-05 shape as a REAL node:test file, for the layer-2 oracle.
 *
 * The leaking probe beside this one is a plain script, and a plain script cannot
 * prove what layer 2 needs proved: that a file handed to `node --test` is really
 * evaluated and really observed. That distinction is not academic. It was
 * measured: when the probe is called from inside a `node --test` process, Node
 * inherits NODE_TEST_CONTEXT, prints "run() is being called recursively within a
 * test file. skipping running files", runs NOTHING, and exits 0 — at which point
 * every file in the corpus is cleared without a line of it being evaluated.
 * Running this file through the same path is what makes that failure loud.
 *
 * SAFETY. Two things keep this from being a live grenade in the tests directory:
 * its name does not end in `.test.mts`, so no suite glob sweeps it, and it
 * refuses to run at all unless the poison harness has established a sandbox. The
 * defect being reproduced — never setting CODEVALANCHE_DESKTOP_USER_DATA_DIR, so
 * production code falls back to the user's real data directory — is untouched by
 * either precaution.
 */

if (!process.env.CODEVALANCHE_TEST_SANDBOX_ROOT) {
  throw new Error(
    "codevalancheTestSandboxLeakingTestProbe: this file deliberately writes wherever production code resolves to, " +
      "which without CODEVALANCHE_TEST_SANDBOX_ROOT is the user's real data directory. Refusing to run unprotected.",
  )
}

test("the managed engine writes where the resolver says", () => {
  const paths = resolveCodevalancheManagedLocalEnginePaths(process.env)

  mkdirSync(paths.engineRoot, { recursive: true })
  const marker = path.join(paths.engineRoot, "leaked-by-a-test-file.json")
  writeFileSync(marker, JSON.stringify({ resolvedFrom: "ambient fall-back" }))

  assert.ok(marker.length > 0)
})
