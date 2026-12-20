export type ProductAccountBackend = "supabase" | "legacy-oidc" | "unconfigured"
export type ProductAccountConfiguration = Readonly<Record<string, string | undefined>>

/** Identity-provider selection is already set by the shipped native sidecar.
 * The new account API needs its own deliberate deployment opt-in. */
function isProductAccountV2Enabled(config: ProductAccountConfiguration): boolean {
  return config.CODEVALANCHE_ACCOUNT_V2_ENABLED === '1'
}

/** Only complete public configuration selects a backend. A Supabase issuer is
 * never interpreted as a Keycloak realm or used for its admin endpoints. */
export function resolveProductAccountBackend(config: ProductAccountConfiguration): ProductAccountBackend {
  if (config.CODEVALANCHE_ACCOUNTS_BACKEND === "supabase") {
    if (!isProductAccountV2Enabled(config)) return "unconfigured"
    return resolveSupabaseAccountOrigin(config) ? "supabase" : "unconfigured"
  }
  if (config.CODEVALANCHE_ACCOUNTS_BACKEND === "legacy-oidc") {
    try {
      const issuer = new URL(config.CODEVALANCHE_OIDC_ISSUER_URL || "")
      if (issuer.protocol === "https:" && !issuer.username && !issuer.password && !issuer.search && !issuer.hash
        && /\/realms\/[^/]+\/?$/.test(issuer.pathname) && config.CODEVALANCHE_OIDC_CLIENT_ID?.trim()) return "legacy-oidc"
    } catch { /* Missing configuration is unavailable, never inferred identity. */ }
  }
  return "unconfigured"
}

function resolveSupabaseAccountOrigin(config: ProductAccountConfiguration): string | null {
  try {
    const base = new URL(config.CODEVALANCHE_SUPABASE_URL || "")
    if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash
      || !resolveSupabaseAccountPublishableKey(config.CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY)) return null
    return base.origin
  } catch { return null }
}

/** Same public-key contract as mobile. Legacy JWT keys require owner migration. */
function resolveSupabaseAccountPublishableKey(raw: unknown): string | null {
  return typeof raw === 'string' && /^sb_publishable_[A-Za-z0-9_-]+$/.test(raw.trim()) ? raw.trim() : null
}

/**
 * Where a signed-in Supabase account's feedback goes. Feedback uses the account
 * function's shared `feedback` action, which the deployed legacy function and
 * the modern one both accept, so it needs only the Supabase project the sidecar
 * already signs in with, not the account v2 opt-in. With v2 opted in, the
 * stricter v2 project resolution applies.
 */
export function resolveSupabaseFeedbackService(config: ProductAccountConfiguration): { origin: string; publishableKey: string } | null {
  if (config.CODEVALANCHE_ACCOUNTS_BACKEND !== "supabase") return null
  if (isProductAccountV2Enabled(config)) {
    const origin = resolveSupabaseAccountOrigin(config)
    return origin ? { origin, publishableKey: resolveSupabaseAccountPublishableKey(config.CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY)! } : null
  }
  try {
    const base = new URL(config.CODEVALANCHE_SUPABASE_URL || "")
    const publishableKey = config.CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY?.trim()
    if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash || !publishableKey) return null
    return { origin: base.origin, publishableKey }
  } catch { return null }
}
