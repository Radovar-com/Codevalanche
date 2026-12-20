import { resolveCodevalancheProviderDriverAlias } from "./providerIdentity.ts"

/**
 * The exhaustive typed connection status for one provider connection.
 *
 * This is a CONTRACT consumed by the product (Settings, model resolution, the
 * provider-status API, the mode capability matrix, and Mobile mirror surfaces).
 * The existing string vocabularies (`CodevalancheDesktopRuntimeProviderStatus.status`,
 * `CodevalancheDesktopProviderReadinessStatus`) are not deleted; producers emit this
 * union alongside them and consumers migrate to reading the union.
 *
 * Owner rules this contract encodes (locked, do not re-litigate):
 * - An absent status is UNKNOWN and grants nothing. Absence never becomes
 *   `runnable`; the list adapter returns `checking` with `reason: "no-evidence"`.
 * - An error is never runnable. Unrecognized legacy statuses collapse to
 *   `unavailable`, not to a permissive default.
 * - `stale` is not authority: a stale arm cannot be read as runnable.
 * - A model being present proves no auth; a provider being listed proves no
 *   auth. Only a producer-issued `runnable` arm grants execution readiness.
 * - Capabilities are explicit positives: absent capability fields read as
 *   `false`, never as granted (mirrors codevalancheDesktopProviderPolicy).
 * - Usage absent is unavailable, not zero; cost absent is unknown, not zero.
 *   (Encoded here as doctrine for consumers of this contract; usage surfaces
 *   carry their own ledgers.)
 *
 * Serialization: every arm is plain JSON data (no undefined-valued fields, no
 * Dates, no functions) so the union survives a JSON round-trip unchanged.
 * Mobile consumes it over the wire.
 */

export const CODEVALANCHE_PROVIDER_CONNECTION_STATUS_KINDS = [
  "checking",
  "runnable",
  "needs-auth",
  "needs-scope",
  "not-installed",
  "disabled",
  "unavailable",
  "stale",
  "unknown-driver",
] as const

export type CodevalancheProviderConnectionStatusKind =
  (typeof CODEVALANCHE_PROVIDER_CONNECTION_STATUS_KINDS)[number]

/** Explicit positives only. Absence of a capability is a denial, not a grant. */
export type CodevalancheProviderConnectionCapabilities = {
  readonly textChat: boolean
  readonly externalAgent: boolean
}

export type CodevalancheProviderConnectionAuthMode = "chatgpt" | "api_key" | "unknown" | null

/**
 * The account plan/tier a producer OBSERVED, never one Codevalanche inferred.
 *
 * Two states only, and `absent` carries the reason so the UI can say why it has
 * nothing rather than printing a soothing blank. There is deliberately no
 * "probably X": a plan Codevalanche did not read is `absent`, full stop. Read it
 * through `readCodevalancheProviderConnectionPlan`, which answers `absent` for every
 * arm that cannot carry one and for any malformed value smuggled past the types.
 */
export type CodevalancheProviderConnectionPlan =
  | { readonly state: "known"; readonly value: string }
  | { readonly state: "absent"; readonly reason: string }

const CODEVALANCHE_PROVIDER_CONNECTION_PLAN_NOT_OBSERVED =
  "The provider published no plan for this account."

/** Bound on a plan label taken from a provider payload; longer is not a plan. */
const CODEVALANCHE_PROVIDER_CONNECTION_PLAN_MAX_LENGTH = 128

/**
 * Each arm carries only the data relevant to that arm. All fields are required
 * (nullable where a value can be absent) so JSON round-trips are lossless.
 */
export type CodevalancheProviderConnectionStatus =
  | {
      /** No verdict yet. Grants nothing. `no-evidence` = nobody produced a status. */
      readonly kind: "checking"
      readonly providerId: string
      readonly reason: "probe-in-flight" | "no-evidence"
    }
  | {
      /** The only arm that grants execution readiness. */
      readonly kind: "runnable"
      readonly providerId: string
      readonly authMode: CodevalancheProviderConnectionAuthMode
      readonly capabilities: CodevalancheProviderConnectionCapabilities
      readonly detail: string | null
      /**
       * Optional in the TYPE so existing producers and snapshots keep compiling,
       * but never read directly: `readCodevalancheProviderConnectionPlan` turns the
       * absent case into an explicit `absent` record. Same doctrine as
       * `capabilities` — absence is a denial, not a guess.
       */
      readonly plan?: CodevalancheProviderConnectionPlan
    }
  | {
      /** Installed and reachable, but the account/credential is not usable. */
      readonly kind: "needs-auth"
      readonly providerId: string
      readonly authMode: CodevalancheProviderConnectionAuthMode
      readonly remediation: string
      /**
       * The provider's own app is signed in on this computer, outside
       * Codevalanche. It grants nothing: the connection still needs its one
       * sign-in here. It only lets the interface say so instead of a bare
       * "not signed in". Absent when nothing was found.
       */
      readonly found?: "this-computer"
    }
  | {
      /**
       * Authenticated, and the provider ACCEPTED the identity, but refused the
       * work for want of permission: missing OAuth scopes, a plan that does not
       * include the surface, an org policy that withholds it.
       *
       * This is its own arm because collapsing it into `unavailable` tells the
       * user "something broke" when the truthful instruction is "grant this".
       * It grants nothing — being scope-short is a denial like every other
       * non-runnable arm.
       */
      readonly kind: "needs-scope"
      readonly providerId: string
      readonly authMode: CodevalancheProviderConnectionAuthMode
      /** Scope/permission names the provider named. Empty = provider named none. */
      readonly missingScopes: readonly string[]
      readonly remediation: string
      readonly plan?: CodevalancheProviderConnectionPlan
    }
  | {
      /** The runtime/CLI/bundle backing this provider is not on this machine. */
      readonly kind: "not-installed"
      readonly providerId: string
      readonly installHint: string
    }
  | {
      /** Deliberately off: settings toggle, environment kill-switch, or mode. */
      readonly kind: "disabled"
      readonly providerId: string
      readonly source: "settings" | "environment" | "mode"
      readonly detail: string | null
    }
  | {
      /** Checked and failed: probe error, contract violation, missing sandbox. */
      readonly kind: "unavailable"
      readonly providerId: string
      readonly error: {
        readonly code: string
        readonly message: string
      }
    }
  | {
      /** Evidence exists but its authority epoch is no longer current. Not authority. */
      readonly kind: "stale"
      readonly providerId: string
      readonly detail: string
    }
  | {
      /** The provider id names no driver this build recognizes. Grants nothing. */
      readonly kind: "unknown-driver"
      readonly providerId: string
      readonly detail: string
    }

export type CodevalancheProviderConnectionRunnable = Extract<
  CodevalancheProviderConnectionStatus,
  { kind: "runnable" }
>

// ---------------------------------------------------------------------------
// Authority reads
// ---------------------------------------------------------------------------

/** The single truthy authority question. Every non-runnable arm answers no. */
export function isCodevalancheProviderConnectionRunnable(
  status: CodevalancheProviderConnectionStatus,
): status is CodevalancheProviderConnectionRunnable {
  return status.kind === "runnable"
}

/** True only for a runnable arm whose producer explicitly attested the capability. */
export function readCodevalancheProviderConnectionCapability(
  status: CodevalancheProviderConnectionStatus,
  capability: keyof CodevalancheProviderConnectionCapabilities,
): boolean {
  return status.kind === "runnable" && status.capabilities[capability] === true
}

/**
 * The ONLY sanctioned way to read a plan off the union.
 *
 * Fail-closed by construction: an arm that cannot carry a plan, a missing plan,
 * a malformed plan record, and an empty/oversized plan string all answer
 * `absent` WITH a reason. There is no path through this function that invents a
 * value, and no caller can mistake "we never looked" for "no plan exists" —
 * both are `absent`, and the reason distinguishes them for the user.
 */
export function readCodevalancheProviderConnectionPlan(
  status: CodevalancheProviderConnectionStatus,
): CodevalancheProviderConnectionPlan {
  if (status.kind !== "runnable" && status.kind !== "needs-scope") {
    return {
      state: "absent",
      reason: `No plan is published for a "${status.kind}" connection.`,
    }
  }
  const plan = status.plan
  if (!plan || typeof plan !== "object") {
    return { state: "absent", reason: CODEVALANCHE_PROVIDER_CONNECTION_PLAN_NOT_OBSERVED }
  }
  if (plan.state === "absent") {
    return {
      state: "absent",
      reason: typeof plan.reason === "string" && plan.reason.trim().length > 0
        ? plan.reason
        : CODEVALANCHE_PROVIDER_CONNECTION_PLAN_NOT_OBSERVED,
    }
  }
  if (plan.state !== "known") {
    return { state: "absent", reason: CODEVALANCHE_PROVIDER_CONNECTION_PLAN_NOT_OBSERVED }
  }
  const value = typeof plan.value === "string" ? plan.value.trim() : ""
  if (value.length === 0 || value.length > CODEVALANCHE_PROVIDER_CONNECTION_PLAN_MAX_LENGTH) {
    return { state: "absent", reason: CODEVALANCHE_PROVIDER_CONNECTION_PLAN_NOT_OBSERVED }
  }
  return { state: "known", value }
}

/**
 * Normalizes a raw plan label a producer read out of a provider payload.
 * A blank, non-string, or oversized label is `absent` with the caller's reason —
 * producers never hand a half-parsed value to the union.
 */
function buildCodevalancheProviderConnectionPlan(
  value: unknown,
  absentReason: string = CODEVALANCHE_PROVIDER_CONNECTION_PLAN_NOT_OBSERVED,
): CodevalancheProviderConnectionPlan {
  const normalized = typeof value === "string" ? value.trim() : ""
  if (normalized.length === 0 || normalized.length > CODEVALANCHE_PROVIDER_CONNECTION_PLAN_MAX_LENGTH) {
    return { state: "absent", reason: absentReason }
  }
  return { state: "known", value: normalized }
}

// ---------------------------------------------------------------------------
// Builders (producers use these so arms stay JSON-safe and uniform)
// ---------------------------------------------------------------------------

export function buildCodevalancheProviderConnectionChecking(
  providerId: string,
  reason: "probe-in-flight" | "no-evidence",
): CodevalancheProviderConnectionStatus {
  return { kind: "checking", providerId, reason }
}

export function buildCodevalancheProviderConnectionRunnable(input: {
  readonly providerId: string
  readonly authMode?: CodevalancheProviderConnectionAuthMode
  readonly capabilities?: {
    readonly textChat?: boolean
    readonly externalAgent?: boolean
  } | null
  readonly detail?: string | null
  /** Raw plan label the producer OBSERVED. Omit when nothing was observed. */
  readonly plan?: string | null
  /** Why no plan is present, when the producer knows. */
  readonly planAbsentReason?: string
}): CodevalancheProviderConnectionStatus {
  return {
    kind: "runnable",
    providerId: input.providerId,
    authMode: input.authMode ?? null,
    // Explicit positives only: an absent block or absent field grants nothing.
    capabilities: {
      textChat: input.capabilities?.textChat === true,
      externalAgent: input.capabilities?.externalAgent === true,
    },
    detail: input.detail ?? null,
    ...planFieldFor(input),
  }
}

/**
 * Emits `plan` ONLY when the producer said something about a plan — a value it
 * observed, or a reason it observed none. A producer that never looked emits no
 * key at all, which `readCodevalancheProviderConnectionPlan` still reports as an
 * explicit `absent`. Absence is a denial either way; the difference is only
 * whether we can tell the user WHY, and inventing a "why" would be the same sin
 * as inventing the plan.
 */
function planFieldFor(input: {
  readonly plan?: string | null
  readonly planAbsentReason?: string
}): { plan?: CodevalancheProviderConnectionPlan } {
  const observedValue = typeof input.plan === "string" && input.plan.trim().length > 0
  if (!observedValue && input.planAbsentReason === undefined) return {}
  return { plan: buildCodevalancheProviderConnectionPlan(input.plan, input.planAbsentReason) }
}

export function buildCodevalancheProviderConnectionNeedsAuth(input: {
  readonly providerId: string
  readonly authMode?: CodevalancheProviderConnectionAuthMode
  readonly remediation: string
}): CodevalancheProviderConnectionStatus {
  return {
    kind: "needs-auth",
    providerId: input.providerId,
    authMode: input.authMode ?? null,
    remediation: input.remediation,
  }
}

export function buildCodevalancheProviderConnectionNeedsScope(input: {
  readonly providerId: string
  readonly authMode?: CodevalancheProviderConnectionAuthMode
  readonly missingScopes?: readonly string[] | null
  readonly remediation: string
  readonly plan?: string | null
  readonly planAbsentReason?: string
}): CodevalancheProviderConnectionStatus {
  return {
    kind: "needs-scope",
    providerId: input.providerId,
    authMode: input.authMode ?? null,
    // Only names the provider actually gave us. Never a scope Codevalanche guessed
    // the provider "probably" wanted.
    missingScopes: (input.missingScopes ?? [])
      .filter((scope): scope is string => typeof scope === "string" && scope.trim().length > 0)
      .map((scope) => scope.trim()),
    remediation: input.remediation,
    ...planFieldFor(input),
  }
}

export function buildCodevalancheProviderConnectionNotInstalled(input: {
  readonly providerId: string
  readonly installHint: string
}): CodevalancheProviderConnectionStatus {
  return { kind: "not-installed", providerId: input.providerId, installHint: input.installHint }
}

export function buildCodevalancheProviderConnectionDisabled(input: {
  readonly providerId: string
  readonly source: "settings" | "environment" | "mode"
  readonly detail?: string | null
}): CodevalancheProviderConnectionStatus {
  return {
    kind: "disabled",
    providerId: input.providerId,
    source: input.source,
    detail: input.detail ?? null,
  }
}

export function buildCodevalancheProviderConnectionUnavailable(input: {
  readonly providerId: string
  readonly code: string
  readonly message: string
}): CodevalancheProviderConnectionStatus {
  return {
    kind: "unavailable",
    providerId: input.providerId,
    error: { code: input.code, message: input.message },
  }
}

export function buildCodevalancheProviderConnectionStale(input: {
  readonly providerId: string
  readonly detail: string
}): CodevalancheProviderConnectionStatus {
  return { kind: "stale", providerId: input.providerId, detail: input.detail }
}

export function buildCodevalancheProviderConnectionUnknownDriver(input: {
  readonly providerId: string
  readonly detail: string
}): CodevalancheProviderConnectionStatus {
  return { kind: "unknown-driver", providerId: input.providerId, detail: input.detail }
}

// ---------------------------------------------------------------------------
// Adapters FROM the existing vocabularies
// ---------------------------------------------------------------------------

/**
 * Structural shape of `CodevalancheDesktopRuntimeProviderStatus` (lib/desktop).
 * Deliberately structural so this contract file has no lib/desktop import and
 * so foreign snapshots (tests, Mobile, older producers) adapt without casts.
 */
export type CodevalancheProviderRuntimeStatusLike = {
  readonly providerId: string
  readonly status: string
  readonly message?: string
  readonly authMode?: CodevalancheProviderConnectionAuthMode
  readonly capabilities?: {
    readonly textChat?: boolean
    readonly externalAgent?: boolean
  }
  /** Scope names a producer read off a provider rejection, when it published any. */
  readonly missingScopes?: readonly string[]
  /** Producers may attach the union alongside the legacy vocabulary. */
  readonly connection?: CodevalancheProviderConnectionStatus
}

/**
 * The one legacy word that means "identity accepted, permission withheld".
 * Producers that only speak the string vocabulary emit this and land on the
 * `needs-scope` arm; anything else they invent still fails closed to
 * `unavailable`.
 */
export const CODEVALANCHE_PROVIDER_INSUFFICIENT_SCOPE_STATUS = "insufficient_scope"

const CODEVALANCHE_PROVIDER_INSUFFICIENT_SCOPE_REMEDIATION =
  "This account is signed in but is not permitted to use this surface. Grant the missing permission with the provider, then refresh status."

/**
 * Structural shape of `CodevalancheDesktopProviderReadiness` (lib/desktop).
 */
export type CodevalancheProviderReadinessLike = {
  readonly providerId: string
  readonly status: string
  readonly message?: string
  readonly authMode?: CodevalancheProviderConnectionAuthMode
  readonly missingScopes?: readonly string[]
  readonly connection?: CodevalancheProviderConnectionStatus
}

/**
 * One provider status record -> the union.
 *
 * An attached union may DENY beyond the legacy status but never GRANT beyond
 * it: an attached `runnable` on a record whose legacy status is not "ready"
 * (or naming a different provider) is a contradiction and collapses to
 * `unavailable`. Unrecognized legacy statuses also collapse to `unavailable`
 * (error is never runnable; unknown vocabulary grants nothing).
 */
export function deriveCodevalancheProviderConnectionStatusFromRuntimeStatus(
  source: CodevalancheProviderRuntimeStatusLike,
): CodevalancheProviderConnectionStatus {
  const attached = source.connection
  if (attached) {
    if (attached.providerId !== source.providerId) {
      return buildCodevalancheProviderConnectionUnavailable({
        providerId: source.providerId,
        code: "connection_provider_mismatch",
        message: `Attached connection status names "${attached.providerId}" but the record names "${source.providerId}".`,
      })
    }
    if (attached.kind === "runnable" && source.status !== "ready") {
      return buildCodevalancheProviderConnectionUnavailable({
        providerId: source.providerId,
        code: "connection_status_conflict",
        message: `Attached connection status claims runnable but the legacy status is "${source.status}".`,
      })
    }
    return attached
  }

  if (source.status === "ready") {
    return buildCodevalancheProviderConnectionRunnable({
      providerId: source.providerId,
      authMode: source.authMode ?? null,
      capabilities: source.capabilities ?? null,
      detail: source.message ?? null,
    })
  }
  if (source.status === "not_signed_in") {
    return buildCodevalancheProviderConnectionNeedsAuth({
      providerId: source.providerId,
      authMode: source.authMode ?? null,
      remediation: source.message ?? "Sign in to this provider before using it.",
    })
  }
  if (source.status === CODEVALANCHE_PROVIDER_INSUFFICIENT_SCOPE_STATUS) {
    // Authenticated but refused for want of permission. Before this arm existed
    // the only landing place was `unavailable`, which told the user the provider
    // was broken instead of telling them what to grant.
    return buildCodevalancheProviderConnectionNeedsScope({
      providerId: source.providerId,
      authMode: source.authMode ?? null,
      missingScopes: source.missingScopes ?? null,
      remediation: source.message ?? CODEVALANCHE_PROVIDER_INSUFFICIENT_SCOPE_REMEDIATION,
    })
  }
  if (source.status === "unavailable") {
    return buildCodevalancheProviderConnectionUnavailable({
      providerId: source.providerId,
      code: "provider_unavailable",
      message: source.message ?? "The provider runtime is unavailable.",
    })
  }
  return buildCodevalancheProviderConnectionUnavailable({
    providerId: source.providerId,
    code: `unrecognized_status:${source.status}`,
    message: source.message ?? `The provider published an unrecognized status "${source.status}".`,
  })
}

/**
 * Provider lookup over a status snapshot -> the union.
 *
 * - An id that names no registered driver is `unknown-driver` even when an
 *   entry exists for it: this build cannot execute a driver it cannot name.
 * - A missing snapshot or missing entry is `checking`/`no-evidence`: absent is
 *   unknown and grants nothing. Being listed in settings, in a catalog, or in
 *   a model picker is never evidence of auth.
 */
export function deriveCodevalancheProviderConnectionStatusFromRuntimeStatusList(
  providerId: string,
  statuses: readonly CodevalancheProviderRuntimeStatusLike[] | null | undefined,
): CodevalancheProviderConnectionStatus {
  if (resolveCodevalancheProviderDriverAlias(providerId) === null) {
    return buildCodevalancheProviderConnectionUnknownDriver({
      providerId,
      detail: `"${providerId}" is not a provider driver this version of Codevalanche recognizes.`,
    })
  }
  const entry = (statuses ?? []).find((status) => status.providerId === providerId)
  if (!entry) return buildCodevalancheProviderConnectionChecking(providerId, "no-evidence")
  return deriveCodevalancheProviderConnectionStatusFromRuntimeStatus(entry)
}

/**
 * One readiness record -> the union. Readiness attests no capabilities, so a
 * readiness-derived `runnable` carries explicit negatives; consumers that need
 * capabilities must read a runtime status whose producer attested them.
 */
export function deriveCodevalancheProviderConnectionStatusFromReadiness(
  source: CodevalancheProviderReadinessLike,
): CodevalancheProviderConnectionStatus {
  const attached = source.connection
  if (attached) {
    if (attached.providerId !== source.providerId) {
      return buildCodevalancheProviderConnectionUnavailable({
        providerId: source.providerId,
        code: "connection_provider_mismatch",
        message: `Attached connection status names "${attached.providerId}" but the record names "${source.providerId}".`,
      })
    }
    if (attached.kind === "runnable" && source.status !== "ready") {
      return buildCodevalancheProviderConnectionUnavailable({
        providerId: source.providerId,
        code: "connection_status_conflict",
        message: `Attached connection status claims runnable but the readiness status is "${source.status}".`,
      })
    }
    return attached
  }

  if (source.status === "ready") {
    return buildCodevalancheProviderConnectionRunnable({
      providerId: source.providerId,
      authMode: source.authMode ?? null,
      capabilities: null,
      detail: source.message ?? null,
    })
  }
  if (source.status === "disabled") {
    return buildCodevalancheProviderConnectionDisabled({
      providerId: source.providerId,
      source: "settings",
      detail: source.message ?? null,
    })
  }
  if (source.status === "mode_excluded") {
    return buildCodevalancheProviderConnectionDisabled({
      providerId: source.providerId,
      source: "mode",
      detail: source.message ?? null,
    })
  }
  if (source.status === "missing_secret") {
    return buildCodevalancheProviderConnectionNeedsAuth({
      providerId: source.providerId,
      authMode: "api_key",
      remediation: source.message ?? "Configure an API key secret reference for this provider.",
    })
  }
  if (source.status === "not_signed_in") {
    return buildCodevalancheProviderConnectionNeedsAuth({
      providerId: source.providerId,
      authMode: source.authMode ?? null,
      remediation: source.message ?? "Sign in to this provider before using it.",
    })
  }
  if (source.status === CODEVALANCHE_PROVIDER_INSUFFICIENT_SCOPE_STATUS) {
    return buildCodevalancheProviderConnectionNeedsScope({
      providerId: source.providerId,
      authMode: source.authMode ?? null,
      missingScopes: source.missingScopes ?? null,
      remediation: source.message ?? CODEVALANCHE_PROVIDER_INSUFFICIENT_SCOPE_REMEDIATION,
    })
  }
  if (source.status === "unavailable") {
    return buildCodevalancheProviderConnectionUnavailable({
      providerId: source.providerId,
      code: "provider_unavailable",
      message: source.message ?? "Live provider status is unavailable.",
    })
  }
  if (source.status === "unknown_provider") {
    return buildCodevalancheProviderConnectionUnknownDriver({
      providerId: source.providerId,
      detail: source.message ?? `"${source.providerId}" is not a provider this version of Codevalanche recognizes.`,
    })
  }
  return buildCodevalancheProviderConnectionUnavailable({
    providerId: source.providerId,
    code: `unrecognized_status:${source.status}`,
    message: source.message ?? `The readiness surface published an unrecognized status "${source.status}".`,
  })
}

/**
 * Attach an observed plan to a status that can carry one.
 *
 * Strictly additive: it never changes `kind` and never changes any other field,
 * so it cannot turn a denial into a grant. An arm that cannot carry a plan is
 * returned untouched — the plan is dropped rather than smuggled onto an arm
 * where `readCodevalancheProviderConnectionPlan` would refuse to look for it anyway.
 */
export function attachCodevalancheProviderConnectionPlan(
  status: CodevalancheProviderConnectionStatus,
  plan: CodevalancheProviderConnectionPlan,
): CodevalancheProviderConnectionStatus {
  if (status.kind !== "runnable" && status.kind !== "needs-scope") return status
  return { ...status, plan }
}

// ---------------------------------------------------------------------------
// Rejection classification — the PRODUCER for the `needs-scope` arm
// ---------------------------------------------------------------------------

/**
 * Provider rejection codes that mean "we accepted who you are and refused what
 * you asked for": missing OAuth scopes, an entitlement the plan does not carry,
 * an org policy that withholds the surface.
 *
 * Membership is the ONLY route to `needs-scope`. A code this build does not
 * recognize is never promoted into this set by resemblance — it falls to
 * `unavailable`, which is the denying answer.
 */
const CODEVALANCHE_PROVIDER_SCOPE_REJECTION_CODES: ReadonlySet<string> = new Set([
  "insufficient_scope",
  "insufficient_permissions",
  "insufficient_privileges",
  "permission_denied",
  "forbidden",
  "scope_required",
  "missing_scope",
  "access_denied",
  "org_policy_denied",
  "plan_not_entitled",
  "subscription_not_entitled",
  "model_catalog_mismatch",
])

/**
 * Rejection codes that mean the CREDENTIAL itself is not usable — a different
 * instruction ("sign in") than a scope refusal ("grant this").
 */
const CODEVALANCHE_PROVIDER_AUTH_REJECTION_CODES: ReadonlySet<string> = new Set([
  "unauthenticated",
  "unauthorized",
  "invalid_token",
  "expired_token",
  "token_revoked",
  "invalid_api_key",
  "not_signed_in",
])

/** HTTP statuses whose meaning is fixed by the spec, independent of any code. */
const CODEVALANCHE_PROVIDER_SCOPE_REJECTION_HTTP_STATUS = 403
const CODEVALANCHE_PROVIDER_AUTH_REJECTION_HTTP_STATUS = 401

function normalizeRejectionCode(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

/**
 * Classify one provider rejection into the union.
 *
 * This is the single place a real refusal becomes `needs-scope`; before it
 * existed the arm had no producer at all and every scope failure landed on
 * `unavailable`, which told the user the provider was broken instead of telling
 * them what to grant.
 *
 * Fail-closed by construction:
 * - It can never return `runnable`. A rejection is not a grant, whatever it says.
 * - An unrecognized code with no recognized HTTP status is `unavailable` — the
 *   denying answer — never `needs-auth` (which would send a scope-short user to
 *   re-login) and never a cheerful default.
 * - `missingScopes` carries only names the PROVIDER published. Codevalanche never
 *   guesses which permission was probably wanted.
 */
export function classifyCodevalancheProviderRejection(input: {
  readonly providerId: string
  readonly message: string
  readonly authMode?: CodevalancheProviderConnectionAuthMode
  /** HTTP status the provider answered with, when the caller observed one. */
  readonly httpStatus?: number | null
  /** Machine-readable rejection code the provider published, when it did. */
  readonly code?: string | null
  /** Scope/permission names the PROVIDER named. Never names Codevalanche inferred. */
  readonly missingScopes?: readonly string[] | null
  /** Raw plan label the producer observed on the rejected account, if any. */
  readonly plan?: string | null
  readonly planAbsentReason?: string
}): CodevalancheProviderConnectionStatus {
  const code = normalizeRejectionCode(input.code)
  const message = typeof input.message === "string" && input.message.trim().length > 0
    ? input.message.trim()
    : "The provider refused this request."

  const scopeRejection = input.httpStatus === CODEVALANCHE_PROVIDER_SCOPE_REJECTION_HTTP_STATUS
    || CODEVALANCHE_PROVIDER_SCOPE_REJECTION_CODES.has(code)
  if (scopeRejection) {
    return buildCodevalancheProviderConnectionNeedsScope({
      providerId: input.providerId,
      authMode: input.authMode ?? null,
      missingScopes: input.missingScopes ?? null,
      remediation: message,
      plan: input.plan ?? null,
      planAbsentReason: input.planAbsentReason,
    })
  }

  const authRejection = input.httpStatus === CODEVALANCHE_PROVIDER_AUTH_REJECTION_HTTP_STATUS
    || CODEVALANCHE_PROVIDER_AUTH_REJECTION_CODES.has(code)
  if (authRejection) {
    return buildCodevalancheProviderConnectionNeedsAuth({
      providerId: input.providerId,
      authMode: input.authMode ?? null,
      remediation: message,
    })
  }

  // Unclassifiable. Deny, and say the rejection was not understood rather than
  // picking the friendliest arm that fits.
  return buildCodevalancheProviderConnectionUnavailable({
    providerId: input.providerId,
    code: code.length > 0 ? `provider_rejected:${code}` : "provider_rejected",
    message,
  })
}

// ---------------------------------------------------------------------------
// Legacy vocabulary projections (the union is the source; these are shadows)
// ---------------------------------------------------------------------------

/**
 * The legacy `CodevalancheDesktopRuntimeProviderStatus.status` vocabulary, restated
 * here so producers can PROJECT it from the union instead of maintaining a
 * second, parallel truth. Nothing may read these words as authority: they are
 * strictly narrower than the union and every projection below is a denial or an
 * equal, never a grant.
 */
export type CodevalancheProviderRuntimeStatusWord = "ready" | "not_signed_in" | "unavailable"

/**
 * Union -> legacy runtime word. Exhaustive switch with no `default`: adding an
 * arm to the union fails `tsc` here rather than silently defaulting a new arm
 * onto a permissive word.
 *
 * `runnable` is the ONLY arm that projects to "ready". `needs-scope` projects to
 * "unavailable" and NOT to "not_signed_in": the legacy vocabulary cannot say
 * "grant this permission", and telling a scope-short user to sign in again is
 * the lie this arm exists to stop. The union rides alongside and keeps the truth.
 */
export function projectCodevalancheProviderConnectionStatusToRuntimeStatusWord(
  status: CodevalancheProviderConnectionStatus,
): CodevalancheProviderRuntimeStatusWord {
  switch (status.kind) {
    case "runnable":
      return "ready"
    case "needs-auth":
      return "not_signed_in"
    case "stale":
      // Evidence expired: the user must reconnect. Restrictive, and the honest
      // legacy shadow of "your session is no longer authority".
      return "not_signed_in"
    case "checking":
    case "needs-scope":
    case "not-installed":
    case "disabled":
    case "unavailable":
    case "unknown-driver":
      return "unavailable"
  }
  return assertNeverCodevalancheProviderConnectionStatus(status)
}

/**
 * The legacy `CodevalancheDesktopProviderReadinessStatus` vocabulary as a projection.
 * Same law: `runnable` alone yields "ready"; every other arm yields a word that
 * denies. `disabled` keeps its source distinction because the readiness
 * vocabulary happens to carry one; where it cannot, the projection denies.
 */
export type CodevalancheProviderReadinessStatusWord =
  | "ready"
  | "disabled"
  | "missing_secret"
  | "not_signed_in"
  | "unavailable"
  | "mode_excluded"
  | "unknown_provider"

export function projectCodevalancheProviderConnectionStatusToReadinessStatusWord(
  status: CodevalancheProviderConnectionStatus,
): CodevalancheProviderReadinessStatusWord {
  switch (status.kind) {
    case "runnable":
      return "ready"
    case "needs-auth":
      // An api_key account that is not usable is the legacy "missing_secret";
      // any other auth mode is the legacy "not_signed_in". Both deny.
      return status.authMode === "api_key" ? "missing_secret" : "not_signed_in"
    case "stale":
      return "not_signed_in"
    case "disabled":
      return status.source === "mode" ? "mode_excluded" : "disabled"
    case "unknown-driver":
      return "unknown_provider"
    case "checking":
    case "needs-scope":
    case "not-installed":
    case "unavailable":
      return "unavailable"
  }
  return assertNeverCodevalancheProviderConnectionStatus(status)
}

// ---------------------------------------------------------------------------
// Exhaustive projections (adding an arm breaks compilation here)
// ---------------------------------------------------------------------------

function assertNeverCodevalancheProviderConnectionStatus(value: never): never {
  throw new TypeError(
    `Unhandled Codevalanche provider connection status arm: ${JSON.stringify(value)}`,
  )
}

/**
 * Stable diagnostic sentence per arm. The switch has no default: a new arm
 * fails `tsc` at the `assertNever` call below and fails at runtime for any
 * value smuggled past the types.
 */
export function describeCodevalancheProviderConnectionStatus(
  status: CodevalancheProviderConnectionStatus,
): string {
  switch (status.kind) {
    case "checking":
      return status.reason === "probe-in-flight"
        ? `Checking ${status.providerId} status.`
        : `No live status evidence for ${status.providerId}; readiness is unknown.`
    case "runnable":
      return status.detail ?? `${status.providerId} is connected and runnable.`
    case "needs-auth":
      return status.remediation
    case "needs-scope":
      return status.missingScopes.length > 0
        ? `${status.remediation} Missing: ${status.missingScopes.join(", ")}.`
        : status.remediation
    case "not-installed":
      return status.installHint
    case "disabled":
      return status.detail ?? `${status.providerId} is disabled (${status.source}).`
    case "unavailable":
      return status.error.message
    case "stale":
      return status.detail
    case "unknown-driver":
      return status.detail
  }
  return assertNeverCodevalancheProviderConnectionStatus(status)
}

/**
 * Runtime validator for JSON coming off the wire (Mobile, persisted snapshots).
 * Closed over the arm vocabulary: unknown kinds and missing arm fields fail.
 */
export function isCodevalancheProviderConnectionStatus(
  value: unknown,
): value is CodevalancheProviderConnectionStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.providerId !== "string" || record.providerId.length === 0) return false
  const kind = record.kind
  if (typeof kind !== "string") return false
  switch (kind as CodevalancheProviderConnectionStatusKind) {
    case "checking":
      return record.reason === "probe-in-flight" || record.reason === "no-evidence"
    case "runnable": {
      if (!isAuthModeValue(record.authMode)) return false
      if (record.detail !== null && typeof record.detail !== "string") return false
      if (!isPlanValue(record.plan)) return false
      const capabilities = record.capabilities
      if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
        return false
      }
      const caps = capabilities as Record<string, unknown>
      return typeof caps.textChat === "boolean" && typeof caps.externalAgent === "boolean"
    }
    case "needs-auth":
      return isAuthModeValue(record.authMode) && typeof record.remediation === "string"
    case "needs-scope":
      return isAuthModeValue(record.authMode)
        && typeof record.remediation === "string"
        && Array.isArray(record.missingScopes)
        && record.missingScopes.every((scope) => typeof scope === "string")
        && isPlanValue(record.plan)
    case "not-installed":
      return typeof record.installHint === "string"
    case "disabled":
      return (
        (record.source === "settings" || record.source === "environment" || record.source === "mode")
        && (record.detail === null || typeof record.detail === "string")
      )
    case "unavailable": {
      const error = record.error
      if (!error || typeof error !== "object" || Array.isArray(error)) return false
      const errorRecord = error as Record<string, unknown>
      return typeof errorRecord.code === "string" && typeof errorRecord.message === "string"
    }
    case "stale":
      return typeof record.detail === "string"
    case "unknown-driver":
      return typeof record.detail === "string"
    default:
      return false
  }
}

function isAuthModeValue(value: unknown): value is CodevalancheProviderConnectionAuthMode {
  return value === "chatgpt" || value === "api_key" || value === "unknown" || value === null
}

/**
 * An omitted plan is legal (older producers and older snapshots). A PRESENT one
 * must be a well-formed record — a half-shaped plan on the wire is rejected
 * rather than displayed.
 */
function isPlanValue(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.state === "known") {
    return typeof record.value === "string"
      && record.value.length > 0
      && record.value.length <= CODEVALANCHE_PROVIDER_CONNECTION_PLAN_MAX_LENGTH
  }
  return record.state === "absent" && typeof record.reason === "string"
}
