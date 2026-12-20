/**
 * The same production call, isolated the way this codebase already isolates.
 *
 * It sets CODEVALANCHE_DESKTOP_USER_DATA_DIR to a directory it minted with mkdtemp —
 * the idiom already used across tests/codevalanche-desktop-*.test.mts — and only then
 * asks production code where state lives. It writes MORE than the leaking probe
 * does, to the same production-resolved location, and must still leave the
 * poison directories empty.
 *
 * This is the pin's negative control. Without it, a detector that simply
 * reported "escape" for every run would look identical to a working one.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const isolatedUserData = mkdtempSync(path.join(os.tmpdir(), "codevalanche-isolated-probe-"))
process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = isolatedUserData

const { resolveCodevalancheManagedLocalEnginePaths } = await import(
  "../../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts"
)

const paths = resolveCodevalancheManagedLocalEnginePaths(process.env)
mkdirSync(paths.modelStoreRoot, { recursive: true })
mkdirSync(paths.engineRoot, { recursive: true })
writeFileSync(path.join(paths.modelStoreRoot, "written-inside-the-sandbox.json"), "{}")
writeFileSync(path.join(paths.engineRoot, "engine.json"), "{}")
console.log(JSON.stringify({ resolvedUserDataRoot: paths.userDataRoot }))
