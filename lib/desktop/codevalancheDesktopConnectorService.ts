import { resolveCodevalancheSecretProtector, type CodevalancheSecretProtector } from "./codevalancheDesktopSecretAtRest.ts"
import { withCodevalancheDesktopPluginRegistryMutation } from "./plugins/codevalancheDesktopPluginRegistryMutation.ts"
/**
 * In-app connector sign-in: one contract for every hosted service in the
 * Plugins directory (owner decision 2026-09-23 §3).
 *
 *   1. Connect  -> discovery, dynamic registration, a loopback listener on
 *                  127.0.0.1, PKCE + state, and the service's sign-in URL,
 *                  which the page opens in the SYSTEM browser.
 *   2. The person signs in once and approves.
 *   3. Callback -> the one valid callback is exchanged for tokens, which go to
 *                  the private store; the registry gets the MCP row (URL only).
 *   4. Launch   -> every Claude Code and Codex run reads the row through the
 *                  plugin registry; `prepareCodevalancheDesktopPluginLaunchArgs`
 *                  asks this module for a fresh access token and hands it to
 *                  the harness as an `Authorization` header through lane P's
 *                  private channels (Claude: the per-run `mcp.json` in
 *                  harness-private; Codex: `env_http_headers` naming a variable
 *                  in the process environment). Never on a command line.
 *   5. Expiry   -> refreshed at launch, one refresh at a time per connector;
 *                  a refresh the service rejects turns the row into
 *                  "Sign in again".
 *   6. Disconnect -> revoke when the service offers it, then delete.
 *
 * Logs (`<profile>/logs/connectors.log`) record the connector id, the step,
 * the outcome and an HTTP status CLASS. Nothing else.
 */

import { randomBytes } from "node:crypto"
import path from "node:path"

import { appendRotatingLogLine } from "../observability/rotatingFile.ts"
import { createCodevalancheOutboundFetch } from "../runtime/codevalancheOutboundHttpClient.ts"
import { CODEVALANCHE_DESKTOP_CONNECTOR_VERDICTS } from "./codevalancheDesktopConnectorCatalog.ts"
import {
  buildCodevalancheConnectorLoopbackCopy,
  startCodevalancheConnectorLoopback,
  type CodevalancheConnectorLoopbackCallback,
  type CodevalancheConnectorLoopbackHandle,
} from "./codevalancheDesktopConnectorLoopback.ts"
import {
  CodevalancheConnectorOAuthError,
  buildCodevalancheConnectorAuthorizationUrl,
  createCodevalancheConnectorPkcePair,
  createCodevalancheConnectorState,
  discoverCodevalancheConnector,
  exchangeCodevalancheConnectorAuthorizationCode,
  isCodevalancheConnectorEndpointAllowed,
  isSameCodevalancheConnectorResource,
  readCodevalancheConnectorAccountLabelFromIdToken,
  refreshCodevalancheConnectorAccessToken,
  registerCodevalancheConnectorClient,
  revokeCodevalancheConnectorToken,
  type CodevalancheConnectorDiscovery,
  type CodevalancheConnectorFailure,
  type CodevalancheConnectorFetch,
  type CodevalancheConnectorRegisteredClient,
  type CodevalancheConnectorStatusClass,
  type CodevalancheConnectorTokenClient,
} from "./codevalancheDesktopConnectorOAuth.ts"
import {
  readCodevalancheConnectorStore,
  resolveCodevalancheConnectorStorePath,
  updateCodevalancheConnectorStore,
  withCodevalancheConnectorLock,
  type CodevalancheConnectorRecord,
} from "./codevalancheDesktopConnectorStore.ts"
import { CODEVALANCHE_DESKTOP_PLUGIN_CATALOG } from "./plugins/index.ts"
import {
  createCodevalancheDesktopUserMcpPluginEntry,
  isCodevalancheDesktopPluginEntryInScope,
  readCodevalancheDesktopPluginRegistry,
  removeCodevalancheDesktopPluginEntry,
  resolveCodevalancheDesktopPluginEffectiveEnabled,
  upsertCodevalancheDesktopPluginEntry,
  writeCodevalancheDesktopPluginRegistry,
  type CodevalancheDesktopPluginEntry,
  type CodevalancheDesktopPluginRegistryDocument,
} from "./codevalancheDesktopPluginRegistry.ts"

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export type CodevalancheConnectorDefinition = Readonly<{
  /** The Plugins catalog id; also the connector id. */
  id: string
  name: string
  resourceUrl: string
  iconId: string
  sourceLabel: string
}>

const DEFINITIONS_OVERRIDE_KEY = Symbol.for("codevalanche.desktop.connector.definitionsForTesting")

/** The directory rows that fit the contract (see `codevalancheDesktopConnectorCatalog.ts`). */
export function listCodevalancheConnectorDefinitions(): CodevalancheConnectorDefinition[] {
  const override = (globalThis as unknown as Record<symbol, readonly CodevalancheConnectorDefinition[] | undefined>)[DEFINITIONS_OVERRIDE_KEY]
  if (override) return [...override]
  const definitions: CodevalancheConnectorDefinition[] = []
  for (const catalog of CODEVALANCHE_DESKTOP_PLUGIN_CATALOG) {
    const verdict = CODEVALANCHE_DESKTOP_CONNECTOR_VERDICTS[catalog.id]
    if (catalog.install.kind !== "mcp-http" || verdict?.contract !== "fits") continue
    // The verdict names the URL that was checked; a catalog that moved its URL
    // since is not the service that was checked, and is not offered.
    if (!isSameCodevalancheConnectorResource(verdict.resourceUrl, catalog.install.url)) continue
    definitions.push({
      id: catalog.id,
      name: catalog.name,
      resourceUrl: catalog.install.url,
      iconId: catalog.iconId,
      sourceLabel: catalog.sourceLabel,
    })
  }
  if (resolveCodevalancheSecretProtector()) definitions.push({ id: "supabase", name: "Supabase", resourceUrl: "https://mcp.supabase.com/mcp", iconId: "supabase", sourceLabel: "supabase.com" })
  return definitions
}

// ---------------------------------------------------------------------------
// Dependencies and logging
// ---------------------------------------------------------------------------

export type CodevalancheConnectorLogEvent = Readonly<{
  connector: string
  step: "discovery" | "registration" | "authorize" | "callback" | "token" | "refresh" | "revoke" | "store" | "registry" | "disconnect" | "launch"
  outcome: "ok" | "failed" | "denied" | "timeout" | "cancelled" | "needs_sign_in" | "unavailable" | "skipped"
  status?: CodevalancheConnectorStatusClass | null
}>

export type CodevalancheConnectorServiceDeps = {
  readonly env?: NodeJS.ProcessEnv
  readonly secretProtector?: CodevalancheSecretProtector | null
  readonly fetch?: CodevalancheConnectorFetch
  readonly now?: () => number
  readonly definitions?: readonly CodevalancheConnectorDefinition[]
  /** How long a started sign-in waits for the browser. Default 10 minutes. */
  readonly connectTimeoutMs?: number
  /** Per HTTP exchange with the service. Default 20 seconds. */
  readonly requestTimeoutMs?: number
  readonly log?: (event: CodevalancheConnectorLogEvent) => void
}

const CODEVALANCHE_CONNECTOR_CONNECT_TIMEOUT_MS = 10 * 60_000
const CODEVALANCHE_CONNECTOR_REQUEST_TIMEOUT_MS = 20_000
/**
 * A token with less than this left is refreshed before a launch. A run can
 * outlast what is left of a token; the margin keeps the common case (a run
 * shorter than a quarter hour) from starting with a token about to end.
 */
const CODEVALANCHE_CONNECTOR_REFRESH_MARGIN_MS = 15 * 60_000

function resolveEnv(deps: CodevalancheConnectorServiceDeps): NodeJS.ProcessEnv {
  return deps.env ?? process.env
}

/**
 * Every request a connector sign-in makes (discovery, registration, token,
 * refresh, revocation) leaves through the governed egress door, in the
 * identity lane: public addresses only, no redirects, short bounded budgets
 * (tests/codevalanche-outbound-egress-door-adoption.test.mts). A loopback
 * address is served by the loopback identity lane ONLY under
 * NODE_ENV development/test - the same rule as the account identity service
 * (lib/codevalanche/accounts/accountIdentityService.ts) - so the in-repo test
 * authorization server works while the packaged app (NODE_ENV production)
 * refuses any discovery metadata that points a sign-in at this computer.
 */
const connectorIdentityFetches = new Map<"identity_admin" | "loopback_identity", ReturnType<typeof createCodevalancheOutboundFetch>>()

function connectorDoorFor(url: string): ReturnType<typeof createCodevalancheOutboundFetch> {
  let local = false
  try { local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname) } catch { local = false }
  const kind = local && ["development", "test"].includes(process.env.NODE_ENV || "") ? "loopback_identity" : "identity_admin"
  let door = connectorIdentityFetches.get(kind)
  if (!door) {
    door = createCodevalancheOutboundFetch(kind)
    connectorIdentityFetches.set(kind, door)
  }
  return door
}

function resolveFetch(deps: CodevalancheConnectorServiceDeps): CodevalancheConnectorFetch {
  if (deps.fetch) return deps.fetch
  return (input, init) => connectorDoorFor(input)(input, {
    ...(init?.method ? { method: init.method } : {}),
    ...(init?.headers ? { headers: init.headers } : {}),
    ...(typeof init?.body === "string" ? { body: init.body } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
    ...(init?.redirect ? { redirect: init.redirect } : {}),
  })
}

function resolveNow(deps: CodevalancheConnectorServiceDeps): number {
  return (deps.now ?? Date.now)()
}

function requestSignal(deps: CodevalancheConnectorServiceDeps): AbortSignal {
  return AbortSignal.timeout(deps.requestTimeoutMs ?? CODEVALANCHE_CONNECTOR_REQUEST_TIMEOUT_MS)
}

function resolveCodevalancheConnectorLogPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!userDataDir || !path.isAbsolute(userDataDir)) return null
  return path.join(/*turbopackIgnore: true*/ userDataDir, "logs", "connectors.log")
}

function log(deps: CodevalancheConnectorServiceDeps, event: CodevalancheConnectorLogEvent): void {
  if (deps.log) {
    try {
      deps.log(event)
    } catch {
      // A log sink never becomes the failure.
    }
    return
  }
  const logPath = resolveCodevalancheConnectorLogPath(resolveEnv(deps))
  if (!logPath) return
  const line = `${JSON.stringify({
    time: new Date().toISOString(),
    connector: event.connector,
    step: event.step,
    outcome: event.outcome,
    ...(event.status ? { status: event.status } : {}),
  })}\n`
  void appendRotatingLogLine({ logPath, line }).catch(() => undefined)
}

function findDefinition(connectorId: string, deps: CodevalancheConnectorServiceDeps): CodevalancheConnectorDefinition | null {
  const definitions = deps.definitions ?? listCodevalancheConnectorDefinitions()
  return definitions.find((definition) => definition.id === connectorId) ?? null
}

function failureOf(error: unknown, fallback: CodevalancheConnectorFailure): {
  code: CodevalancheConnectorFailure
  status: CodevalancheConnectorStatusClass | null
} {
  if (error instanceof CodevalancheConnectorOAuthError) return { code: error.code, status: error.statusClass }
  return { code: fallback, status: null }
}

function tokenClientOf(record: CodevalancheConnectorRecord): CodevalancheConnectorTokenClient {
  return {
    tokenEndpoint: record.tokenEndpoint,
    clientId: record.clientId,
    clientSecret: record.clientSecret,
    tokenEndpointAuthMethod: record.tokenEndpointAuthMethod,
  }
}

// ---------------------------------------------------------------------------
// Registry row
// ---------------------------------------------------------------------------

function buildConnectorEntry(definition: CodevalancheConnectorDefinition): CodevalancheDesktopPluginEntry | null {
  return createCodevalancheDesktopUserMcpPluginEntry({
    name: definition.name,
    transport: { type: "http", url: definition.resourceUrl, headers: {} },
    catalogId: definition.id,
    iconId: definition.iconId,
    origin: "catalog",
    sourceLabel: definition.sourceLabel,
  })
}

/** The registry id this connector's row has (the same id "Install" gave a catalog row). */
function resolveCodevalancheConnectorEntryId(definition: CodevalancheConnectorDefinition): string | null {
  return buildConnectorEntry(definition)?.id ?? null
}

/**
 * Makes sure the registry has the connector's MCP row: the URL and no header.
 * An existing row keeps its switches; its URL is put back to the one the
 * sign-in is for, so the token can never be sent anywhere else.
 */
async function ensureConnectorRegistryEntry(
  definition: CodevalancheConnectorDefinition,
  deps: CodevalancheConnectorServiceDeps,
): Promise<{ ok: true; entryId: string } | { ok: false }> {
  const env = resolveEnv(deps)
  // Supabase is dispatched by the guarded adapter, never directly by a harness.
  if (definition.id === "supabase") return { ok: true, entryId: "supabase" }
  return withCodevalancheDesktopPluginRegistryMutation(async () => {
    const fresh = buildConnectorEntry(definition)
    if (!fresh) return { ok: false } as const
    const { document, policyRefusal } = await readCodevalancheDesktopPluginRegistry(env)
    if (policyRefusal) return { ok: false } as const
    const existing = document.entries.find((entry) => entry.id === fresh.id)
    let next: CodevalancheDesktopPluginRegistryDocument
    if (existing && existing.mcp?.type === "http" && isSameCodevalancheConnectorResource(existing.mcp.url, definition.resourceUrl)
      && Object.keys(existing.mcp.headers).length === 0) {
      return { ok: true, entryId: existing.id } as const
    }
    if (existing) {
      next = upsertCodevalancheDesktopPluginEntry(document, {
        ...existing,
        mcp: { type: "http", url: definition.resourceUrl, headers: {} },
        updatedAt: new Date(resolveNow(deps)).toISOString(),
      })
    } else {
      next = upsertCodevalancheDesktopPluginEntry(document, fresh)
    }
    const written = await writeCodevalancheDesktopPluginRegistry(next, env)
    return written.ok ? { ok: true, entryId: fresh.id } as const : { ok: false } as const
  }, env)
}

async function removeConnectorRegistryEntry(entryId: string, deps: CodevalancheConnectorServiceDeps): Promise<void> {
  const env = resolveEnv(deps)
  await withCodevalancheDesktopPluginRegistryMutation(async () => {
    const { document, policyRefusal } = await readCodevalancheDesktopPluginRegistry(env)
    if (policyRefusal) return
    const entry = document.entries.find((candidate) => candidate.id === entryId)
    if (!entry || entry.origin !== "catalog") return
    const next = removeCodevalancheDesktopPluginEntry(document, entryId)
    if (next) await writeCodevalancheDesktopPluginRegistry(next, env)
  }, env)
}

// ---------------------------------------------------------------------------
// Pending sign-ins
// ---------------------------------------------------------------------------

type CodevalancheConnectorConnectResult =
  | Readonly<{ state: "connected"; connectorId: string; accountLabel: string | null }>
  | Readonly<{ state: "failed"; connectorId: string; error: CodevalancheConnectorFailure }>

type PendingConnect = {
  retire: (reason?: "cancel" | "disconnect" | "replace") => void
  pendingId: string
  connectorId: string
  expiresAt: number
  loopback: CodevalancheConnectorLoopbackHandle
  result: CodevalancheConnectorConnectResult | null
  finishedAt: number | null
  settled: Promise<CodevalancheConnectorConnectResult>
  resolve: (result: CodevalancheConnectorConnectResult) => void
}

const PENDING_KEY = Symbol.for("codevalanche.desktop.connector.pending")
/** A finished sign-in's result stays readable this long for the page's last wait. */
const FINISHED_RETENTION_MS = 5 * 60_000

function pendingTable(): Map<string, PendingConnect> {
  const holder = globalThis as unknown as Record<symbol, Map<string, PendingConnect> | undefined>
  let table = holder[PENDING_KEY]
  if (!table) {
    table = new Map()
    holder[PENDING_KEY] = table
  }
  return table
}

function purgeFinished(now: number): void {
  const table = pendingTable()
  for (const [id, pending] of table) {
    if (pending.finishedAt !== null && now - pending.finishedAt > FINISHED_RETENTION_MS) table.delete(id)
  }
}

function finish(pending: PendingConnect, result: CodevalancheConnectorConnectResult, now: number): void {
  if (pending.result) return
  pending.result = result
  pending.finishedAt = now
  pending.resolve(result)
}

export type CodevalancheConnectorBeginResult =
  | Readonly<{ ok: true; pendingId: string; connectorId: string; authorizationUrl: string; expiresAt: string }>
  | Readonly<{ ok: false; error: CodevalancheConnectorFailure }>

/**
 * Steps 1 and 2 of the contract up to the browser: everything the sign-in page
 * needs is prepared, and the listener is waiting for its callback.
 */
export async function beginCodevalancheConnectorConnect(
  input: { connectorId: string },
  deps: CodevalancheConnectorServiceDeps = {},
): Promise<CodevalancheConnectorBeginResult> {
  const env = resolveEnv(deps)
  const fetchImpl = resolveFetch(deps)
  purgeFinished(resolveNow(deps))
  const definition = findDefinition(input.connectorId, deps)
  if (!definition) return { ok: false, error: "unknown_connector" }
  if (!resolveCodevalancheConnectorStorePath(env) || definition.id === "supabase" && !(deps.secretProtector !== undefined ? deps.secretProtector : resolveCodevalancheSecretProtector(env))) {
    log(deps, { connector: definition.id, step: "store", outcome: "unavailable" })
    return { ok: false, error: "store_unavailable" }
  }
  const registry = await readCodevalancheDesktopPluginRegistry(env)
  if (registry.policyRefusal) {
    log(deps, { connector: definition.id, step: "registry", outcome: "failed" })
    return { ok: false, error: "registry_refused" }
  }
  // One sign-in per connector at a time: a second Connect replaces the first.
  for (const pending of pendingTable().values()) {
    if (pending.connectorId === definition.id && !pending.result) { pending.retire?.("replace"); pending.loopback.close() }
  }

  let discovery: CodevalancheConnectorDiscovery
  try {
    discovery = await discoverCodevalancheConnector({ resourceUrl: definition.resourceUrl, fetch: fetchImpl, signal: requestSignal(deps) })
    log(deps, { connector: definition.id, step: "discovery", outcome: "ok" })
  } catch (error) {
    const failure = failureOf(error, "discovery_failed")
    log(deps, { connector: definition.id, step: "discovery", outcome: "failed", status: failure.status })
    return { ok: false, error: failure.code }
  }

  const state = createCodevalancheConnectorState()
  const pkce = createCodevalancheConnectorPkcePair()
  // Held in this closure only, and wiped the moment it is used or abandoned:
  // the verifier is single-use and never written anywhere.
  const secrets: { verifier: string; client: CodevalancheConnectorRegisteredClient | null; redirectUri: string; retired: boolean; retirement?: "cancel" | "disconnect" | "replace" } = {
    verifier: pkce.verifier,
    client: null,
    redirectUri: "",
    retired: false,
  }
  let resolveSettled!: (result: CodevalancheConnectorConnectResult) => void
  const settled = new Promise<CodevalancheConnectorConnectResult>((resolve) => {
    resolveSettled = resolve
  })
  const pendingId = randomBytes(16).toString("hex")
  const timeoutMs = deps.connectTimeoutMs ?? CODEVALANCHE_CONNECTOR_CONNECT_TIMEOUT_MS
  let pending: PendingConnect | null = null

  let loopback: CodevalancheConnectorLoopbackHandle
  try {
    loopback = await startCodevalancheConnectorLoopback({
      expectedState: state,
      timeoutMs,
      copy: buildCodevalancheConnectorLoopbackCopy(definition.name),
      handleCallback: async (callback) => {
        const result = await completeCodevalancheConnectorConnect({
          definition, discovery, secrets, callback, deps,
          onCommitted: (connected) => { if (pending) finish(pending, connected, resolveNow(deps)) },
        })
        if (pending) finish(pending, result, resolveNow(deps))
        if (result.state === "connected") return "connected"
        return result.error === "denied" ? "denied" : "failed"
      },
    })
  } catch {
    log(deps, { connector: definition.id, step: "authorize", outcome: "failed" })
    return { ok: false, error: "loopback_failed" }
  }
  secrets.redirectUri = loopback.redirectUri

  try {
    secrets.client = await registerCodevalancheConnectorClient({
      discovery,
      redirectUri: loopback.redirectUri,
      fetch: fetchImpl,
      signal: requestSignal(deps),
    })
    log(deps, { connector: definition.id, step: "registration", outcome: "ok", status: "2xx" })
  } catch (error) {
    secrets.verifier = ""
    loopback.close()
    const failure = failureOf(error, "registration_failed")
    log(deps, { connector: definition.id, step: "registration", outcome: "failed", status: failure.status })
    return { ok: false, error: failure.code }
  }

  const authorizationUrl = buildCodevalancheConnectorAuthorizationUrl({
    discovery,
    clientId: secrets.client.clientId,
    redirectUri: loopback.redirectUri,
    state,
    codeChallenge: pkce.challenge,
  })
  const expiresAt = resolveNow(deps) + timeoutMs
  pending = {
    retire: (reason = "cancel") => { secrets.retired = true; secrets.retirement = reason },
    pendingId,
    connectorId: definition.id,
    expiresAt,
    loopback,
    result: null,
    finishedAt: null,
    settled,
    resolve: resolveSettled,
  }
  pendingTable().set(pendingId, pending)
  const registered = pending
  void loopback.outcome.then((outcome) => {
    if (outcome.kind === "closed") secrets.retired = true
    secrets.verifier = ""
    secrets.client = null
    if (outcome.kind === "timeout") {
      log(deps, { connector: definition.id, step: "callback", outcome: "timeout" })
      finish(registered, { state: "failed", connectorId: definition.id, error: "timeout" }, resolveNow(deps))
    } else if (outcome.kind === "closed") {
      log(deps, { connector: definition.id, step: "callback", outcome: "cancelled" })
      finish(registered, { state: "failed", connectorId: definition.id, error: "cancelled" }, resolveNow(deps))
    }
  })
  log(deps, { connector: definition.id, step: "authorize", outcome: "ok" })
  return { ok: true, pendingId, connectorId: definition.id, authorizationUrl, expiresAt: new Date(expiresAt).toISOString() }
}

/** Step 4: the one valid callback. Returns what the browser tab and the page are told. */
async function completeCodevalancheConnectorConnect(input: {
  definition: CodevalancheConnectorDefinition
  discovery: CodevalancheConnectorDiscovery
  secrets: { verifier: string; client: CodevalancheConnectorRegisteredClient | null; redirectUri: string; retired: boolean; retirement?: "cancel" | "disconnect" | "replace" }
  callback: CodevalancheConnectorLoopbackCallback
  deps: CodevalancheConnectorServiceDeps
  onCommitted: (result: CodevalancheConnectorConnectResult) => void
}): Promise<CodevalancheConnectorConnectResult> {
  const { definition, discovery, deps } = input
  const connectorId = definition.id
  const verifier = input.secrets.verifier
  const client = input.secrets.client
  // Single use: whatever happens next, this verifier is never usable again.
  input.secrets.verifier = ""
  if (input.callback.kind === "error") {
    const denied = input.callback.error === "access_denied"
    log(deps, { connector: connectorId, step: "callback", outcome: denied ? "denied" : "failed" })
    return { state: "failed", connectorId, error: denied ? "denied" : "provider_error" }
  }
  if (!verifier || !client) {
    log(deps, { connector: connectorId, step: "callback", outcome: "cancelled" })
    return { state: "failed", connectorId, error: "cancelled" }
  }
  const server = discovery.authorizationServer
  // RFC 9207: a server that says it sends `iss` must send its own; any `iss`
  // that is present must be the issuer this sign-in started with.
  const iss = input.callback.iss
  if (iss !== null ? iss.replace(/\/+$/u, "") !== server.issuer.replace(/\/+$/u, "") : server.issParameterSupported) {
    log(deps, { connector: connectorId, step: "callback", outcome: "failed" })
    return { state: "failed", connectorId, error: "issuer_mismatch" }
  }
  log(deps, { connector: connectorId, step: "callback", outcome: "ok" })
  const tokenClient: CodevalancheConnectorTokenClient = { tokenEndpoint: server.tokenEndpoint, ...client }
  const fetchImpl = resolveFetch(deps)
  let tokens
  try {
    tokens = await exchangeCodevalancheConnectorAuthorizationCode({
      client: tokenClient,
      code: input.callback.code,
      redirectUri: input.secrets.redirectUri,
      codeVerifier: verifier,
      resource: discovery.resource,
      fetch: fetchImpl,
      signal: requestSignal(deps),
      now: resolveNow(deps),
    })
    log(deps, { connector: connectorId, step: "token", outcome: "ok", status: "2xx" })
  } catch (error) {
    const failure = failureOf(error, "token_exchange_failed")
    log(deps, { connector: connectorId, step: "token", outcome: "failed", status: failure.status })
    return { state: "failed", connectorId, error: "token_exchange_failed" }
  }
  const nowIso = new Date(resolveNow(deps)).toISOString()
  const accountLabel = readCodevalancheConnectorAccountLabelFromIdToken(tokens.idToken)
  const entryId = resolveCodevalancheConnectorEntryId(definition)
  if (!entryId) return { state: "failed", connectorId, error: "registry_refused" }
  const record: CodevalancheConnectorRecord = {
    connectorId,
    entryId,
    resourceUrl: definition.resourceUrl,
    resource: discovery.resource,
    issuer: server.issuer,
    tokenEndpoint: server.tokenEndpoint,
    revocationEndpoint: server.revocationEndpoint,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    scopes: tokens.scope ? tokens.scope.split(/\s+/u).filter(Boolean) : [...discovery.scopes],
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt !== null ? new Date(tokens.expiresAt).toISOString() : null,
    accountLabel,
    connectedAt: nowIso,
    updatedAt: nowIso,
    state: "connected",
  }
  let retiredBeforeCommit = false
  let previousRecord: CodevalancheConnectorRecord | undefined
  const stored = await withCodevalancheConnectorLock(`connector:${connectorId}`, () => {
    if (input.secrets.retired) {
      retiredBeforeCommit = true
      return Promise.resolve({ ok: true, records: {} } as const)
    }
    return updateCodevalancheConnectorStore((records) => {
      previousRecord = records[connectorId]
      if (input.secrets.retired) { retiredBeforeCommit = true; return }
      records[connectorId] = record
    }, { env: resolveEnv(deps), secretProtector: deps.secretProtector })
  })
  if (retiredBeforeCommit) {
    log(deps, { connector: connectorId, step: "store", outcome: "cancelled" })
    await revokeRecordTokens(record, deps)
    return { state: "failed", connectorId, error: "cancelled" }
  }
  if (!stored.ok) {
    log(deps, { connector: connectorId, step: "store", outcome: "failed" })
    await revokeRecordTokens(record, deps)
    return { state: "failed", connectorId, error: "store_unavailable" }
  }
  log(deps, { connector: connectorId, step: "store", outcome: "ok" })
  const rollbackRetired = async (removeEntry: boolean) => {
    await withCodevalancheConnectorLock(`connector:${connectorId}`, async () => {
      let eligible = false
      await updateCodevalancheConnectorStore((records) => {
        const current = records[connectorId]
        if (!current) { eligible = true; return }
        if (current.accessToken !== record.accessToken || current.connectedAt !== record.connectedAt || current.updatedAt !== record.updatedAt) return
        eligible = true
        if (previousRecord && input.secrets.retirement !== "disconnect") records[connectorId] = previousRecord
        else delete records[connectorId]
      }, { env: resolveEnv(deps), secretProtector: deps.secretProtector })
      if (removeEntry && eligible && (!previousRecord || input.secrets.retirement === "disconnect")) await removeConnectorRegistryEntry(entryId, deps)
    })
    await revokeRecordTokens(record, deps)
    return { state: "failed", connectorId, error: "cancelled" } as const
  }
  if (input.secrets.retired) return rollbackRetired(false)
  const entry = await ensureConnectorRegistryEntry(definition, deps)
  if (input.secrets.retired) return rollbackRetired(entry.ok)
  if (!entry.ok) {
    log(deps, { connector: connectorId, step: "registry", outcome: "failed" })
    // Tokens without a row would never be used and never be shown: undone.
    await withCodevalancheConnectorLock(`connector:${connectorId}`, () =>
      updateCodevalancheConnectorStore((records) => {
        delete records[connectorId]
      }, { env: resolveEnv(deps), secretProtector: deps.secretProtector }))
    await revokeRecordTokens(record, deps)
    return { state: "failed", connectorId, error: "registry_refused" }
  }
  log(deps, { connector: connectorId, step: "registry", outcome: "ok" })
  const connected = { state: "connected", connectorId, accountLabel } as const
  // Local custody and the registry now agree. End the cancellable phase
  // before revoking a grant that a rollback could no longer restore.
  input.onCommitted(connected)
  // A successful account switch replaces local custody; retire the old
  // service grant as well, only after the new sign-in has fully committed.
  if (previousRecord) await revokeRecordTokens(previousRecord, deps)
  return connected
}

export type CodevalancheConnectorWaitResult =
  | CodevalancheConnectorConnectResult
  | Readonly<{ state: "pending"; connectorId: string }>
  | Readonly<{ state: "unknown" }>

/**
 * The page's long wait for the browser step. Bounded by `maxWaitMs`; the page
 * asks again after a "pending" answer, so no timer runs in the Studio.
 */
export async function waitForCodevalancheConnectorConnect(
  input: { pendingId: string; maxWaitMs: number },
  deps: CodevalancheConnectorServiceDeps = {},
): Promise<CodevalancheConnectorWaitResult> {
  purgeFinished(resolveNow(deps))
  const pending = pendingTable().get(input.pendingId)
  if (!pending) return { state: "unknown" }
  if (pending.result) return pending.result
  let timer: ReturnType<typeof setTimeout> | null = null
  const elapsed = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, Math.min(input.maxWaitMs, 60_000)))
    timer.unref?.()
  })
  try {
    const result = await Promise.race([pending.settled, elapsed])
    return result ?? { state: "pending", connectorId: pending.connectorId }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Ends a waiting sign-in: the listener closes and a late callback finds nobody. */
export function cancelCodevalancheConnectorConnect(input: { pendingId: string }): boolean {
  const pending = pendingTable().get(input.pendingId)
  if (!pending || pending.result) return false
  pending.retire?.("cancel")
  pending.loopback.close()
  return true
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

type CodevalancheConnectorStatus = Readonly<{
  connectorId: string
  entryId: string
  state: "connected" | "needs_sign_in"
  accountLabel: string | null
  connectedAt: string
}>

export type CodevalancheConnectorStatusView = Readonly<{
  /** False when there is no private place to keep a sign-in (no profile). */
  storeAvailable: boolean
  connectors: readonly CodevalancheConnectorStatus[]
  /** Connectors with a sign-in waiting on the browser right now. */
  pendingConnectorIds: readonly string[]
}>

/** What the Plugins page shows. Reads the store; never touches the network. */
export async function readCodevalancheConnectorStatuses(
  deps: CodevalancheConnectorServiceDeps = {},
): Promise<CodevalancheConnectorStatusView> {
  purgeFinished(resolveNow(deps))
  const pendingConnectorIds = [...new Set([...pendingTable().values()]
    .filter((pending) => !pending.result)
    .map((pending) => pending.connectorId))]
  const read = await readCodevalancheConnectorStore({ env: resolveEnv(deps), secretProtector: deps.secretProtector })
  if (!read.ok) {
    return { storeAvailable: read.reason !== "unavailable", connectors: [], pendingConnectorIds }
  }
  const connectors: CodevalancheConnectorStatus[] = Object.values(read.records).map((record) => ({
    connectorId: record.connectorId,
    entryId: record.entryId,
    state: record.state,
    accountLabel: record.accountLabel,
    connectedAt: record.connectedAt,
  }))
  return { storeAvailable: true, connectors, pendingConnectorIds }
}

// ---------------------------------------------------------------------------
// Tokens for a launch
// ---------------------------------------------------------------------------

export type CodevalancheConnectorAccessTokenResult =
  | Readonly<{ kind: "ok"; accessToken: string }>
  | Readonly<{ kind: "needs_sign_in" }>
  | Readonly<{ kind: "unavailable" }>

async function markNeedsSignIn(connectorId: string, deps: CodevalancheConnectorServiceDeps): Promise<void> {
  await updateCodevalancheConnectorStore((records) => {
    const current = records[connectorId]
    if (!current) return
    // The dead tokens go; the row stays so the page can say "Sign in again".
    records[connectorId] = {
      ...current,
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      state: "needs_sign_in",
      updatedAt: new Date(resolveNow(deps)).toISOString(),
    }
  }, { env: resolveEnv(deps), secretProtector: deps.secretProtector })
}

/**
 * A usable access token for one connector, refreshing it when it is about to
 * end. Serialized per connector: concurrent launches wait for one refresh and
 * share its result, so a rotating refresh token is never spent twice.
 */
export async function ensureCodevalancheConnectorAccessToken(
  connectorId: string,
  deps: CodevalancheConnectorServiceDeps = {},
): Promise<CodevalancheConnectorAccessTokenResult> {
  return withCodevalancheConnectorLock(`connector:${connectorId}`, async () => {
    const read = await readCodevalancheConnectorStore({ env: resolveEnv(deps), secretProtector: deps.secretProtector })
    const record = read.ok ? read.records[connectorId] : undefined
    if (!record) return { kind: read.ok ? "needs_sign_in" : "unavailable" } as const
    if (record.state === "needs_sign_in") return { kind: "needs_sign_in" } as const
    const now = resolveNow(deps)
    const expiresAt = record.expiresAt ? Date.parse(record.expiresAt) : null
    const stillValid = record.accessToken !== null && (expiresAt === null || expiresAt > now)
    if (record.accessToken && (expiresAt === null || expiresAt - now > CODEVALANCHE_CONNECTOR_REFRESH_MARGIN_MS)) {
      return { kind: "ok", accessToken: record.accessToken } as const
    }
    if (!record.refreshToken) {
      if (stillValid && record.accessToken) return { kind: "ok", accessToken: record.accessToken } as const
      log(deps, { connector: connectorId, step: "refresh", outcome: "needs_sign_in" })
      await markNeedsSignIn(connectorId, deps)
      return { kind: "needs_sign_in" } as const
    }
    if (!isCodevalancheConnectorEndpointAllowed(record.tokenEndpoint, record.resourceUrl)) {
      log(deps, { connector: connectorId, step: "refresh", outcome: "needs_sign_in" })
      await markNeedsSignIn(connectorId, deps)
      return { kind: "needs_sign_in" } as const
    }
    try {
      const tokens = await refreshCodevalancheConnectorAccessToken({
        client: tokenClientOf(record),
        refreshToken: record.refreshToken,
        resource: record.resource,
        fetch: resolveFetch(deps),
        signal: requestSignal(deps),
        now,
      })
      log(deps, { connector: connectorId, step: "refresh", outcome: "ok", status: "2xx" })
      const stored = await updateCodevalancheConnectorStore((records) => {
        const current = records[connectorId]
        if (!current) return
        records[connectorId] = {
          ...current,
          accessToken: tokens.accessToken,
          // A server that rotates refresh tokens sends a new one; one that
          // does not keeps the old one valid.
          refreshToken: tokens.refreshToken ?? current.refreshToken,
          expiresAt: tokens.expiresAt !== null ? new Date(tokens.expiresAt).toISOString() : null,
          accountLabel: current.accountLabel ?? readCodevalancheConnectorAccountLabelFromIdToken(tokens.idToken),
          state: "connected",
          updatedAt: new Date(resolveNow(deps)).toISOString(),
        }
      }, { env: resolveEnv(deps), secretProtector: deps.secretProtector })
      if (!stored.ok) log(deps, { connector: connectorId, step: "store", outcome: "failed" })
      return { kind: "ok", accessToken: tokens.accessToken } as const
    } catch (error) {
      const failure = failureOf(error, "refresh_unavailable")
      if (failure.code === "refresh_rejected") {
        log(deps, { connector: connectorId, step: "refresh", outcome: "needs_sign_in", status: failure.status })
        await markNeedsSignIn(connectorId, deps)
        return { kind: "needs_sign_in" } as const
      }
      log(deps, { connector: connectorId, step: "refresh", outcome: "unavailable", status: failure.status })
      // Not known to be gone: a token that has not ended yet is still used,
      // and the next launch tries the refresh again.
      if (stillValid && record.accessToken) return { kind: "ok", accessToken: record.accessToken } as const
      return { kind: "unavailable" } as const
    }
  })
}

export type CodevalancheConnectorLaunchCredentials = Readonly<{
  /** entryId -> headers to put on that MCP server for this launch. */
  headersByEntryId: Readonly<Record<string, Readonly<Record<string, string>>>>
  connected: number
  needsSignIn: number
  unavailable: number
}>

export const CODEVALANCHE_CONNECTOR_NO_LAUNCH_CREDENTIALS: CodevalancheConnectorLaunchCredentials = Object.freeze({
  headersByEntryId: Object.freeze({}),
  connected: 0,
  needsSignIn: 0,
  unavailable: 0,
})

/**
 * The headers every connected, enabled connector row of this launch gets.
 *
 * A token goes ONLY to the URL it was issued for: a row whose URL no longer
 * matches the sign-in's resource gets nothing. Only rows this launch will
 * actually start are refreshed.
 */
export async function resolveCodevalancheConnectorLaunchCredentials(
  input: {
    document: CodevalancheDesktopPluginRegistryDocument
    workspaceId: string | null | undefined
    harness: "claude-code" | "codex"
    workspaceRoot?: string | null
  },
  deps: CodevalancheConnectorServiceDeps = {},
): Promise<CodevalancheConnectorLaunchCredentials> {
  const read = await readCodevalancheConnectorStore({ env: resolveEnv(deps), secretProtector: deps.secretProtector })
  if (!read.ok || Object.keys(read.records).length === 0) return CODEVALANCHE_CONNECTOR_NO_LAUNCH_CREDENTIALS
  const headersByEntryId: Record<string, Record<string, string>> = {}
  let connected = 0
  let needsSignIn = 0
  let unavailable = 0
  await Promise.all(Object.values(read.records).map(async (record) => {
    if (record.connectorId === "supabase") return
    const entry = input.document.entries.find((candidate) => candidate.id === record.entryId)
    if (!entry || entry.kind !== "mcp" || entry.mcp?.type !== "http") return
    if (!entry.harnesses.includes(input.harness)) return
    if (!isCodevalancheDesktopPluginEntryInScope(entry, input.workspaceRoot ?? null)) return
    if (!resolveCodevalancheDesktopPluginEffectiveEnabled(input.document, entry, input.workspaceId)) return
    if (!isSameCodevalancheConnectorResource(entry.mcp.url, record.resourceUrl)) {
      log(deps, { connector: record.connectorId, step: "launch", outcome: "skipped" })
      return
    }
    const token = await ensureCodevalancheConnectorAccessToken(record.connectorId, deps)
    if (token.kind === "ok") {
      headersByEntryId[entry.id] = { Authorization: `Bearer ${token.accessToken}` }
      connected += 1
    } else if (token.kind === "needs_sign_in") {
      needsSignIn += 1
    } else {
      unavailable += 1
    }
  }))
  return { headersByEntryId, connected, needsSignIn, unavailable }
}

/**
 * The registry document a launch projects, with each connected row's
 * `Authorization` header in place. In memory only: the document on disk never
 * holds it. Any other spelling of the header on the row is replaced, never
 * sent alongside.
 */
export function applyCodevalancheConnectorCredentialsToDocument(
  document: CodevalancheDesktopPluginRegistryDocument,
  credentials: CodevalancheConnectorLaunchCredentials,
): CodevalancheDesktopPluginRegistryDocument {
  if (Object.keys(credentials.headersByEntryId).length === 0) return document
  return {
    ...document,
    entries: document.entries.map((entry) => {
      const headers = credentials.headersByEntryId[entry.id]
      if (!headers || entry.mcp?.type !== "http") return entry
      const kept: Record<string, string> = {}
      const replaced = new Set(Object.keys(headers).map((name) => name.toLowerCase()))
      for (const [name, value] of Object.entries(entry.mcp.headers)) {
        if (!replaced.has(name.toLowerCase())) kept[name] = value
      }
      return { ...entry, mcp: { ...entry.mcp, headers: { ...kept, ...headers } } }
    }),
  }
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

async function revokeRecordTokens(
  record: CodevalancheConnectorRecord,
  deps: CodevalancheConnectorServiceDeps,
): Promise<"yes" | "no" | "not_offered" | "nothing"> {
  const tokens: Array<[string, "refresh_token" | "access_token"]> = []
  if (record.refreshToken) tokens.push([record.refreshToken, "refresh_token"])
  if (record.accessToken) tokens.push([record.accessToken, "access_token"])
  if (tokens.length === 0) return "nothing"
  if (!record.revocationEndpoint || !isCodevalancheConnectorEndpointAllowed(record.revocationEndpoint, record.resourceUrl)) {
    return "not_offered"
  }
  let allAccepted = true
  for (const [token, hint] of tokens) {
    const status = await revokeCodevalancheConnectorToken({
      revocationEndpoint: record.revocationEndpoint,
      client: tokenClientOf(record),
      token,
      tokenTypeHint: hint,
      fetch: resolveFetch(deps),
      signal: requestSignal(deps),
    })
    log(deps, { connector: record.connectorId, step: "revoke", outcome: status === "2xx" ? "ok" : "failed", status })
    if (status !== "2xx") allAccepted = false
  }
  return allAccepted ? "yes" : "no"
}

export type CodevalancheConnectorDisconnectResult =
  | Readonly<{ ok: true; revoked: "yes" | "no" | "not_offered" | "nothing" }>
  | Readonly<{ ok: false; error: "store_unavailable" }>

/**
 * Step 7: revoke when the service supports it, then delete — the stored
 * tokens and the registry row. A revocation that fails does not keep the
 * local copy: the person asked for it to be gone.
 */
export async function disconnectCodevalancheConnector(
  input: { connectorId: string },
  deps: CodevalancheConnectorServiceDeps = {},
): Promise<CodevalancheConnectorDisconnectResult> {
  if (input.connectorId === "supabase") {
    const { clearSupabaseBindings } = await import("./supabase/codevalancheSupabaseBindingStore.ts")
    await clearSupabaseBindings({ env: resolveEnv(deps) })
  }
  for (const pending of pendingTable().values()) {
    if (pending.connectorId === input.connectorId && !pending.result) { pending.retire?.("disconnect"); pending.loopback.close() }
  }
  return withCodevalancheConnectorLock(`connector:${input.connectorId}`, async () => {
    const read = await readCodevalancheConnectorStore({ env: resolveEnv(deps), secretProtector: deps.secretProtector })
    if (!read.ok && read.reason !== "malformed") return { ok: false, error: "store_unavailable" } as const
    const record = read.ok ? read.records[input.connectorId] : undefined
    const revoked = record ? await revokeRecordTokens(record, deps) : "nothing"
    const removed = await updateCodevalancheConnectorStore((records) => {
      delete records[input.connectorId]
    }, { env: resolveEnv(deps), secretProtector: deps.secretProtector })
    if (!removed.ok) {
      log(deps, { connector: input.connectorId, step: "disconnect", outcome: "failed" })
      return { ok: false, error: "store_unavailable" } as const
    }
    const definition = findDefinition(input.connectorId, deps)
    const entryId = record?.entryId ?? (definition ? resolveCodevalancheConnectorEntryId(definition) : null)
    if (entryId) await removeConnectorRegistryEntry(entryId, deps)
    log(deps, { connector: input.connectorId, step: "disconnect", outcome: "ok" })
    return { ok: true, revoked } as const
  })
}
