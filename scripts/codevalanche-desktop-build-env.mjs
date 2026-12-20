const PUBLISHER_ENV_KEY = "GH_TOKEN"
const FORBIDDEN_BUILD_ENV_KEYS = new Set([
  PUBLISHER_ENV_KEY,
  "GITHUB_TOKEN",
  "GITHUB_RELEASE_TOKEN",
  "CODEVALANCHE_DESKTOP_UPDATE_TOKEN",
  "CODEVALANCHE_DESKTOP_REQUIRE_UPDATE_TOKEN",
])
const CONTROLLED_BUILD_ENV_KEYS = new Set([
  "CODEVALANCHE_DESKTOP_COMMIT",
  "CODEVALANCHE_DESKTOP_SIGNED_BUILD",
  "CODEVALANCHE_DESKTOP_PUBLISH_BUILD",
])
// Keep this character contract identical to builder-util's isTokenCharValid donor.
const PUBLISHER_TOKEN_PATTERN = /^[.\w/=+-]+$/u


/**
 * Windows environment variables are case-insensitive, but only Node`s live
 * `process.env` proxy honours that: a plain copy of it is an ordinary object and
 * therefore case-SENSITIVE. Which casing a copy ends up carrying depends on the
 * shell that launched the build - PowerShell and cmd expose `SystemRoot`, while
 * Git Bash and several CI shells expose `SYSTEMROOT`. Reading `env.SystemRoot`
 * off a copy silently yields undefined under the second kind of shell, which is
 * how the packaged build came to fail with `system_root_invalid` from an agent
 * shell while succeeding from the owner`s PowerShell.
 *
 * Read Windows variables off a copied environment through this, never directly.
 */
export function readWindowsEnvValue(env, name) {
  if (!env || typeof env !== "object") return undefined
  if (Object.hasOwn(env, name)) return env[name]
  const wanted = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted) return env[key]
  }
  return undefined
}

export function buildCodevalancheDesktopBuildEnvironments(input = {}) {
  const sourceEnv = input.sourceEnv && typeof input.sourceEnv === "object" ? input.sourceEnv : {}
  const metadata = input.metadata && typeof input.metadata === "object" ? input.metadata : {}
  const canonicalPublisherEntry = Object.entries(sourceEnv).find(([key]) => key === PUBLISHER_ENV_KEY)
  const baseBuildEnv = {}

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (FORBIDDEN_BUILD_ENV_KEYS.has(key.toUpperCase()) || CONTROLLED_BUILD_ENV_KEYS.has(key.toUpperCase())) continue
    baseBuildEnv[key] = value
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (FORBIDDEN_BUILD_ENV_KEYS.has(key.toUpperCase())) continue
    baseBuildEnv[key] = value
  }

  if (input.publish !== true) {
    return { baseBuildEnv, publishEnv: null }
  }
  const publisherToken = canonicalPublisherEntry?.[1]
  if (typeof publisherToken !== "string" || publisherToken.trim().length === 0) {
    throw new Error("[tauri-build] publisher_token_required")
  }
  const normalizedPublisherToken = publisherToken.trim()
  if (!PUBLISHER_TOKEN_PATTERN.test(normalizedPublisherToken)) {
    throw new Error("[tauri-build] publisher_token_invalid")
  }
  return {
    baseBuildEnv,
    publishEnv: { ...baseBuildEnv, [PUBLISHER_ENV_KEY]: normalizedPublisherToken },
  }
}
