import path from 'node:path'
import os from 'node:os'
import { codevalancheDesktopWindowsLocalAppRoot, resolveCodevalancheDesktopPlatformUserDataRoot, type CodevalancheDesktopUserDataRootDeps } from './codevalancheDesktopUserDataRoot.ts'
// The existing locator shared by startup and the store, without loading writers.
export function resolveCodevalancheDesktopUsageStorePath(
  env: Record<string, string | undefined> = process.env,
  deps: CodevalancheDesktopUserDataRootDeps = {},
): string {
  const override = env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH?.trim()
  if (override) return path.resolve(/* turbopackIgnore: true */ override)
  // Every other user-state resolver in this surface honours the umbrella locator
  // (settings, Codex threads, Claude threads, technical approvals, the orchestration
  // arbiter, the managed engine). This one did not, so a caller that redirected user
  // data correctly still wrote the real ledger — measured against a developer's own
  // usage file during the test-isolation sweep.
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (userDataDir) return path.join(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ userDataDir), "usage.json")
  const localAppData = env.LOCALAPPDATA?.trim()
  if (localAppData) return path.join(/* turbopackIgnore: true */ localAppData, "CodevalancheDesktop", "usage.json")
  return path.join(
    /* turbopackIgnore: true */ resolveCodevalancheDesktopPlatformUserDataRoot({
      home: (deps.homedir ?? os.homedir)(),
      platform: deps.platform ?? process.platform,
      windowsHomeRoot: codevalancheDesktopWindowsLocalAppRoot,
    }),
    "usage.json",
  )
}
