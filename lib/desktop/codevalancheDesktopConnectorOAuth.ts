/**
 * The protocol half of in-app connector sign-in: the MCP authorization spec
 * (OAuth 2.1 for remote MCP servers) as a client that has never been
 * registered anywhere by hand.
 *
 * - Discovery: the MCP endpoint's 401 `WWW-Authenticate: resource_metadata=…`,
 *   else its well-known protected-resource metadata (RFC 9728), then the
 *   authorization server's metadata (RFC 8414, with the OpenID fallbacks the
 *   MCP spec lists).
 * - Dynamic client registration (RFC 7591), as a native app with one loopback
 *   redirect URI.
 * - PKCE with S256 only; a server that does not advertise S256 is refused.
 * - The resource indicator (RFC 8707) on the authorization, token and refresh
 *   requests, so a token is minted for this MCP server and nothing else.
 * - Revocation (RFC 7009) when the server offers it.
 *
 * Nothing here logs, persists or prints a token, a code, a verifier or a
 * client secret. Errors carry a failure code, the HTTP status CLASS and — for
 * decisions only — the standard OAuth error code; never a response body.
 */

import { createHash, randomBytes } from "node:crypto"

export type CodevalancheConnectorFetch = (input: string, init?: RequestInit) => Promise<Response>

export type CodevalancheConnectorStatusClass = "2xx" | "3xx" | "4xx" | "5xx" | "network"

export type CodevalancheConnectorFailure =
  | "unknown_connector"
  | "discovery_failed"
  | "not_supported"
  | "insecure_endpoint"
  | "registration_failed"
  | "denied"
  | "provider_error"
  | "issuer_mismatch"
  | "token_exchange_failed"
  | "refresh_rejected"
  | "refresh_unavailable"
  | "timeout"
  | "cancelled"
  | "store_unavailable"
  | "registry_refused"
  | "loopback_failed"

export class CodevalancheConnectorOAuthError extends Error {
  readonly code: CodevalancheConnectorFailure
  readonly statusClass: CodevalancheConnectorStatusClass | null
  readonly httpStatus: number | null
  /** A standard OAuth error code (`invalid_grant`, …). Used for decisions, never logged. */
  readonly oauthError: string | null

  constructor(
    code: CodevalancheConnectorFailure,
    statusClass: CodevalancheConnectorStatusClass | null = null,
    oauthError: string | null = null,
    httpStatus: number | null = null,
  ) {
    super(code)
    this.name = "CodevalancheConnectorOAuthError"
    this.code = code
    this.statusClass = statusClass
    this.httpStatus = httpStatus
    this.oauthError = oauthError
  }
}

function classifyCodevalancheConnectorHttpStatus(status: number): CodevalancheConnectorStatusClass {
  if (status >= 200 && status < 300) return "2xx"
  if (status >= 300 && status < 400) return "3xx"
  if (status >= 400 && status < 500) return "4xx"
  return "5xx"
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1" || hostname === "localhost"
}

/**
 * Whether `endpoint` may be used for a resource at `resourceUrl`.
 *
 * An https resource needs https endpoints: a sign-in for a service on the
 * internet never drops to plain http. Plain http is accepted only when BOTH
 * sides are on this machine (a local MCP server, and the in-repo test server).
 */
export function isCodevalancheConnectorEndpointAllowed(endpoint: string, resourceUrl: string): boolean {
  let target: URL
  let resource: URL
  try {
    target = new URL(endpoint)
    resource = new URL(resourceUrl)
  } catch {
    return false
  }
  if (target.username || target.password) return false
  if (target.protocol === "https:") return true
  return target.protocol === "http:" && resource.protocol === "http:"
    && isLoopbackHost(target.hostname) && isLoopbackHost(resource.hostname)
}

/**
 * Two URLs name the same resource: same scheme, host and port, same path
 * ignoring a trailing slash (`https://mcp.vercel.com` publishes its resource as
 * `https://mcp.vercel.com/`), no query or fragment. This is what binds a token
 * to the one MCP server it was issued for.
 */
export function isSameCodevalancheConnectorResource(left: string, right: string): boolean {
  const normalize = (value: string): string | null => {
    try {
      const url = new URL(value)
      if (url.search || url.hash || url.username || url.password) return null
      return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/u, "")}`
    } catch {
      return null
    }
  }
  const a = normalize(left)
  const b = normalize(right)
  return a !== null && a === b
}

/** RFC 9728 §3.1: the path-inserted well-known URL, then the root one. */
function buildCodevalancheConnectorProtectedResourceMetadataUrls(resourceUrl: string): string[] {
  const url = new URL(resourceUrl)
  const origin = url.origin
  const pathPart = url.pathname === "/" ? "" : url.pathname
  const urls = [`${origin}/.well-known/oauth-protected-resource${pathPart}`]
  if (pathPart) urls.push(`${origin}/.well-known/oauth-protected-resource`)
  return urls
}

/**
 * RFC 8414 §3.1 and the MCP spec's order for an issuer with a path:
 * `/.well-known/oauth-authorization-server/<path>`,
 * `/.well-known/openid-configuration/<path>`, `<path>/.well-known/openid-configuration`.
 */
function buildCodevalancheConnectorAuthorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer)
  const origin = url.origin
  const pathPart = url.pathname.replace(/\/+$/u, "")
  if (!pathPart) {
    return [`${origin}/.well-known/oauth-authorization-server`, `${origin}/.well-known/openid-configuration`]
  }
  return [
    `${origin}/.well-known/oauth-authorization-server${pathPart}`,
    `${origin}/.well-known/openid-configuration${pathPart}`,
    `${origin}${pathPart}/.well-known/openid-configuration`,
  ]
}

/** The `resource_metadata`, `scope` and `error` parameters of a Bearer challenge. */
function parseCodevalancheConnectorBearerChallenge(header: string | null): {
  resourceMetadata: string | null
  scope: string | null
} {
  if (!header || !/^\s*bearer\b/iu.test(header)) return { resourceMetadata: null, scope: null }
  const read = (name: string): string | null => {
    const match = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,]+))`, "iu").exec(header)
    return match ? (match[1] ?? match[2] ?? null) : null
  }
  return { resourceMetadata: read("resource_metadata"), scope: read("scope") }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

type CodevalancheConnectorProtectedResourceMetadata = Readonly<{
  resource: string
  authorizationServers: readonly string[]
  scopesSupported: readonly string[]
}>

type CodevalancheConnectorAuthorizationServerMetadata = Readonly<{
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string | null
  revocationEndpoint: string | null
  codeChallengeMethodsSupported: readonly string[]
  /** RFC 8414 default when absent: `client_secret_basic`. */
  tokenEndpointAuthMethodsSupported: readonly string[]
  responseTypesSupported: readonly string[]
  scopesSupported: readonly string[]
  issParameterSupported: boolean
}>

export type CodevalancheConnectorDiscovery = Readonly<{
  /** The MCP endpoint the person connects (the catalog URL). */
  resourceUrl: string
  /** RFC 8707 `resource`: the canonical identifier the protected-resource metadata published. */
  resource: string
  authorizationServer: CodevalancheConnectorAuthorizationServerMetadata
  /** What the authorization request asks for; empty means the parameter is left out. */
  scopes: readonly string[]
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : []
}

function readOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

type RequestOptions = { fetch: CodevalancheConnectorFetch; signal?: AbortSignal }

async function fetchJson(
  url: string,
  options: RequestOptions,
): Promise<{ status: number; body: unknown } | null> {
  let response: Response
  try {
    response = await options.fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch {
    return null
  }
  const text = await response.text().catch(() => "")
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: response.status, body }
}

/**
 * The unauthenticated MCP request the spec starts discovery with. Its only use
 * is the challenge header; nothing the server returns is kept.
 */
async function probeCodevalancheConnectorChallenge(
  resourceUrl: string,
  options: RequestOptions,
): Promise<{ resourceMetadata: string | null; scope: string | null }> {
  try {
    const response = await options.fetch(resourceUrl, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "Codevalanche", version: "1" },
        },
      }),
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.status !== 401) return { resourceMetadata: null, scope: null }
    return parseCodevalancheConnectorBearerChallenge(response.headers.get("www-authenticate"))
  } catch {
    return { resourceMetadata: null, scope: null }
  }
}

function parseProtectedResourceMetadata(body: unknown): CodevalancheConnectorProtectedResourceMetadata | null {
  if (!isRecord(body)) return null
  const resource = readOptionalString(body.resource)
  const authorizationServers = readStringList(body.authorization_servers)
  if (!resource || authorizationServers.length === 0) return null
  return { resource, authorizationServers, scopesSupported: readStringList(body.scopes_supported) }
}

function parseAuthorizationServerMetadata(body: unknown): CodevalancheConnectorAuthorizationServerMetadata | null {
  if (!isRecord(body)) return null
  const issuer = readOptionalString(body.issuer)
  const authorizationEndpoint = readOptionalString(body.authorization_endpoint)
  const tokenEndpoint = readOptionalString(body.token_endpoint)
  if (!issuer || !authorizationEndpoint || !tokenEndpoint) return null
  const authMethods = readStringList(body.token_endpoint_auth_methods_supported)
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: readOptionalString(body.registration_endpoint),
    revocationEndpoint: readOptionalString(body.revocation_endpoint),
    codeChallengeMethodsSupported: readStringList(body.code_challenge_methods_supported),
    tokenEndpointAuthMethodsSupported: authMethods.length > 0 ? authMethods : ["client_secret_basic"],
    responseTypesSupported: readStringList(body.response_types_supported),
    scopesSupported: readStringList(body.scopes_supported),
    issParameterSupported: body.authorization_response_iss_parameter_supported === true,
  }
}

function sameIssuer(left: string, right: string): boolean {
  return left.replace(/\/+$/u, "") === right.replace(/\/+$/u, "")
}

/**
 * Everything a sign-in needs to know about one MCP server, or a refusal.
 *
 * `not_supported` covers the three things the contract cannot do without:
 * the authorization code flow, PKCE with S256, and dynamic registration.
 */
export async function discoverCodevalancheConnector(input: {
  resourceUrl: string
  fetch: CodevalancheConnectorFetch
  signal?: AbortSignal
}): Promise<CodevalancheConnectorDiscovery> {
  const options: RequestOptions = { fetch: input.fetch, ...(input.signal ? { signal: input.signal } : {}) }
  const challenge = await probeCodevalancheConnectorChallenge(input.resourceUrl, options)
  const metadataUrls: string[] = []
  if (challenge.resourceMetadata) {
    if (!isCodevalancheConnectorEndpointAllowed(challenge.resourceMetadata, input.resourceUrl)) {
      throw new CodevalancheConnectorOAuthError("insecure_endpoint")
    }
    metadataUrls.push(challenge.resourceMetadata)
  }
  for (const url of buildCodevalancheConnectorProtectedResourceMetadataUrls(input.resourceUrl)) {
    if (!metadataUrls.includes(url)) metadataUrls.push(url)
  }
  let resourceMetadata: CodevalancheConnectorProtectedResourceMetadata | null = null
  let lastStatus: CodevalancheConnectorStatusClass | null = null
  for (const url of metadataUrls) {
    const fetched = await fetchJson(url, options)
    if (!fetched) {
      lastStatus = "network"
      continue
    }
    lastStatus = classifyCodevalancheConnectorHttpStatus(fetched.status)
    if (fetched.status !== 200) continue
    resourceMetadata = parseProtectedResourceMetadata(fetched.body)
    if (resourceMetadata) break
  }
  if (!resourceMetadata) throw new CodevalancheConnectorOAuthError("discovery_failed", lastStatus)
  // RFC 9728 §3.3: metadata that names a different resource is not about this
  // server, and a token minted for it must not be requested on this one's behalf.
  if (!isSameCodevalancheConnectorResource(resourceMetadata.resource, input.resourceUrl)) {
    throw new CodevalancheConnectorOAuthError("discovery_failed", "2xx")
  }
  const issuer = resourceMetadata.authorizationServers[0]!
  if (!isCodevalancheConnectorEndpointAllowed(issuer, input.resourceUrl)) {
    throw new CodevalancheConnectorOAuthError("insecure_endpoint")
  }
  let authorizationServer: CodevalancheConnectorAuthorizationServerMetadata | null = null
  for (const url of buildCodevalancheConnectorAuthorizationServerMetadataUrls(issuer)) {
    const fetched = await fetchJson(url, options)
    if (!fetched) {
      lastStatus = "network"
      continue
    }
    lastStatus = classifyCodevalancheConnectorHttpStatus(fetched.status)
    if (fetched.status !== 200) continue
    const parsed = parseAuthorizationServerMetadata(fetched.body)
    // RFC 8414 §3.3: the issuer in the document must be the one it was fetched for.
    if (parsed && sameIssuer(parsed.issuer, issuer)) {
      authorizationServer = parsed
      break
    }
  }
  if (!authorizationServer) throw new CodevalancheConnectorOAuthError("discovery_failed", lastStatus)
  for (const endpoint of [
    authorizationServer.authorizationEndpoint,
    authorizationServer.tokenEndpoint,
    authorizationServer.registrationEndpoint,
    authorizationServer.revocationEndpoint,
  ]) {
    if (endpoint && !isCodevalancheConnectorEndpointAllowed(endpoint, input.resourceUrl)) {
      throw new CodevalancheConnectorOAuthError("insecure_endpoint")
    }
  }
  if (!authorizationServer.codeChallengeMethodsSupported.includes("S256")
    || !authorizationServer.registrationEndpoint
    || (authorizationServer.responseTypesSupported.length > 0 && !authorizationServer.responseTypesSupported.includes("code"))) {
    throw new CodevalancheConnectorOAuthError("not_supported")
  }
  // MCP spec scope selection: the challenge's scope, else everything the
  // resource says it supports, else no scope parameter at all. A server that
  // spells its refresh scope `offline_access` gets it asked for explicitly.
  const scopes = challenge.scope
    ? challenge.scope.split(/\s+/u).filter(Boolean)
    : [...resourceMetadata.scopesSupported]
  if (authorizationServer.scopesSupported.includes("offline_access") && !scopes.includes("offline_access")) {
    scopes.push("offline_access")
  }
  return {
    resourceUrl: input.resourceUrl,
    resource: resourceMetadata.resource,
    authorizationServer,
    scopes,
  }
}

// ---------------------------------------------------------------------------
// PKCE and state
// ---------------------------------------------------------------------------

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "")
}

/** RFC 7636: a 43-character verifier from 32 random bytes and its S256 challenge. */
export function createCodevalancheConnectorPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32))
  return { verifier, challenge: base64Url(createHash("sha256").update(verifier).digest()) }
}

/** 256 random bits: the state is the only thing tying a callback to this sign-in. */
export function createCodevalancheConnectorState(): string {
  return base64Url(randomBytes(32))
}

// ---------------------------------------------------------------------------
// Dynamic client registration
// ---------------------------------------------------------------------------

export type CodevalancheConnectorClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post"

export type CodevalancheConnectorRegisteredClient = Readonly<{
  clientId: string
  /** Issued by the server for this one installation when it will not take a public client. Private. */
  clientSecret: string | null
  tokenEndpointAuthMethod: CodevalancheConnectorClientAuthMethod
}>

function chooseTokenEndpointAuthMethod(supported: readonly string[]): CodevalancheConnectorClientAuthMethod {
  if (supported.includes("none")) return "none"
  if (supported.includes("client_secret_basic")) return "client_secret_basic"
  if (supported.includes("client_secret_post")) return "client_secret_post"
  // Nothing this client can do (private_key_jwt only, …): ask for basic and let
  // the server answer; a registration it refuses fails with a sentence.
  return "client_secret_basic"
}

/**
 * RFC 7591 as a NATIVE app with exactly one redirect URI: the loopback address
 * this sign-in is listening on. A new registration per sign-in keeps the
 * redirect URI (port included) identical to the one the server registered,
 * which is what strict servers compare.
 */
export async function registerCodevalancheConnectorClient(input: {
  discovery: CodevalancheConnectorDiscovery
  redirectUri: string
  fetch: CodevalancheConnectorFetch
  signal?: AbortSignal
}): Promise<CodevalancheConnectorRegisteredClient> {
  const server = input.discovery.authorizationServer
  const requested = chooseTokenEndpointAuthMethod(server.tokenEndpointAuthMethodsSupported)
  let response: Response
  try {
    response = await input.fetch(server.registrationEndpoint!, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "Codevalanche",
        application_type: "native",
        redirect_uris: [input.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: requested,
        ...(input.discovery.scopes.length > 0 ? { scope: input.discovery.scopes.join(" ") } : {}),
      }),
      redirect: "error",
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch {
    throw new CodevalancheConnectorOAuthError("registration_failed", "network")
  }
  const statusClass = classifyCodevalancheConnectorHttpStatus(response.status)
  const body = await response.json().catch(() => null) as unknown
  if (statusClass !== "2xx" || !isRecord(body)) {
    throw new CodevalancheConnectorOAuthError(
      "registration_failed",
      statusClass,
      isRecord(body) ? readOptionalString(body.error) : null,
      response.status,
    )
  }
  const clientId = readOptionalString(body.client_id)
  if (!clientId) throw new CodevalancheConnectorOAuthError("registration_failed", statusClass)
  const clientSecret = readOptionalString(body.client_secret)
  const answered = readOptionalString(body.token_endpoint_auth_method)
  const method: CodevalancheConnectorClientAuthMethod = answered === "none" || answered === "client_secret_basic" || answered === "client_secret_post"
    ? answered
    : clientSecret ? (requested === "none" ? "client_secret_basic" : requested) : "none"
  if (method !== "none" && !clientSecret) throw new CodevalancheConnectorOAuthError("registration_failed", statusClass)
  return { clientId, clientSecret: method === "none" ? null : clientSecret, tokenEndpointAuthMethod: method }
}

// ---------------------------------------------------------------------------
// Authorization request
// ---------------------------------------------------------------------------

export function buildCodevalancheConnectorAuthorizationUrl(input: {
  discovery: CodevalancheConnectorDiscovery
  clientId: string
  redirectUri: string
  state: string
  codeChallenge: string
}): string {
  const url = new URL(input.discovery.authorizationServer.authorizationEndpoint)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", input.clientId)
  url.searchParams.set("redirect_uri", input.redirectUri)
  url.searchParams.set("state", input.state)
  url.searchParams.set("code_challenge", input.codeChallenge)
  url.searchParams.set("code_challenge_method", "S256")
  if (input.discovery.scopes.length > 0) url.searchParams.set("scope", input.discovery.scopes.join(" "))
  url.searchParams.set("resource", input.discovery.resource)
  return url.toString()
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

export type CodevalancheConnectorTokenSet = Readonly<{
  accessToken: string
  refreshToken: string | null
  /** Epoch milliseconds, or null when the server did not say. */
  expiresAt: number | null
  scope: string | null
  idToken: string | null
}>

export type CodevalancheConnectorTokenClient = Readonly<{
  tokenEndpoint: string
  clientId: string
  clientSecret: string | null
  tokenEndpointAuthMethod: CodevalancheConnectorClientAuthMethod
}>

function formEncodeCredential(value: string): string {
  return encodeURIComponent(value).replace(/%20/gu, "+")
}

function buildClientAuthentication(
  client: CodevalancheConnectorTokenClient,
  form: URLSearchParams,
): Record<string, string> {
  if (client.tokenEndpointAuthMethod === "client_secret_basic" && client.clientSecret) {
    // RFC 6749 §2.3.1: both halves form-encoded before the base64.
    const pair = `${formEncodeCredential(client.clientId)}:${formEncodeCredential(client.clientSecret)}`
    return { authorization: `Basic ${Buffer.from(pair, "utf8").toString("base64")}` }
  }
  form.set("client_id", client.clientId)
  if (client.tokenEndpointAuthMethod === "client_secret_post" && client.clientSecret) {
    form.set("client_secret", client.clientSecret)
  }
  return {}
}

async function postTokenEndpoint(input: {
  client: CodevalancheConnectorTokenClient
  form: URLSearchParams
  failure: CodevalancheConnectorFailure
  fetch: CodevalancheConnectorFetch
  signal?: AbortSignal
  now: number
}): Promise<CodevalancheConnectorTokenSet> {
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
    ...buildClientAuthentication(input.client, input.form),
  }
  let response: Response
  try {
    response = await input.fetch(input.client.tokenEndpoint, {
      method: "POST",
      headers,
      body: input.form.toString(),
      redirect: "error",
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch {
    throw new CodevalancheConnectorOAuthError(input.failure, "network")
  }
  const statusClass = classifyCodevalancheConnectorHttpStatus(response.status)
  const body = await response.json().catch(() => null) as unknown
  if (statusClass !== "2xx" || !isRecord(body)) {
    throw new CodevalancheConnectorOAuthError(
      input.failure,
      statusClass,
      isRecord(body) ? readOptionalString(body.error) : null,
      response.status,
    )
  }
  const accessToken = readOptionalString(body.access_token)
  const tokenType = readOptionalString(body.token_type)
  // Only bearer tokens can be handed to a harness as an Authorization header.
  if (!accessToken || (tokenType && tokenType.toLowerCase() !== "bearer")) {
    throw new CodevalancheConnectorOAuthError(input.failure, statusClass)
  }
  const expiresIn = typeof body.expires_in === "number"
    ? body.expires_in
    : typeof body.expires_in === "string" && /^\d+$/u.test(body.expires_in) ? Number(body.expires_in) : null
  return {
    accessToken,
    refreshToken: readOptionalString(body.refresh_token),
    expiresAt: expiresIn !== null && Number.isFinite(expiresIn) && expiresIn > 0 ? input.now + expiresIn * 1000 : null,
    scope: readOptionalString(body.scope),
    idToken: readOptionalString(body.id_token),
  }
}

export async function exchangeCodevalancheConnectorAuthorizationCode(input: {
  client: CodevalancheConnectorTokenClient
  code: string
  redirectUri: string
  codeVerifier: string
  resource: string
  fetch: CodevalancheConnectorFetch
  signal?: AbortSignal
  now?: number
}): Promise<CodevalancheConnectorTokenSet> {
  const form = new URLSearchParams()
  form.set("grant_type", "authorization_code")
  form.set("code", input.code)
  form.set("redirect_uri", input.redirectUri)
  form.set("code_verifier", input.codeVerifier)
  form.set("resource", input.resource)
  return postTokenEndpoint({
    client: input.client,
    form,
    failure: "token_exchange_failed",
    fetch: input.fetch,
    ...(input.signal ? { signal: input.signal } : {}),
    now: input.now ?? Date.now(),
  })
}

/**
 * A refresh. The error tells the caller which of two things happened:
 * `refresh_rejected` (the server said no: the person must sign in again) or
 * `refresh_unavailable` (the server could not be reached or failed: try later,
 * the sign-in itself is not known to be gone).
 */
export async function refreshCodevalancheConnectorAccessToken(input: {
  client: CodevalancheConnectorTokenClient
  refreshToken: string
  resource: string
  fetch: CodevalancheConnectorFetch
  signal?: AbortSignal
  now?: number
}): Promise<CodevalancheConnectorTokenSet> {
  const form = new URLSearchParams()
  form.set("grant_type", "refresh_token")
  form.set("refresh_token", input.refreshToken)
  form.set("resource", input.resource)
  try {
    return await postTokenEndpoint({
      client: input.client,
      form,
      failure: "refresh_unavailable",
      fetch: input.fetch,
      ...(input.signal ? { signal: input.signal } : {}),
      now: input.now ?? Date.now(),
    })
  } catch (error) {
    if (error instanceof CodevalancheConnectorOAuthError && error.statusClass === "4xx" && error.httpStatus !== 429 && error.oauthError !== "slow_down"
      && error.oauthError !== "temporarily_unavailable") {
      // 400 invalid_grant / 401 invalid_client and friends: the refresh token
      // or the registration is no longer accepted. 429 is a 4xx too, but a
      // rate limit says nothing about the sign-in, so it stays transient.
      throw new CodevalancheConnectorOAuthError("refresh_rejected", error.statusClass, error.oauthError, error.httpStatus)
    }
    throw error
  }
}

/** RFC 7009. Resolves with the status class; a failure to revoke never blocks deleting the local copy. */
export async function revokeCodevalancheConnectorToken(input: {
  revocationEndpoint: string
  client: CodevalancheConnectorTokenClient
  token: string
  tokenTypeHint: "access_token" | "refresh_token"
  fetch: CodevalancheConnectorFetch
  signal?: AbortSignal
}): Promise<CodevalancheConnectorStatusClass> {
  const form = new URLSearchParams()
  form.set("token", input.token)
  form.set("token_type_hint", input.tokenTypeHint)
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    ...buildClientAuthentication(input.client, form),
  }
  try {
    const response = await input.fetch(input.revocationEndpoint, {
      method: "POST",
      headers,
      body: form.toString(),
      redirect: "error",
      ...(input.signal ? { signal: input.signal } : {}),
    })
    await response.body?.cancel().catch(() => undefined)
    return classifyCodevalancheConnectorHttpStatus(response.status)
  } catch {
    return "network"
  }
}

// ---------------------------------------------------------------------------
// Account name
// ---------------------------------------------------------------------------

function readLabelFromClaims(claims: unknown): string | null {
  if (!isRecord(claims)) return null
  for (const key of ["email", "preferred_username", "name", "login", "username"]) {
    const value = readOptionalString(claims[key])
    if (value) return value.slice(0, 120)
  }
  return null
}

/**
 * The account name from an ID token the token endpoint returned over TLS
 * (OIDC Core §3.1.3.7 lets a client that got it directly from the token
 * endpoint rely on TLS instead of the signature). Display only: nothing is
 * decided on it.
 *
 * There is deliberately no userinfo call: the access token is minted for the
 * MCP server (RFC 8707) and is sent to that server only, never to another
 * endpoint to look up a name. A service that gives no ID token shows
 * "Connected" without a name.
 */
export function readCodevalancheConnectorAccountLabelFromIdToken(idToken: string | null): string | null {
  if (!idToken) return null
  const payload = idToken.split(".")[1]
  if (!payload) return null
  try {
    return readLabelFromClaims(JSON.parse(Buffer.from(payload.replace(/-/gu, "+").replace(/_/gu, "/"), "base64").toString("utf8")))
  } catch {
    return null
  }
}
