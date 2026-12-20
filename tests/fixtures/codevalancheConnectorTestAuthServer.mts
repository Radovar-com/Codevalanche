/**
 * An in-repo OAuth 2.1 authorization server AND the MCP server it protects,
 * on one loopback port, for driving the connector contract end to end with no
 * real account:
 *
 *   /mcp                                          protected MCP endpoint (bearer required)
 *   /.well-known/oauth-protected-resource/mcp     RFC 9728 metadata
 *   /.well-known/oauth-authorization-server/oauth RFC 8414 metadata (issuer <origin>/oauth)
 *   /oauth/register                               RFC 7591 dynamic registration
 *   /oauth/authorize                              authorization endpoint (auto-approves: the
 *                                                 "person signing in" is the test's HTTP client)
 *   /oauth/token                                  code (PKCE S256 + resource) and refresh grants
 *   /oauth/revoke                                 RFC 7009
 *
 * It is strict on purpose: exact redirect URIs, single-use codes, S256 only,
 * the resource indicator on every grant, audience-bound access tokens and
 * rotating refresh tokens, so the client is held to the spec rather than to a
 * lenient stand-in.
 */

import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export type ConnectorTestAuthServerOptions = {
  tokenEndpointAuthMethods?: string[]
  offerRegistration?: boolean
  offerS256?: boolean
  offerRevocation?: boolean
  accessTokenLifetimeSeconds?: number
  rotateRefreshTokens?: boolean
  idTokenEmail?: string | null
  issParameter?: boolean
  scopes?: string[]
  /** Publish a different `resource` in the protected-resource metadata. */
  prmResourceOverride?: string
  /** Decide what the "person" does at the sign-in page. */
  decision?: "approve" | "deny"
}

type Client = { clientId: string; secret: string | null; method: string; redirectUris: string[] }
type Code = { clientId: string; redirectUri: string; challenge: string; resource: string; scope: string; used: boolean }
type AccessToken = { clientId: string; audience: string; expiresAt: number; revoked: boolean }
type RefreshToken = { clientId: string; resource: string; scope: string; revoked: boolean }

export type ConnectorTestAuthServer = {
  origin: string
  resourceUrl: string
  issuer: string
  options: ConnectorTestAuthServerOptions
  counters: {
    challenges: number
    registrations: number
    authorizeRequests: number
    codeGrants: number
    refreshGrants: number
    revocations: number
    mcpAuthorized: number
    mcpRejected: number
  }
  /** Every Authorization header value the MCP endpoint accepted. */
  acceptedBearers: string[]
  registrationBodies: Record<string, unknown>[]
  lastAuthorizeParams: URLSearchParams | null
  lastTokenForm: URLSearchParams | null
  /** Status forced on the token endpoint (e.g. 503), or null. */
  failTokenEndpoint: number | null
  isAccessTokenValid: (token: string) => boolean
  revokeAllRefreshTokens: () => void
  expireAllAccessTokens: () => void
  close: () => Promise<void>
}

function token(): string {
  return randomBytes(24).toString("base64url")
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url")
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString("utf8")
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
  response.end(text)
}

export async function startConnectorTestAuthServer(
  options: ConnectorTestAuthServerOptions = {},
): Promise<ConnectorTestAuthServer> {
  const clients = new Map<string, Client>()
  const codes = new Map<string, Code>()
  const accessTokens = new Map<string, AccessToken>()
  const refreshTokens = new Map<string, RefreshToken>()
  const scopes = options.scopes ?? ["projects:read", "offline"]
  let origin = ""

  const state: ConnectorTestAuthServer = {
    origin: "",
    resourceUrl: "",
    issuer: "",
    options,
    counters: {
      challenges: 0,
      registrations: 0,
      authorizeRequests: 0,
      codeGrants: 0,
      refreshGrants: 0,
      revocations: 0,
      mcpAuthorized: 0,
      mcpRejected: 0,
    },
    acceptedBearers: [],
    registrationBodies: [],
    lastAuthorizeParams: null,
    lastTokenForm: null,
    failTokenEndpoint: null,
    isAccessTokenValid: (value) => {
      const record = accessTokens.get(value)
      return Boolean(record && !record.revoked && record.expiresAt > Date.now() && record.audience === state.resourceUrl)
    },
    revokeAllRefreshTokens: () => {
      for (const record of refreshTokens.values()) record.revoked = true
    },
    expireAllAccessTokens: () => {
      for (const record of accessTokens.values()) record.expiresAt = 0
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }

  const issueTokens = (clientId: string, resource: string, scope: string) => {
    const access = token()
    accessTokens.set(access, {
      clientId,
      audience: resource,
      expiresAt: Date.now() + (options.accessTokenLifetimeSeconds ?? 3600) * 1000,
      revoked: false,
    })
    const refresh = token()
    refreshTokens.set(refresh, { clientId, resource, scope, revoked: false })
    const body: Record<string, unknown> = {
      access_token: access,
      token_type: "Bearer",
      expires_in: options.accessTokenLifetimeSeconds ?? 3600,
      refresh_token: refresh,
      scope,
    }
    if (options.idTokenEmail) {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
      body.id_token = `${encode({ alg: "none", typ: "JWT" })}.${encode({ iss: state.issuer, sub: "person-1", email: options.idTokenEmail })}.`
    }
    return body
  }

  const authenticateClient = (request: IncomingMessage, form: URLSearchParams): Client | null => {
    const header = request.headers.authorization
    if (header?.startsWith("Basic ")) {
      const [id, secret] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":").map((part) => decodeURIComponent(part.replace(/\+/gu, " ")))
      const client = clients.get(id ?? "")
      return client && client.method === "client_secret_basic" && client.secret === secret ? client : null
    }
    const client = clients.get(form.get("client_id") ?? "")
    if (!client) return null
    if (client.method === "none") return form.has("client_secret") ? null : client
    if (client.method === "client_secret_post") return form.get("client_secret") === client.secret ? client : null
    return null
  }

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", origin)
      const pathName = url.pathname

      if (pathName === "/mcp") {
        if (request.method !== "POST") {
          response.writeHead(405)
          response.end()
          return
        }
        const authorization = request.headers.authorization ?? ""
        const bearer = /^Bearer (.+)$/u.exec(authorization)?.[1] ?? ""
        if (!state.isAccessTokenValid(bearer)) {
          state.counters.mcpRejected += 1
          if (!authorization) state.counters.challenges += 1
          response.writeHead(401, {
            "www-authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          response.end()
          return
        }
        state.counters.mcpAuthorized += 1
        state.acceptedBearers.push(authorization)
        const message = JSON.parse(await readBody(request) || "{}") as { id?: unknown; method?: string }
        if (message.id === undefined) {
          response.writeHead(202)
          response.end()
          return
        }
        if (message.method === "initialize") {
          json(response, 200, {
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "connector-test", version: "1" } },
          })
          return
        }
        if (message.method === "tools/list") {
          json(response, 200, {
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: [{ name: "whoami", description: "Says who is signed in.", inputSchema: { type: "object", properties: {} } }] },
          })
          return
        }
        if (message.method === "tools/call") {
          json(response, 200, { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "signed in" }] } })
          return
        }
        json(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } })
        return
      }

      if (pathName === "/.well-known/oauth-protected-resource/mcp" && request.method === "GET") {
        json(response, 200, {
          resource: options.prmResourceOverride ?? state.resourceUrl,
          authorization_servers: [state.issuer],
          scopes_supported: scopes,
          bearer_methods_supported: ["header"],
        })
        return
      }

      if (pathName === "/.well-known/oauth-authorization-server/oauth" && request.method === "GET") {
        json(response, 200, {
          issuer: state.issuer,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          ...(options.offerRegistration === false ? {} : { registration_endpoint: `${origin}/oauth/register` }),
          ...(options.offerRevocation === false ? {} : { revocation_endpoint: `${origin}/oauth/revoke` }),
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: options.offerS256 === false ? ["plain"] : ["S256"],
          token_endpoint_auth_methods_supported: options.tokenEndpointAuthMethods ?? ["none"],
          scopes_supported: scopes,
          authorization_response_iss_parameter_supported: options.issParameter !== false,
        })
        return
      }

      if (pathName === "/oauth/register" && request.method === "POST") {
        state.counters.registrations += 1
        const body = JSON.parse(await readBody(request) || "{}") as Record<string, unknown>
        state.registrationBodies.push(body)
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((item): item is string => typeof item === "string") : []
        if (redirectUris.length !== 1 || !/^http:\/\/127\.0\.0\.1:\d+\/callback$/u.test(redirectUris[0]!)) {
          json(response, 400, { error: "invalid_redirect_uri" })
          return
        }
        const supported = options.tokenEndpointAuthMethods ?? ["none"]
        const requested = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "client_secret_basic"
        const method = supported.includes(requested) ? requested : supported[0]!
        const client: Client = {
          clientId: `client-${token()}`,
          secret: method === "none" ? null : `secret-${token()}`,
          method,
          redirectUris,
        }
        clients.set(client.clientId, client)
        json(response, 201, {
          client_id: client.clientId,
          ...(client.secret ? { client_secret: client.secret, client_secret_expires_at: 0 } : {}),
          token_endpoint_auth_method: method,
          redirect_uris: redirectUris,
        })
        return
      }

      if (pathName === "/oauth/authorize" && request.method === "GET") {
        state.counters.authorizeRequests += 1
        const params = url.searchParams
        state.lastAuthorizeParams = new URLSearchParams(params)
        const client = clients.get(params.get("client_id") ?? "")
        const redirectUri = params.get("redirect_uri") ?? ""
        if (!client || !client.redirectUris.includes(redirectUri)) {
          response.writeHead(400, { "content-type": "text/plain" })
          response.end("unknown client or redirect")
          return
        }
        const redirect = new URL(redirectUri)
        const stateParam = params.get("state")
        if (stateParam) redirect.searchParams.set("state", stateParam)
        const valid = params.get("response_type") === "code"
          && params.get("code_challenge_method") === "S256"
          && /^[A-Za-z0-9_-]{43}$/u.test(params.get("code_challenge") ?? "")
          && Boolean(stateParam)
          && params.get("resource") === state.resourceUrl
        if (!valid) {
          redirect.searchParams.set("error", "invalid_request")
        } else if ((options.decision ?? "approve") === "deny") {
          redirect.searchParams.set("error", "access_denied")
        } else {
          const code = token()
          codes.set(code, {
            clientId: client.clientId,
            redirectUri,
            challenge: params.get("code_challenge")!,
            resource: params.get("resource")!,
            scope: params.get("scope") ?? "",
            used: false,
          })
          redirect.searchParams.set("code", code)
        }
        if (options.issParameter !== false) redirect.searchParams.set("iss", state.issuer)
        response.writeHead(302, { location: redirect.toString() })
        response.end()
        return
      }

      if (pathName === "/oauth/token" && request.method === "POST") {
        const form = new URLSearchParams(await readBody(request))
        state.lastTokenForm = form
        if (state.failTokenEndpoint !== null) {
          json(response, state.failTokenEndpoint, { error: "temporarily_unavailable" })
          return
        }
        const client = authenticateClient(request, form)
        if (!client) {
          json(response, 401, { error: "invalid_client" })
          return
        }
        const grant = form.get("grant_type")
        if (grant === "authorization_code") {
          state.counters.codeGrants += 1
          const code = codes.get(form.get("code") ?? "")
          if (!code || code.used || code.clientId !== client.clientId || code.redirectUri !== form.get("redirect_uri")
            || s256(form.get("code_verifier") ?? "") !== code.challenge || form.get("resource") !== code.resource) {
            if (code) code.used = true
            json(response, 400, { error: "invalid_grant" })
            return
          }
          code.used = true
          json(response, 200, issueTokens(client.clientId, code.resource, code.scope))
          return
        }
        if (grant === "refresh_token") {
          state.counters.refreshGrants += 1
          const presented = form.get("refresh_token") ?? ""
          const record = refreshTokens.get(presented)
          if (!record || record.revoked || record.clientId !== client.clientId || form.get("resource") !== record.resource) {
            json(response, 400, { error: "invalid_grant" })
            return
          }
          const body = issueTokens(client.clientId, record.resource, record.scope)
          if (options.rotateRefreshTokens === false) {
            refreshTokens.delete(body.refresh_token as string)
            delete body.refresh_token
          } else {
            record.revoked = true
          }
          json(response, 200, body)
          return
        }
        json(response, 400, { error: "unsupported_grant_type" })
        return
      }

      if (pathName === "/oauth/revoke" && request.method === "POST") {
        const form = new URLSearchParams(await readBody(request))
        const client = authenticateClient(request, form)
        if (!client) {
          json(response, 401, { error: "invalid_client" })
          return
        }
        state.counters.revocations += 1
        const value = form.get("token") ?? ""
        const access = accessTokens.get(value)
        if (access && access.clientId === client.clientId) access.revoked = true
        const refresh = refreshTokens.get(value)
        if (refresh && refresh.clientId === client.clientId) {
          refresh.revoked = true
          // RFC 7009 §2.1: revoking a refresh token may revoke its access tokens; this server does.
          for (const candidate of accessTokens.values()) if (candidate.clientId === client.clientId) candidate.revoked = true
        }
        response.writeHead(200)
        response.end()
        return
      }

      response.writeHead(404)
      response.end()
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })

  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, () => resolve()))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.origin = origin
  state.resourceUrl = `${origin}/mcp`
  state.issuer = `${origin}/oauth`
  return state
}

/**
 * The browser step, done by an HTTP client: open the sign-in URL, let the
 * service answer with its redirect, and follow that redirect to the loopback
 * address — exactly the two requests a browser makes after the person approves.
 */
export async function completeConnectorBrowserStep(authorizationUrl: string): Promise<{
  location: string
  callbackStatus: number
  callbackPage: string
}> {
  const authorize = await fetch(authorizationUrl, { redirect: "manual" })
  const location = authorize.headers.get("location")
  if (authorize.status !== 302 || !location) throw new Error(`the sign-in page did not redirect (${authorize.status})`)
  const callback = await fetch(location)
  return { location, callbackStatus: callback.status, callbackPage: await callback.text() }
}
