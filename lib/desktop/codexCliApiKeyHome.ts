import path from "node:path"

import { isCodevalancheDesktopSecretAuthorityCurrent } from "../ai/codevalancheDesktopSecretAuthority.ts"
import { writeFileAtomic } from "../codevalanche/workspace/workspaceAtomicWrite.ts"
import { captureCodevalancheDesktopRunEnvironmentCredential } from "./codevalancheDesktopRunCredentialScope.ts"
import { createSafeCodevalancheDesktopOsEnv, stripCodevalancheDesktopLoadedProviderApiKeys } from "./codevalancheDesktopSafeExecutionEnv.ts"
import { isCodevalancheConnectionRunEnvironmentCurrent, readCodevalancheConnectionRunEnvironmentLease } from "./codevalancheConnectionsRunCredentials.ts"
import { fingerprintCodexManagedConnectionExecution } from "./codexCliConnectionExecutionIdentity.ts"

export const CODEVALANCHE_CODEX_API_KEY_AUTH_ARGS = [
  "-c", 'cli_auth_credentials_store="ephemeral"',
  "-c", 'forced_login_method="api"',
  "-c", 'model_provider="openai"',
] as const

export function resolveCodevalancheCodexApiKeyHomeBinding(env: Readonly<Record<string, string | undefined>>) {
  if (!isCodevalancheConnectionRunEnvironmentCurrent(env)) throw new Error("connection_run_lease_stale")
  const lease = readCodevalancheConnectionRunEnvironmentLease(env)
  if (!lease && !isCodevalancheDesktopSecretAuthorityCurrent(env)) throw new Error("codevalanche_desktop_secret_authority_stale")
  if (!env.OPENAI_API_KEY?.trim()) throw new Error("codex_cli_api_key_required")
  const root = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!root || !path.isAbsolute(root)) throw new Error("codex_cli_api_key_home_unavailable")
  const credential = captureCodevalancheDesktopRunEnvironmentCredential(env, "OPENAI_API_KEY")
  if (credential.kind !== "environment") throw new Error("codex_cli_api_key_required")
  const credentialScope = lease ? fingerprintCodexManagedConnectionExecution({ lease, route: "openai_api_key", baseUrl: "https://api.openai.com", credential: env.OPENAI_API_KEY }) : credential.fingerprint
  return {
    home: path.join(root, "codex-api-key-homes", credentialScope),
    credentialScope,
    ...(lease ? { connectionId: lease.connectionId } : {}),
  }
}

/** Native Rust writes only nonsecret configuration; Codex keeps login in memory. */
export async function prepareCodevalancheCodexApiKeyHome(env: Readonly<Record<string, string | undefined>>) {
  const binding = resolveCodevalancheCodexApiKeyHomeBinding(env)
  await writeFileAtomic(path.join(binding.home, "config.toml"), [
    '# OpenAI API-key session storage. Authentication is per native process.',
    'cli_auth_credentials_store = "ephemeral"',
    'forced_login_method = "api"',
    'model_provider = "openai"',
    "",
  ].join("\n"))
  return binding
}

export function buildCodevalancheCodexApiKeyChildEnv(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): Record<string, string> {
  const child = createSafeCodevalancheDesktopOsEnv(stripCodevalancheDesktopLoadedProviderApiKeys(env))
  // The selected key reaches the Rust auth manager on stdin only. Neither
  // tools nor a native environment fallback receive another API credential.
  for (const key of Object.keys(child)) {
    if (["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME"].includes(key.toUpperCase())) delete child[key]
  }
  child.CODEX_HOME = home
  return child
}
