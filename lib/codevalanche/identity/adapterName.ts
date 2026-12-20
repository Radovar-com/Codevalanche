import { isCodevalancheDevelopmentRuntime } from "../runtimeMode.ts"

export type CodevalancheIdentityAdapterName = "local-dev" | "desktop-cookie" | "hmac-proxy" | "enterprise-oidc"

export type CodevalancheIdentityAdapterEnv = {
  CODEVALANCHE_IDENTITY_ADAPTER?: string | undefined
  CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH?: string | undefined
  CODEVALANCHE_ALLOW_LOCAL_DEV?: string | undefined
  NODE_ENV?: string | undefined
}

const PROCESS_ENV = process.env as CodevalancheIdentityAdapterEnv

export function resolveCodevalancheIdentityAdapterName(
  env: CodevalancheIdentityAdapterEnv = PROCESS_ENV,
): CodevalancheIdentityAdapterName {
  const raw = (env.CODEVALANCHE_IDENTITY_ADAPTER || "").trim().toLowerCase()
  if (raw === "local-dev" || raw === "desktop-cookie" || raw === "hmac-proxy" || raw === "enterprise-oidc") {
    return raw
  }
  if (env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH === "1") {
    return "hmac-proxy"
  }
  return "local-dev"
}

/**
 * Whether an unauthenticated local-dev owner context may be handed out.
 *
 * This required only that NODE_ENV was not literally "production", so an UNSET
 * NODE_ENV — a bare `node` process, a test runner, a spawned child that did not
 * inherit it — was granted the fallback. It now requires an explicit development
 * or test declaration; anything else, including unset, denies. See
 * lib/codevalanche/runtimeMode.ts for why absence is not a development signal.
 */
export function isLocalDevFallbackAllowed(
  env: CodevalancheIdentityAdapterEnv = PROCESS_ENV,
): boolean {
  const adapter = resolveCodevalancheIdentityAdapterName(env)
  if (adapter !== "local-dev") {
    return false
  }
  return isCodevalancheDevelopmentRuntime(env)
}

/**
 * Refuses a production-shaped runtime that is still configured for local-dev.
 *
 * The early return was `env.NODE_ENV !== "production"`, so the whole assertion was
 * skipped whenever NODE_ENV was merely absent — exactly the deployment that most
 * needs it. It now runs unless development or test is explicitly declared.
 */
export function assertCodevalancheIdentityAdapterProductionConfig(
  env: CodevalancheIdentityAdapterEnv = PROCESS_ENV,
): void {
  if (isCodevalancheDevelopmentRuntime(env)) {
    return
  }
  if (env.CODEVALANCHE_ALLOW_LOCAL_DEV === "1") {
    throw new Error(
      "CODEVALANCHE_ALLOW_LOCAL_DEV is forbidden in production regardless of adapter selection.",
    )
  }
  const adapter = resolveCodevalancheIdentityAdapterName(env)
  if (adapter === "local-dev") {
    throw new Error(
      "Codevalanche identity adapter is local-dev in production. Set CODEVALANCHE_IDENTITY_ADAPTER to desktop-cookie, hmac-proxy, or enterprise-oidc.",
    )
  }
}
