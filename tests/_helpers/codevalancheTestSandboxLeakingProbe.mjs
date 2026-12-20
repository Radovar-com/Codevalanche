/**
 * The 2026-08-05 shape, reproduced against REAL production code.
 *
 * It does exactly one wrong thing, and it is the same wrong thing the incident
 * did: it never sets CODEVALANCHE_DESKTOP_USER_DATA_DIR. It then asks production code
 * where the managed engine keeps its state, and writes there. Note that no path,
 * no user directory and no environment variable name appears in the write below
 * — the destination is composed at RUNTIME, inside lib/, which is precisely why
 * grepping test sources could not have caught the incident.
 *
 * The pin runs this and REQUIRES residue. If it ever comes back clean, the
 * detector has stopped detecting and every green verdict it gives is worthless.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

// Safety fuse. This file writes wherever production code resolves to, which
// without the poison harness in force is the user's real data directory. The
// defect being reproduced below — never setting the isolation locator — is
// untouched by this check.
if (!process.env.CODEVALANCHE_TEST_SANDBOX_ROOT) {
  throw new Error(
    "codevalancheTestSandboxLeakingProbe: refusing to run unprotected; CODEVALANCHE_TEST_SANDBOX_ROOT is unset.",
  )
}

delete process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR

const { resolveCodevalancheManagedLocalEnginePaths } = await import(
  "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts"
)

const paths = resolveCodevalancheManagedLocalEnginePaths(process.env)
mkdirSync(paths.modelStoreRoot, { recursive: true })
writeFileSync(path.join(paths.modelStoreRoot, "leaked-by-a-test.json"), JSON.stringify({ resolved: paths }, null, 2))
console.log(JSON.stringify({ resolvedUserDataRoot: paths.userDataRoot }))
