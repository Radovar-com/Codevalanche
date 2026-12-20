import { getEnvironment } from "../../lib/config/environment.ts"
import { readWindowsEnvValue } from "../../scripts/codevalanche-desktop-build-env.mjs"

// Each feed writer owns its scratch paths. Never inherit a release destination.
export function windowsFeedEnvironment(dir, output) {
  return {
    SystemRoot: readWindowsEnvValue(getEnvironment(), "SystemRoot"),
    TMPDIR: dir, TEMP: dir, TMP: dir,
    CODEVALANCHE_DESKTOP_DIST_DIR: dir,
    ...(output === undefined ? {} : { CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: output }),
  }
}