/**
 * Which hosted services from the Plugins directory can be CONNECTED from
 * Codevalanche today, and why the others are hidden.
 *
 * THE CONTRACT (one for every connector, owner decision 2026-09-23 §3):
 * "Connect" opens the system browser on the service's own sign-in page, the
 * person signs in once, Codevalanche keeps the result privately and gives it to
 * every Claude Code and Codex run. It is built on the MCP authorization spec:
 * protected-resource metadata (RFC 9728), authorization-server metadata
 * (RFC 8414), dynamic client registration (RFC 7591), PKCE S256, a loopback
 * redirect on 127.0.0.1 (RFC 8252) and the resource indicator (RFC 8707).
 *
 * A service fits only when ALL of that is on offer to an app nobody registered
 * by hand. Anything else is hidden from the directory — a button that cannot
 * complete is not shipped. The verdicts below come from unauthenticated GETs of
 * each service's public metadata and its own documentation, made 2026-09-23
 * (recorded in the lane O report); the connect flow re-checks the metadata
 * live every time, so a service that changes is refused with a sentence rather
 * than half-connected.
 *
 * Client-safe: no Node imports. The Settings page reads the verdicts through
 * the plugins route, and the tests import this module directly.
 */

type CodevalancheDesktopConnectorHiddenReason =
  /** The sign-in server offers no dynamic client registration: it needs an app registered with it by hand. */
  | "no_dynamic_registration"
  /** Registration exists, but the service lets only clients it approved one by one connect. */
  | "approved_clients_only"
  /** Native registration is available, but the full service OAuth flow is not qualified. */
  | "native_oauth_unverified"

export type CodevalancheDesktopConnectorVerdict =
  | Readonly<{
    contract: "fits"
    /** The MCP endpoint the sign-in is for, and the only URL its token is ever sent to. */
    resourceUrl: string
    checkedAt: string
    evidence: readonly string[]
  }>
  | Readonly<{
    contract: "hidden"
    reason: CodevalancheDesktopConnectorHiddenReason
    checkedAt: string
    evidence: readonly string[]
  }>

const CHECKED_AT = "2026-09-23"

/**
 * Keyed by Plugins catalog id. A hosted catalog entry that is NOT listed here
 * is hidden as well (fail closed): a new directory row must be checked against
 * the contract before it can offer "Connect".
 */
export const CODEVALANCHE_DESKTOP_CONNECTOR_VERDICTS: Readonly<Record<string, CodevalancheDesktopConnectorVerdict>> = {
  lovable: {
    contract: "fits",
    resourceUrl: "https://mcp.lovable.dev",
    checkedAt: CHECKED_AT,
    evidence: [
      "https://mcp.lovable.dev/.well-known/oauth-protected-resource: resource https://mcp.lovable.dev, authorization server https://lovable.dev/oauth",
      "https://lovable.dev/.well-known/oauth-authorization-server/oauth: registration_endpoint, code_challenge_methods_supported [S256], token_endpoint_auth_methods_supported includes none, revocation_endpoint",
      "https://docs.lovable.dev/integrations/lovable-mcp-server: a client on your computer that signs in at 127.0.0.1 needs no approval from Lovable",
    ],
  },
  github: {
    contract: "hidden",
    reason: "no_dynamic_registration",
    checkedAt: CHECKED_AT,
    evidence: [
      "https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/: authorization server https://github.com/login/oauth",
      "https://github.com/.well-known/oauth-authorization-server/login/oauth: S256 yes, no registration_endpoint",
    ],
  },
  figma: {
    contract: "hidden",
    reason: "approved_clients_only",
    checkedAt: CHECKED_AT,
    evidence: [
      "https://api.figma.com/.well-known/oauth-authorization-server: registration_endpoint and S256 advertised",
      "https://developers.figma.com/docs/figma-mcp-server/: only clients listed in the Figma MCP Catalog can connect",
    ],
  },
  vercel: {
    contract: "hidden",
    reason: "approved_clients_only",
    checkedAt: CHECKED_AT,
    evidence: [
      "https://vercel.com/.well-known/oauth-authorization-server: registration_endpoint and S256 advertised",
      "https://vercel.com/docs/mcp/vercel-mcp: only AI clients reviewed and approved by Vercel are supported",
    ],
  },
  "google-drive": {
    contract: "hidden",
    reason: "no_dynamic_registration",
    checkedAt: CHECKED_AT,
    evidence: [
      "https://drivemcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1: authorization server https://accounts.google.com/",
      "https://accounts.google.com/.well-known/openid-configuration: S256 yes, no registration_endpoint",
    ],
  },
  gmail: {
    contract: "hidden",
    reason: "no_dynamic_registration",
    checkedAt: CHECKED_AT,
    evidence: [
      "https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1: authorization server https://accounts.google.com/",
      "https://accounts.google.com/.well-known/openid-configuration: S256 yes, no registration_endpoint",
    ],
  },
  notion: {
    contract: "hidden",
    reason: "native_oauth_unverified",
    checkedAt: "2026-10-26",
    evidence: [
      "https://developers.notion.com/guides/mcp/get-started-with-mcp: official hosted Notion MCP server",
      "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp: resource https://mcp.notion.com/mcp, authorization server https://mcp.notion.com",
      "https://mcp.notion.com/.well-known/oauth-authorization-server: registration_endpoint, S256, public client authentication, refresh_token, revocation_endpoint",
      "https://mcp.notion.com/register: native public client with http://127.0.0.1 loopback redirect accepted (201); account authorization and resource-bound token exchange not verified live",
    ],
  },
  cloudflare: {
    contract: "hidden",
    reason: "native_oauth_unverified",
    checkedAt: "2026-10-26",
    evidence: [
      "https://github.com/cloudflare/mcp: recommended official API server https://mcp.cloudflare.com/mcp",
      "https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp: resource https://mcp.cloudflare.com/mcp, authorization server https://mcp.cloudflare.com",
      "https://mcp.cloudflare.com/.well-known/oauth-authorization-server: registration_endpoint, S256, public client authentication, offline_access, refresh_token, revocation_endpoint",
      "https://mcp.cloudflare.com/register: native public client with http://127.0.0.1 loopback redirect accepted (201); account authorization and resource-bound token exchange not verified live",
      "https://github.com/cloudflare/mcp-server-cloudflare: Workers Bindings and Observability servers deprecated; public Documentation server needs no OAuth",
    ],
  },
}

/** What the Plugins directory does with one hosted catalog row. */
export type CodevalancheDesktopConnectorDirectoryState =
  | Readonly<{ state: "available" }>
  | Readonly<{ state: "hidden"; reason: CodevalancheDesktopConnectorHiddenReason | "not_checked" }>

export function resolveCodevalancheDesktopConnectorDirectoryState(catalogId: string): CodevalancheDesktopConnectorDirectoryState {
  const verdict = CODEVALANCHE_DESKTOP_CONNECTOR_VERDICTS[catalogId]
  if (!verdict) return { state: "hidden", reason: "not_checked" }
  if (verdict.contract === "fits") return { state: "available" }
  return { state: "hidden", reason: verdict.reason }
}
