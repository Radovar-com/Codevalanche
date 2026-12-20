/**
 * EngineLoadPlan contract — the versioned description of HOW weights are to be
 * held: which engine, which model revision at which quantization, where the
 * layers live, how much context and batch the load is given, what the KV cache
 * costs, how many requests are served at once, and how much memory may be spent.
 *
 * This module is a CONTRACT, not a runtime. It declares the plan document, the
 * refusals a reader may answer with, and the rule that decides whether a given
 * engine can honour a given plan. Nothing here starts, loads, measures or tunes
 * anything: the existing spawn path keeps its behavior byte-identical for the
 * default plan and is certified against this contract by its test suite.
 *
 * Why it exists at all: today the only tuning channel the managed local engine
 * has is the environment of the process Codevalanche spawns. An environment is not a
 * document — it cannot be versioned, diffed, stored, refused, reviewed, or
 * handed to a second engine — so a load plan is presently unrepresentable and
 * therefore untestable. This contract makes the plan a VALUE, and makes the
 * spawn environment a derivation of that value rather than the thing itself.
 *
 * Language neutrality is a requirement, not a preference. Every field is plain
 * JSON (string, number, boolean, null, object, array) and every enumeration is a
 * runtime array of strings, so a Rust or C++ host can carry this plan without a
 * TypeScript type ever existing on its side.
 *
 * VERSIONED, FAIL-CLOSED. Every plan states its schema version, and a version
 * this build does not know is REFUSED before a single field is read. It is never
 * best-effort parsed and never downgraded to "the parts I recognize": a newer
 * writer's plan almost certainly means something this build cannot honour, and a
 * partially-honoured load plan is a load nobody chose.
 *
 * TOTAL, NOT PARTIAL. An engine declares which fields it can actually honour. A
 * plan that asks for anything outside that set, at any value other than the
 * default, is refused NAMING THE FIELD. A field is never dropped on the way to
 * the engine, because a silently dropped field is a plan that reads as honoured
 * and ran as something else — the exact failure this codebase exists to fight.
 * The same rule applies to a field this build has never heard of: unknown means
 * refused, not ignored.
 *
 * A LOAD PLAN IS ALSO AN ACCESS DECISION (schema version 2). Some engines hold
 * weights behind an HTTP socket, and for those "how the weights are held"
 * inescapably includes WHO MAY ASK THEM ANYTHING. Two fields carry it:
 * `apiCredential`, a per-launch secret, and `corsPolicy`, which browser origins
 * may read the answers. They live in the plan rather than beside it because a
 * credential that is not part of the document is a credential a projection can
 * forget — and the first version of this contract proved that by projecting
 * eight arguments to llama-server, none of which was `--api-key`.
 *
 * Out of scope by design: choosing the numbers. Nothing here measures hardware,
 * profiles a model, or picks a value. A plan says what the load should be; how a
 * good plan is arrived at is a separate contract that does not exist yet.
 */

/**
 * The schema version this build writes and the complete set it can read. The
 * set is an enumeration rather than a "<= current" comparison on purpose: a
 * retired version must become unreadable by being removed from this list, and a
 * range check would silently keep accepting it.
 *
 * VERSION 2 RETIRED VERSION 1, and the retirement is a security decision rather
 * than housekeeping. Version 1 had no way to state a credential or an origin
 * policy, so every version-1 plan describes a load that — for an engine which
 * serves HTTP — would run UNAUTHENTICATED with CORS open to every origin.
 * Reading such a plan under version 2's rules would mean supplying the two
 * missing fields from a default, which is the silent substitution this whole
 * contract exists to forbid. So a version-1 document is refused whole.
 */
export const ENGINE_LOAD_PLAN_SCHEMA_VERSION = 2

export const ENGINE_LOAD_PLAN_SUPPORTED_SCHEMA_VERSIONS = [2] as const

/** Engines a plan may name. A plan names exactly one. */
export const ENGINE_LOAD_PLAN_ENGINES = ["node-llama-cpp", "llama-server"] as const

export type EngineLoadPlanEngine = (typeof ENGINE_LOAD_PLAN_ENGINES)[number]

/**
 * Where the layers are asked to live. `auto` lets the engine choose a backend;
 * `cpu` is a positive choice, not a fallback — which is why a plan that asked
 * for a GPU backend and got CPU is a refusal, not a quiet downgrade.
 */
export const ENGINE_LOAD_PLAN_GPU_BACKENDS = ["auto", "cpu", "cuda", "metal", "vulkan"] as const

type EngineLoadPlanGpuBackend = (typeof ENGINE_LOAD_PLAN_GPU_BACKENDS)[number]

/** How the KV cache is stored. Quantized caches trade accuracy for memory. */
export const ENGINE_LOAD_PLAN_KV_CACHE_TYPES = ["f16", "q8_0", "q4_0"] as const

export type EngineLoadPlanKvCacheType = (typeof ENGINE_LOAD_PLAN_KV_CACHE_TYPES)[number]

/** Symbolic GPU-layer requests, as opposed to a concrete count or a range. */
export const ENGINE_LOAD_PLAN_GPU_LAYER_POLICIES = ["auto", "max"] as const

type EngineLoadPlanGpuLayerPolicy = (typeof ENGINE_LOAD_PLAN_GPU_LAYER_POLICIES)[number]

/**
 * How the credential is carried. One kind today, and the tag exists so a second
 * one (a key FILE, say) can be added as a new variant rather than by widening
 * what `secret` is allowed to mean.
 */
const ENGINE_LOAD_PLAN_API_CREDENTIAL_KINDS = ["secret"] as const

type EngineLoadPlanApiCredentialKind = (typeof ENGINE_LOAD_PLAN_API_CREDENTIAL_KINDS)[number]

/**
 * Which origins a browser may read this engine's answers from.
 *
 * `deny-all` is the default and the fail-closed answer: an engine that serves
 * HTTP is reachable by every page in the user's browser, and "loopback" is a
 * network location, not an authorization. `loopback-only` and `origins` are
 * positive choices a plan makes explicitly.
 *
 * There is deliberately NO `any-origin` member. `*` is the state this contract
 * was written to make unstatable — a plan cannot ask for it, so no projection
 * can emit it, so no reviewer has to notice its absence.
 */
export const ENGINE_LOAD_PLAN_CORS_POLICY_KINDS = ["deny-all", "loopback-only", "origins"] as const

/**
 * Engines whose plan is REFUSED without a credential.
 *
 * An enumeration rather than an `if`, so adding an HTTP-serving engine to
 * `ENGINE_LOAD_PLAN_ENGINES` and forgetting this list is a visible omission in
 * one place instead of a condition nobody reads. Membership means: this engine
 * answers requests over a socket, therefore a plan that starts it without a
 * credential is refused before anything is started.
 */
const ENGINE_LOAD_PLAN_CREDENTIAL_REQUIRING_ENGINES = ["llama-server"] as const

/**
 * The alphabet a credential secret may use, and its bounds.
 *
 * NOT cosmetic, and each exclusion is a measured transport hazard rather than a
 * style rule:
 *   - a COMMA would split one credential into two, because llama.cpp's
 *     `--api-key` takes "multiple keys ... as a comma-separated list";
 *   - a NEWLINE would do the same through `--api-key-file`, which reads "one
 *     per line";
 *   - WHITESPACE and control characters do not survive an environment variable
 *     or an argument vector identically on every platform, and a credential
 *     that arrives subtly different is a credential that fails open on the
 *     comparison nobody logged.
 * The URL-safe base64 alphabet is what survives all three channels unchanged,
 * so it is the whole alphabet. 32 characters is the floor because a credential
 * short enough to guess is decoration.
 */
export const ENGINE_LOAD_PLAN_SECRET_PATTERN = /^[A-Za-z0-9_-]+$/
export const ENGINE_LOAD_PLAN_SECRET_MIN_LENGTH = 32
const ENGINE_LOAD_PLAN_SECRET_MAX_LENGTH = 256

/** How many characters of a secret may ever be shown, for identification only (law A4). */
const ENGINE_LOAD_PLAN_SECRET_PREFIX_LENGTH = 4

/**
 * Every field a plan carries, enumerated at runtime. This list is what makes
 * the totality rule mechanical: honouring is decided field by field over THIS
 * array, so a field added to the type without being added here would not be
 * checked — and the reader refuses any document key that is not in it.
 */
export const ENGINE_LOAD_PLAN_FIELDS = [
  "engine",
  "modelRevision",
  "quantization",
  "gpuBackend",
  "gpuLayers",
  "requireGpuBackend",
  "tensorSplit",
  "contextSize",
  "batchSize",
  "microBatchSize",
  "kvCacheType",
  "concurrentSlots",
  "memoryBudgetBytes",
  "apiCredential",
  "corsPolicy",
] as const

type EngineLoadPlanField = (typeof ENGINE_LOAD_PLAN_FIELDS)[number]

/**
 * How many layers go to the accelerator. Three shapes, because the engines
 * Codevalanche drives accept three different kinds of answer and flattening them
 * into one number would lose the difference between "as many as fit" and "this
 * many". `range` bounds may be open on either end.
 */
export type EngineLoadPlanGpuLayers =
  | { readonly kind: "policy"; readonly policy: EngineLoadPlanGpuLayerPolicy }
  | { readonly kind: "count"; readonly count: number }
  | { readonly kind: "range"; readonly min: number | null; readonly max: number | null }

/**
 * The credential a launch authenticates with.
 *
 * IT IS PER-LAUNCH, NOT PER-INSTALL. `createEngineLoadPlanApiCredential` mints
 * a fresh random secret for each plan, so a secret that leaks buys access to
 * one engine process that dies with the app rather than to every future one.
 *
 * The plan carries the credential as DATA and says nothing about how it reaches
 * the engine. That separation is the point: the projection chooses a transport,
 * and the transports differ in whether they leak. On Windows any local process
 * can read another's command line, so an argument vector is a broadcast
 * channel — which is why `buildLlamaServerLaunchProjection` delivers this value
 * through the environment and the argv doors REFUSE an argv that contains it.
 */
export type EngineLoadPlanApiCredential = {
  readonly kind: EngineLoadPlanApiCredentialKind
  readonly secret: string
}

/**
 * The origin policy. `origins` names an explicit allow-list; the other two
 * kinds carry no data because they are complete statements on their own.
 */
type EngineLoadPlanCorsPolicy =
  | { readonly kind: "deny-all" }
  | { readonly kind: "loopback-only" }
  | { readonly kind: "origins"; readonly origins: readonly string[] }

/**
 * The plan. Every field is present; `null` means "this plan states nothing
 * about it and the engine's own default stands", which is a decision the plan
 * makes explicitly rather than an absence a reader has to guess about.
 *
 * `apiCredential` is the ONE field where `null` is not always a legal way to
 * say nothing: for an engine in `ENGINE_LOAD_PLAN_CREDENTIAL_REQUIRING_ENGINES`
 * the engine's own default is "no authentication at all", and defaulting to
 * that is the vulnerability rather than the absence of an opinion.
 */
export type EngineLoadPlan = {
  readonly schemaVersion: number
  readonly engine: EngineLoadPlanEngine
  readonly modelRevision: string | null
  readonly quantization: string | null
  readonly gpuBackend: EngineLoadPlanGpuBackend
  readonly gpuLayers: EngineLoadPlanGpuLayers
  /** True when a CPU backend is an unacceptable outcome of this plan, not a fallback. */
  readonly requireGpuBackend: boolean
  readonly tensorSplit: readonly number[] | null
  readonly contextSize: number | null
  readonly batchSize: number | null
  readonly microBatchSize: number | null
  readonly kvCacheType: EngineLoadPlanKvCacheType
  readonly concurrentSlots: number | null
  readonly memoryBudgetBytes: number | null
  readonly apiCredential: EngineLoadPlanApiCredential | null
  readonly corsPolicy: EngineLoadPlanCorsPolicy
}

/**
 * The plan that asks for nothing. It is the identity element of the whole
 * contract: "at its default value" is how the totality rule decides that an
 * unhonourable field was not actually being asked for, and it is what a caller
 * spreads over when it wants to state exactly one thing.
 */
export const ENGINE_LOAD_PLAN_DEFAULT: EngineLoadPlan = Object.freeze({
  schemaVersion: ENGINE_LOAD_PLAN_SCHEMA_VERSION,
  engine: "node-llama-cpp",
  modelRevision: null,
  quantization: null,
  gpuBackend: "auto",
  gpuLayers: Object.freeze({ kind: "policy", policy: "auto" }) as EngineLoadPlanGpuLayers,
  requireGpuBackend: false,
  tensorSplit: null,
  contextSize: null,
  batchSize: null,
  microBatchSize: null,
  kvCacheType: "f16",
  concurrentSlots: null,
  memoryBudgetBytes: null,
  // No credential by default, and that is NOT permission to run without one:
  // an engine that needs one refuses this plan by name (see `readEngineLoadPlan`).
  // The default has to be null because a frozen constant cannot hold a
  // per-launch secret — a shared default credential is a hardcoded credential.
  apiCredential: null,
  // Deny-all is the default so that "the plan said nothing" and "the plan said
  // open to everyone" can never be the same document.
  corsPolicy: Object.freeze({ kind: "deny-all" }) as EngineLoadPlanCorsPolicy,
})

/**
 * Why a plan was refused. The code is machine-readable so a caller can tell an
 * unreadable document from a readable one this engine cannot run — those are
 * different problems with different fixes, and collapsing them into one string
 * is how a version mismatch gets misreported as a bad value.
 */
export const ENGINE_LOAD_PLAN_REFUSAL_CODES = [
  "unknown_schema_version",
  "unknown_plan_field",
  "malformed_plan_field",
  "unhonourable_plan_field",
  // Its own code rather than `malformed_plan_field`, because the two have
  // different fixes and collapsing them hides which one happened: a malformed
  // credential is a value written wrong, while a MISSING one is a plan that
  // would have started an engine anybody on the machine could talk to.
  "missing_engine_credential",
] as const

type EngineLoadPlanRefusalCode = (typeof ENGINE_LOAD_PLAN_REFUSAL_CODES)[number]

export type EngineLoadPlanRefusal = {
  readonly ok: false
  readonly code: EngineLoadPlanRefusalCode
  /** The field the refusal is about, or `schemaVersion`, or `plan` for the document itself. */
  readonly field: string
  readonly reason: string
}

type EngineLoadPlanAcceptance<T> = {
  readonly ok: true
  readonly value: T
}

export type EngineLoadPlanOutcome<T> = EngineLoadPlanAcceptance<T> | EngineLoadPlanRefusal

function isEngineLoadPlanEngine(value: string): value is EngineLoadPlanEngine {
  return (ENGINE_LOAD_PLAN_ENGINES as readonly string[]).includes(value)
}

function isEngineLoadPlanGpuBackend(value: string): value is EngineLoadPlanGpuBackend {
  return (ENGINE_LOAD_PLAN_GPU_BACKENDS as readonly string[]).includes(value)
}

export function isEngineLoadPlanKvCacheType(value: string): value is EngineLoadPlanKvCacheType {
  return (ENGINE_LOAD_PLAN_KV_CACHE_TYPES as readonly string[]).includes(value)
}

function isEngineLoadPlanField(value: string): value is EngineLoadPlanField {
  return (ENGINE_LOAD_PLAN_FIELDS as readonly string[]).includes(value)
}

/** Whether an engine refuses to be started without a credential. */
export function engineLoadPlanRequiresApiCredential(engine: string): boolean {
  return (ENGINE_LOAD_PLAN_CREDENTIAL_REQUIRING_ENGINES as readonly string[]).includes(engine)
}

// ---------------------------------------------------------------------------
// The credential: minting it, fingerprinting it, and never showing it.
// ---------------------------------------------------------------------------

/** URL-safe base64, so a minted secret satisfies `ENGINE_LOAD_PLAN_SECRET_PATTERN` by construction. */
const ENGINE_LOAD_PLAN_SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

/** 32 bytes = 256 bits of entropy, spelled as 43 alphabet characters. */
const ENGINE_LOAD_PLAN_SECRET_ENTROPY_BYTES = 32

/**
 * Mints a per-launch credential from the platform's cryptographic RNG.
 *
 * FAILS CLOSED WITH NO FALLBACK. If no cryptographic source is reachable this
 * throws instead of reaching for `Math.random`: a predictable credential passes
 * every test in this file, every shape check, and every length rule, and is
 * worth exactly nothing. A missing RNG must stop a launch, not downgrade it.
 *
 * Web Crypto rather than `node:crypto` on purpose — this module is the
 * language-neutral contract and must not acquire a Node-only import.
 */
export function createEngineLoadPlanApiCredential(): EngineLoadPlanApiCredential {
  const source = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto
  if (typeof source?.getRandomValues !== "function") {
    throw new Error(
      "Engine load plan cannot mint an API credential: no cryptographic random source is available. "
      + "A launch is refused rather than given a predictable secret.",
    )
  }
  const bytes = source.getRandomValues(new Uint8Array(ENGINE_LOAD_PLAN_SECRET_ENTROPY_BYTES))
  let secret = ""
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 6) {
      bits -= 6
      secret += ENGINE_LOAD_PLAN_SECRET_ALPHABET[(buffer >> bits) & 0b111111]
    }
  }
  if (bits > 0) secret += ENGINE_LOAD_PLAN_SECRET_ALPHABET[(buffer << (6 - bits)) & 0b111111]
  return Object.freeze({ kind: "secret" as const, secret })
}

/**
 * A stable, language-portable witness that two sides hold the SAME secret,
 * computed without either side publishing it.
 *
 * FNV-1a/64, chosen because it is ten lines in every language this contract has
 * to cross and therefore cannot drift between implementations. It is NOT a
 * security primitive and nothing may treat it as one: it is short, unkeyed and
 * not collision-resistant. Its only job is letting a cross-language test assert
 * "the credential that reached the engine is the credential the plan stated"
 * without the secret ever appearing in test output.
 */
export function fingerprintEngineLoadPlanSecret(secret: string): string {
  // Computed in four 16-bit limbs rather than with BigInt, because this module
  // is compiled against a target older than ES2020 where a `123n` literal is a
  // syntax error — and because plain-number arithmetic is what a second
  // implementation in any language can reproduce exactly.
  //
  // The prime 0x100000001b3 is 0x0000_0100_0000_01b3 in 16-bit limbs, i.e. only
  // two are non-zero: limb0 = 0x01b3 and limb2 = 0x0100 (the prime is
  // 2^40 + 0x1b3, and bit 40 falls at 0x0100 inside limb2 — reading it as
  // 0x0001 is an off-by-one-limb that still reproduces the low 32 bits, which is
  // exactly how such a bug survives a shallow test).
  // The schoolbook product mod 2^64 therefore collapses to the four terms below.
  let h0 = 0x2325
  let h1 = 0x8422
  let h2 = 0x9ce4
  let h3 = 0xcbf2
  for (const byte of new TextEncoder().encode(secret)) {
    h0 ^= byte
    let t0 = h0 * 0x1b3
    let t1 = h1 * 0x1b3
    let t2 = h2 * 0x1b3 + h0 * 0x100
    let t3 = h3 * 0x1b3 + h1 * 0x100
    t1 += t0 >>> 16
    t2 += t1 >>> 16
    t3 += t2 >>> 16
    h0 = t0 & 0xffff
    h1 = t1 & 0xffff
    h2 = t2 & 0xffff
    h3 = t3 & 0xffff
  }
  const limb = (value: number): string => value.toString(16).padStart(4, "0")
  return `${limb(h3)}${limb(h2)}${limb(h1)}${limb(h0)}`
}

/**
 * The ONLY sanctioned way to name a credential in a log, a message, a receipt
 * or a refusal (law A4: never print a full secret).
 *
 * It publishes a short prefix for human identification, the length, and the
 * fingerprint — enough to answer "is this the same credential?" and never
 * enough to authenticate with.
 */
export function describeEngineLoadPlanApiCredential(credential: EngineLoadPlanApiCredential): string {
  const prefix = credential.secret.slice(0, ENGINE_LOAD_PLAN_SECRET_PREFIX_LENGTH)
  return `${credential.kind}:${prefix}… (${credential.secret.length} chars, fnv1a64=${fingerprintEngineLoadPlanSecret(credential.secret)})`
}

/**
 * A plan field rendered for a human, with the credential REDACTED.
 *
 * This exists because the totality rule quotes the offending value back, and a
 * refusal is exactly where a secret would otherwise be printed in full — the
 * one message everybody copies into a bug report.
 */
function describeEngineLoadPlanFieldValue(field: string, value: unknown): string {
  if (field === "apiCredential") {
    const credential = readEngineLoadPlanRecord(value)
    if (!credential) return JSON.stringify(value ?? null)
    return typeof credential.secret === "string"
      ? `{"kind":${JSON.stringify(credential.kind ?? null)},"secret":"[redacted ${credential.secret.length} chars]"}`
      : `{"kind":${JSON.stringify(credential.kind ?? null)},"secret":"[redacted]"}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * Whether this build can read a plan written against `version`. Membership, not
 * comparison: an unknown version is one this build has no reader for, and that
 * includes versions newer than its own.
 */
export function isEngineLoadPlanSupportedSchemaVersion(version: unknown): boolean {
  return (ENGINE_LOAD_PLAN_SUPPORTED_SCHEMA_VERSIONS as readonly number[]).includes(version as number)
}

/**
 * The reader. It answers a plan or a typed refusal — never a partially-read
 * plan, and never a default patched over a value it could not understand.
 *
 * Order matters and is part of the contract: the schema version is settled
 * FIRST, before any field is looked at, so a plan from a future writer is
 * refused as a version problem rather than misreported as thirteen bad fields.
 */
export function readEngineLoadPlan(value: unknown): EngineLoadPlanOutcome<EngineLoadPlan> {
  const document = readEngineLoadPlanRecord(value)
  if (!document) {
    return refuseEngineLoadPlan("malformed_plan_field", "plan", "An engine load plan must be an object.")
  }

  if (!isEngineLoadPlanSupportedSchemaVersion(document.schemaVersion)) {
    return refuseEngineLoadPlan(
      "unknown_schema_version",
      "schemaVersion",
      `Engine load plan schema version ${JSON.stringify(document.schemaVersion ?? null)} is not one this build can read `
      + `(${ENGINE_LOAD_PLAN_SUPPORTED_SCHEMA_VERSIONS.join(", ")}); it is refused rather than partially read.`,
    )
  }

  // An unrecognized key is refused rather than ignored: ignoring it is exactly
  // the silent drop this contract exists to make impossible.
  for (const key of Object.keys(document)) {
    if (key === "schemaVersion") continue
    if (!isEngineLoadPlanField(key)) {
      return refuseEngineLoadPlan(
        "unknown_plan_field",
        key,
        `Engine load plan field "${key}" is not part of this schema version, so the plan cannot be honoured as written.`,
      )
    }
  }

  const engine = typeof document.engine === "string" ? document.engine : ""
  if (!isEngineLoadPlanEngine(engine)) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "engine",
      `Engine load plan must name a known engine; "${engine}" is not one of ${ENGINE_LOAD_PLAN_ENGINES.join(", ")}.`,
    )
  }

  const modelRevision = readEngineLoadPlanOptionalText(document.modelRevision, "modelRevision")
  if (!modelRevision.ok) return modelRevision
  const quantization = readEngineLoadPlanOptionalText(document.quantization, "quantization")
  if (!quantization.ok) return quantization

  const gpuBackend = typeof document.gpuBackend === "string" ? document.gpuBackend : ""
  if (!isEngineLoadPlanGpuBackend(gpuBackend)) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "gpuBackend",
      `Engine load plan GPU backend "${gpuBackend}" is unknown; a backend nobody recognizes is refused, never resolved to auto.`,
    )
  }

  const gpuLayers = readEngineLoadPlanGpuLayers(document.gpuLayers)
  if (!gpuLayers.ok) return gpuLayers

  if (typeof document.requireGpuBackend !== "boolean") {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "requireGpuBackend",
      "Engine load plan must state whether a CPU backend is an acceptable outcome.",
    )
  }

  const tensorSplit = readEngineLoadPlanTensorSplit(document.tensorSplit)
  if (!tensorSplit.ok) return tensorSplit

  const contextSize = readEngineLoadPlanOptionalCount(document.contextSize, "contextSize")
  if (!contextSize.ok) return contextSize
  const batchSize = readEngineLoadPlanOptionalCount(document.batchSize, "batchSize")
  if (!batchSize.ok) return batchSize
  const microBatchSize = readEngineLoadPlanOptionalCount(document.microBatchSize, "microBatchSize")
  if (!microBatchSize.ok) return microBatchSize

  const kvCacheType = typeof document.kvCacheType === "string" ? document.kvCacheType : ""
  if (!isEngineLoadPlanKvCacheType(kvCacheType)) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "kvCacheType",
      `Engine load plan KV cache type "${kvCacheType}" is unknown; a cache format nobody recognizes changes what the weights cost to hold.`,
    )
  }

  const concurrentSlots = readEngineLoadPlanOptionalCount(document.concurrentSlots, "concurrentSlots")
  if (!concurrentSlots.ok) return concurrentSlots
  const memoryBudgetBytes = readEngineLoadPlanOptionalCount(document.memoryBudgetBytes, "memoryBudgetBytes")
  if (!memoryBudgetBytes.ok) return memoryBudgetBytes

  const apiCredential = readEngineLoadPlanApiCredential(document.apiCredential)
  if (!apiCredential.ok) return apiCredential
  const corsPolicy = readEngineLoadPlanCorsPolicy(document.corsPolicy)
  if (!corsPolicy.ok) return corsPolicy

  // THE FAIL-CLOSED RULE THIS SCHEMA VERSION EXISTS FOR.
  //
  // An engine that answers HTTP and was started without a credential is
  // reachable by every page in the user's browser — measured, not assumed:
  // llama.cpp b10068 started with no key answers `POST /v1/chat/completions`
  // with 200 to an unauthenticated caller, and warns "CORS is set to allow all
  // origins ('*') and no API key is set".
  //
  // The refusal is here, in the READER, rather than at the spawn site, because
  // a rule at the spawn site is a rule exactly one caller obeys. Refusing the
  // DOCUMENT means no code path anywhere — argv projection, environment
  // projection, a future host nobody has written — can hold a llama-server plan
  // with no credential, because such a value cannot be constructed.
  if (engineLoadPlanRequiresApiCredential(engine) && apiCredential.value === null) {
    return refuseEngineLoadPlan(
      "missing_engine_credential",
      "apiCredential",
      `Engine load plan names "${engine}", which serves HTTP and must authenticate its callers, but states no credential. `
      + "Binding to loopback is a network location, not an authorization: any page the user's browser loads can reach a "
      + "loopback port. The plan is refused rather than defaulted to an unauthenticated engine.",
    )
  }

  // A microbatch larger than the batch it subdivides is not a tuning choice,
  // it is a contradiction; the engine would silently clamp one of the two.
  if (
    microBatchSize.value !== null && batchSize.value !== null && microBatchSize.value > batchSize.value
  ) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "microBatchSize",
      `Engine load plan microbatch ${microBatchSize.value} exceeds its batch ${batchSize.value}; a microbatch subdivides a batch and cannot be larger than one.`,
    )
  }

  return {
    ok: true,
    value: {
      schemaVersion: document.schemaVersion as number,
      engine,
      modelRevision: modelRevision.value,
      quantization: quantization.value,
      gpuBackend,
      gpuLayers: gpuLayers.value,
      requireGpuBackend: document.requireGpuBackend,
      tensorSplit: tensorSplit.value,
      contextSize: contextSize.value,
      batchSize: batchSize.value,
      microBatchSize: microBatchSize.value,
      kvCacheType,
      concurrentSlots: concurrentSlots.value,
      memoryBudgetBytes: memoryBudgetBytes.value,
      apiCredential: apiCredential.value,
      corsPolicy: corsPolicy.value,
    },
  }
}

/**
 * The totality rule.
 *
 * `honourableFields` is the engine's own declaration of what it can actually
 * act on. Every other field must be at its default, because a default is the
 * only value that asks for nothing — and anything that asks for something the
 * engine cannot do is refused by NAME rather than dropped on the way in.
 *
 * The capability list is validated too. A misspelled capability would otherwise
 * quietly narrow what the engine claims to support, and "the plan was refused
 * for a reason nobody wrote down" is the same class of bug one level up.
 */
export function assertEngineLoadPlanHonoured(
  plan: EngineLoadPlan,
  honourableFields: readonly string[],
): EngineLoadPlanOutcome<EngineLoadPlan> {
  for (const field of honourableFields) {
    if (!isEngineLoadPlanField(field)) {
      return refuseEngineLoadPlan(
        "unknown_plan_field",
        field,
        `"${field}" is not an engine load plan field, so it cannot be declared honourable.`,
      )
    }
  }
  for (const field of ENGINE_LOAD_PLAN_FIELDS) {
    if (honourableFields.includes(field)) continue
    if (isEngineLoadPlanFieldAtDefault(plan, field)) continue
    return refuseEngineLoadPlan(
      "unhonourable_plan_field",
      field,
      // REDACTED, not stringified. This message quotes the value back, and for
      // `apiCredential` the value is a secret — a plan handed to the wrong
      // engine would otherwise print it in the one string everybody copies.
      `Engine load plan field "${field}" asks for ${describeEngineLoadPlanFieldValue(field, plan[field])}, which this engine cannot honour; `
      + "the plan is refused rather than run with the field dropped.",
    )
  }
  return { ok: true, value: plan }
}

/** Whether a field states nothing, i.e. holds the value the default plan holds. */
function isEngineLoadPlanFieldAtDefault(plan: EngineLoadPlan, field: EngineLoadPlanField): boolean {
  return isEngineLoadPlanValueEqual(plan[field], ENGINE_LOAD_PLAN_DEFAULT[field])
}

/** One sentence a human can act on, without inventing a cause the refusal did not state. */
export function describeEngineLoadPlanRefusal(refusal: EngineLoadPlanRefusal): string {
  return `Engine load plan refused [${refusal.code}] at ${refusal.field}: ${refusal.reason}`
}

/**
 * The wire door for a refusal produced OUT of process.
 *
 * A second implementation of this contract's totality rule exists as a Rust
 * satellite (`desktop/native/rust/llama-argv`), and its refusals arrive as
 * untrusted JSON over a process boundary. This reader is what such a document
 * must pass to count as an `EngineLoadPlanRefusal` this module stands behind,
 * and it enforces exactly the laws the type already states: a refusal says it
 * refused (`ok: false`), its code comes from THIS module's vocabulary
 * (`ENGINE_LOAD_PLAN_REFUSAL_CODES` — a code nobody recognizes cannot tell a
 * version problem from a bad value), it NAMES the field it is about, and it
 * carries a reason a human can act on. Null means no: a document this reader
 * refuses is not a refusal, it is noise wearing one's shape.
 *
 * The Rust satellite conformance suite resolves this reader BY NAME through
 * tests/helpers/rustSatelliteRegistry.mts, so the satellite's refusals are
 * graded by the shipped vocabulary rather than by test-local assertions.
 */
export function readEngineLoadPlanRefusal(value: unknown): EngineLoadPlanRefusal | null {
  const record = readEngineLoadPlanRecord(value)
  if (!record) return null
  if (record.ok !== false) return null
  const code = typeof record.code === "string" ? record.code : ""
  if (!(ENGINE_LOAD_PLAN_REFUSAL_CODES as readonly string[]).includes(code)) return null
  if (typeof record.field !== "string" || record.field.trim() === "") return null
  if (typeof record.reason !== "string" || record.reason.trim() === "") return null
  return {
    ok: false,
    code: code as EngineLoadPlanRefusalCode,
    field: record.field,
    reason: record.reason,
  }
}

// ---------------------------------------------------------------------------
// Readers.
// ---------------------------------------------------------------------------

function refuseEngineLoadPlan(
  code: EngineLoadPlanRefusalCode,
  field: string,
  reason: string,
): EngineLoadPlanRefusal {
  return { ok: false, code, field, reason }
}

function readEngineLoadPlanRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/**
 * A text field is either absent (`null`) or a concrete name. A blank string is
 * refused rather than normalized to absent: "" is a writer that meant to say
 * something and said nothing, and treating it as "no opinion" hides that.
 */
function readEngineLoadPlanOptionalText(value: unknown, field: string): EngineLoadPlanOutcome<string | null> {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== "string") {
    return refuseEngineLoadPlan("malformed_plan_field", field, `Engine load plan "${field}" must be a string or null.`)
  }
  const text = value.trim()
  if (!text) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      field,
      `Engine load plan "${field}" is blank; state null to say nothing about it rather than an empty name.`,
    )
  }
  return { ok: true, value: text }
}

/** A count field is either absent (`null`) or a positive whole number. Zero addresses nothing. */
function readEngineLoadPlanOptionalCount(value: unknown, field: string): EngineLoadPlanOutcome<number | null> {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      field,
      `Engine load plan "${field}" must be a positive integer or null; ${JSON.stringify(value ?? null)} is refused.`,
    )
  }
  return { ok: true, value }
}

function readEngineLoadPlanGpuLayers(value: unknown): EngineLoadPlanOutcome<EngineLoadPlanGpuLayers> {
  const record = readEngineLoadPlanRecord(value)
  if (!record) {
    return refuseEngineLoadPlan("malformed_plan_field", "gpuLayers", "Engine load plan gpuLayers must be an object naming its kind.")
  }
  const kind = typeof record.kind === "string" ? record.kind : ""
  if (kind === "policy") {
    const policy = typeof record.policy === "string" ? record.policy : ""
    if (!(ENGINE_LOAD_PLAN_GPU_LAYER_POLICIES as readonly string[]).includes(policy)) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "gpuLayers",
        `Engine load plan gpuLayers policy "${policy}" is unknown; it is refused rather than resolved to auto.`,
      )
    }
    return { ok: true, value: { kind: "policy", policy: policy as EngineLoadPlanGpuLayerPolicy } }
  }
  if (kind === "count") {
    const count = record.count
    // Zero is a legitimate count here — it means "offload nothing" — which is
    // why this is not the shared positive-integer reader.
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "gpuLayers",
        `Engine load plan gpuLayers count must be a non-negative integer; ${JSON.stringify(count ?? null)} is refused.`,
      )
    }
    return { ok: true, value: { kind: "count", count } }
  }
  if (kind === "range") {
    const min = readEngineLoadPlanRangeBound(record.min)
    const max = readEngineLoadPlanRangeBound(record.max)
    if (min === undefined || max === undefined) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "gpuLayers",
        "Engine load plan gpuLayers range bounds must each be a non-negative integer or null.",
      )
    }
    if (min !== null && max !== null && min > max) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "gpuLayers",
        `Engine load plan gpuLayers range ${min}-${max} is empty; no layer count satisfies it.`,
      )
    }
    return { ok: true, value: { kind: "range", min, max } }
  }
  return refuseEngineLoadPlan(
    "malformed_plan_field",
    "gpuLayers",
    `Engine load plan gpuLayers kind "${kind}" is unknown; layer placement is never guessed.`,
  )
}

/** `undefined` means "not a bound at all" — the caller turns that into a refusal. */
function readEngineLoadPlanRangeBound(value: unknown): number | null | undefined {
  if (value === null) return null
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined
  return value
}

/**
 * The credential reader. `null` is a legal value here — whether it is a legal
 * value FOR THIS ENGINE is a separate question the caller settles, so that a
 * missing credential and a malformed one never come back under the same code.
 */
function readEngineLoadPlanApiCredential(value: unknown): EngineLoadPlanOutcome<EngineLoadPlanApiCredential | null> {
  if (value === null) return { ok: true, value: null }
  const record = readEngineLoadPlanRecord(value)
  if (!record) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "apiCredential",
      "Engine load plan apiCredential must be an object naming its kind, or null.",
    )
  }
  const kind = typeof record.kind === "string" ? record.kind : ""
  if (!(ENGINE_LOAD_PLAN_API_CREDENTIAL_KINDS as readonly string[]).includes(kind)) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "apiCredential",
      `Engine load plan apiCredential kind "${kind}" is unknown; a credential nobody recognizes cannot be delivered to an engine.`,
    )
  }
  const secret = record.secret
  if (typeof secret !== "string") {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "apiCredential",
      "Engine load plan apiCredential secret must be a string.",
    )
  }
  // Every refusal below describes the secret WITHOUT quoting it — a refusal is
  // the most-copied string in any incident, and a rejected secret is still a
  // secret.
  if (secret.length < ENGINE_LOAD_PLAN_SECRET_MIN_LENGTH || secret.length > ENGINE_LOAD_PLAN_SECRET_MAX_LENGTH) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "apiCredential",
      `Engine load plan apiCredential secret is ${secret.length} characters; it must be between `
      + `${ENGINE_LOAD_PLAN_SECRET_MIN_LENGTH} and ${ENGINE_LOAD_PLAN_SECRET_MAX_LENGTH}. A credential short enough to guess is decoration.`,
    )
  }
  if (!ENGINE_LOAD_PLAN_SECRET_PATTERN.test(secret)) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "apiCredential",
      "Engine load plan apiCredential secret contains a character outside the URL-safe base64 alphabet. "
      + "A comma would split one credential into two on an engine that reads comma-separated keys, and whitespace does not "
      + "survive every transport unchanged, so the value is refused rather than sanitized.",
    )
  }
  return { ok: true, value: Object.freeze({ kind: kind as EngineLoadPlanApiCredentialKind, secret }) }
}

/**
 * The origin-policy reader. `*` is refused wherever it can appear, including
 * inside an otherwise-explicit list: one wildcard entry in a list of five
 * origins is a fully open server with four decorative neighbours.
 */
function readEngineLoadPlanCorsPolicy(value: unknown): EngineLoadPlanOutcome<EngineLoadPlanCorsPolicy> {
  const record = readEngineLoadPlanRecord(value)
  if (!record) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "corsPolicy",
      "Engine load plan corsPolicy must be an object naming its kind; an absent policy is not read as deny-all.",
    )
  }
  const kind = typeof record.kind === "string" ? record.kind : ""
  if (kind === "deny-all" || kind === "loopback-only") {
    return { ok: true, value: Object.freeze({ kind }) as EngineLoadPlanCorsPolicy }
  }
  if (kind !== "origins") {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "corsPolicy",
      `Engine load plan corsPolicy kind "${kind}" is unknown; it is refused rather than resolved to a permissive policy.`,
    )
  }
  const origins = record.origins
  if (!Array.isArray(origins) || origins.length === 0) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "corsPolicy",
      "Engine load plan corsPolicy of kind \"origins\" must list at least one origin; state deny-all to allow none.",
    )
  }
  const accepted: string[] = []
  for (const origin of origins) {
    if (typeof origin !== "string" || origin.trim() !== origin || origin === "") {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "corsPolicy",
        `Engine load plan corsPolicy origin ${JSON.stringify(origin ?? null)} is not a concrete, untrimmed-free origin string.`,
      )
    }
    if (origin.includes("*")) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "corsPolicy",
        `Engine load plan corsPolicy origin ${JSON.stringify(origin)} contains a wildcard. One wildcard entry opens the `
        + "engine to every page in the user's browser, so it is refused rather than listed alongside real origins.",
      )
    }
    if (origin.includes(",")) {
      // The projection joins origins with commas, so an origin containing one
      // would silently become two entries — including one nobody wrote.
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "corsPolicy",
        `Engine load plan corsPolicy origin ${JSON.stringify(origin)} contains a comma, which is the separator the projection `
        + "uses; it would arrive at the engine as two origins.",
      )
    }
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/]+$/.test(origin)) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "corsPolicy",
        `Engine load plan corsPolicy origin ${JSON.stringify(origin)} is not a scheme://host[:port] origin. A value that is `
        + "not an origin can never match one, and would read as a restriction that is really a typo.",
      )
    }
    accepted.push(origin)
  }
  return { ok: true, value: Object.freeze({ kind: "origins" as const, origins: Object.freeze(accepted) }) }
}

function readEngineLoadPlanTensorSplit(value: unknown): EngineLoadPlanOutcome<readonly number[] | null> {
  if (value === null) return { ok: true, value: null }
  if (!Array.isArray(value) || value.length === 0) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "tensorSplit",
      "Engine load plan tensorSplit must be a non-empty array of per-device weights, or null.",
    )
  }
  const split: number[] = []
  let total = 0
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) {
      return refuseEngineLoadPlan(
        "malformed_plan_field",
        "tensorSplit",
        `Engine load plan tensorSplit weight ${JSON.stringify(entry ?? null)} is not a finite non-negative number.`,
      )
    }
    total += entry
    split.push(entry)
  }
  if (total <= 0) {
    return refuseEngineLoadPlan(
      "malformed_plan_field",
      "tensorSplit",
      "Engine load plan tensorSplit gives every device zero weight, which places the model nowhere.",
    )
  }
  return { ok: true, value: Object.freeze(split) }
}

/**
 * Structural equality over the plan's plain-JSON value space. Deliberately not
 * a JSON string comparison: key order is not part of a plan's meaning, and
 * making it part of one would turn a re-serialization into a false difference.
 */
function isEngineLoadPlanValueEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((entry, index) => isEngineLoadPlanValueEqual(entry, right[index]))
  }
  const leftRecord = readEngineLoadPlanRecord(left)
  const rightRecord = readEngineLoadPlanRecord(right)
  if (!leftRecord || !rightRecord) return false
  const leftKeys = Object.keys(leftRecord).sort()
  const rightKeys = Object.keys(rightRecord).sort()
  if (leftKeys.length !== rightKeys.length) return false
  if (!leftKeys.every((key, index) => key === rightKeys[index])) return false
  return leftKeys.every((key) => isEngineLoadPlanValueEqual(leftRecord[key], rightRecord[key]))
}
